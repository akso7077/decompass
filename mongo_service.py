"""Connection manager + cached read-only operations on MongoDB.

Single MongoClient per URI gives us a real connection pool. TTL caches
front the expensive metadata calls so the UI feels snappy even on
clusters with thousands of collections.

All read operations run through a generic Job framework so the HTTP
layer can wait briefly (sync fast path) and otherwise hand back a
job_id for polling — that keeps the UI responsive across tabs.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

import datetime as _dt

import bson
from bson import json_util
from bson.binary import Binary
from bson.decimal128 import Decimal128
from bson.int64 import Int64
from bson.objectid import ObjectId
from bson.timestamp import Timestamp
from pymongo import MongoClient
from pymongo.errors import PyMongoError
from pymongo.read_preferences import ReadPreference


def _data_dir() -> Path:
    """Directory for persistent files (connections.json).

    From source: next to this module. When frozen by PyInstaller: next to the
    .exe — NOT sys._MEIPASS, which is a temp dir wiped on exit (saved
    connections must survive restarts)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).parent


CONNECTIONS_FILE = _data_dir() / "connections.json"
DEFAULT_QUERY_TIMEOUT_MS = 10_000
LONG_COUNT_TIMEOUT_MS = 3_600_000  # 1h — exact counts on billion-doc colls take real time
AGGREGATE_TIMEOUT_MS = 300_000     # 5min default for full aggregations (was 60s — too tight for big colls)
PREVIEW_TIMEOUT_MS = 60_000        # 1min for per-stage preview (was 15s)
MAX_AGGREGATE_TIMEOUT_MS = 1_800_000  # 30min hard cap so a runaway pipeline can't pin a connection forever
DEFAULT_SERVER_SELECTION_MS = 5_000
META_TTL_SECONDS = 60
STATS_TTL_SECONDS = 30
JOB_RETENTION_SECONDS = 3600  # keep finished job results for 1h, then GC

# Idle-client reaper. A MongoClient holds a full connection pool open; on a
# host with many saved connections, clients you opened once and abandoned
# would otherwise pin sockets forever. The reaper closes any client with no
# *user* activity (query/metadata — not health pings) for this long. The
# next real access transparently recreates it via _client().
CLIENT_IDLE_TIMEOUT_SECONDS = 300   # 5min untouched → close
REAPER_INTERVAL_SECONDS = 60        # how often the reaper wakes
# Driver-level pool bounds so even a warm-but-bursty client doesn't sit on
# 100 sockets. maxIdleTimeMS trims individual pooled sockets between reaps.
CLIENT_MAX_POOL_SIZE = 20
CLIENT_MAX_IDLE_TIME_MS = 60_000

# Slow-lane isolation for long-running work. A job whose timeout exceeds
# HEAVY_THRESHOLD_MS is "heavy": it runs in a reserved lane capped at
# MAX_HEAVY_JOBS_PER_CONN concurrent jobs per connection, so heavy analytics
# can never starve the connection pool out from under fast metadata calls
# (list/stats/schema) on the same cluster. The cap is well below
# CLIENT_MAX_POOL_SIZE, leaving most of the pool for the fast path.
HEAVY_THRESHOLD_MS = 60_000          # timeout strictly >60s → treated as heavy (UI uses the same rule)
MAX_HEAVY_JOBS_PER_CONN = 2          # reserve the rest of the pool for fast ops

# Result bounds. Doc count caps are enforced server-side regardless of what
# the client asks for; the byte cap stops 500 fat documents from ballooning
# server memory and the browser (the result is held for JOB_RETENTION_SECONDS).
MAX_RESULT_DOCS = 500
MAX_PREVIEW_DOCS = 200
MAX_RESULT_BYTES = 32 * 1024 * 1024

# mongosh lookup order: $DECOMPASS_MONGOSH, PATH, then this fallback.
MONGOSH_FALLBACK = r"C:\softwares\mongosh-2.5.9-win32-x64\bin\mongosh.exe"

# Connection names appear in URL paths (/api/<name>/...) and in cache keys
# split on ':'; keep them to a safe, readable charset.
_CONN_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.@()-]{0,63}$")


class BoundedResult(list):
    """A result list that remembers whether it was cut short by
    MAX_RESULT_BYTES, so the UI can say so instead of silently showing less."""
    truncated: bool = False


def _collect(cursor, max_bytes: int = MAX_RESULT_BYTES) -> BoundedResult:
    out = BoundedResult()
    total = 0
    for doc in cursor:
        total += len(bson.encode(doc))
        if out and total > max_bytes:
            out.truncated = True
            break
        out.append(doc)
    return out


@dataclass
class _CacheEntry:
    value: Any
    expires_at: float


class TTLCache:
    def __init__(self) -> None:
        self._store: dict[str, _CacheEntry] = {}
        self._lock = threading.Lock()

    def get(self, key: str) -> Any | None:
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return None
            if entry.expires_at < time.time():
                self._store.pop(key, None)
                return None
            return entry.value

    def set(self, key: str, value: Any, ttl: float) -> None:
        with self._lock:
            self._store[key] = _CacheEntry(value, time.time() + ttl)

    def invalidate(self, prefix: str = "") -> None:
        with self._lock:
            if not prefix:
                self._store.clear()
                return
            for k in [k for k in self._store if k.startswith(prefix)]:
                self._store.pop(k, None)


@dataclass
class Connection:
    name: str
    uri: str
    default_db: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "uri": self.uri, "default_db": self.default_db}

    def safe_uri(self) -> str:
        """URI with password masked, safe to send to the browser."""
        try:
            p = urlparse(self.uri)
            if p.password:
                netloc = p.netloc.replace(f":{p.password}@", ":***@")
                return p._replace(netloc=netloc).geturl()
        except Exception:
            pass
        return self.uri


@dataclass
class Job:
    id: str
    kind: str           # "find" | "sample" | "count" | "explain" | "aggregate" | "preview"
    conn: str
    db: str
    coll: str
    meta: dict          # caller-supplied context for the UI (filter, stages, etc.)
    status: str = "running"   # queued | running | done | error | cancelled
    result: Any = None
    error: str | None = None
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    done_event: threading.Event = field(default_factory=threading.Event)
    # Slow-lane bookkeeping. `heavy` jobs count against the per-connection
    # heavy cap. `op_comment` is a unique marker attached to the MongoDB op so
    # cancel can find and killOp it server-side (best-effort).
    heavy: bool = False
    timeout_ms: int = 0
    op_comment: str | None = None
    truncated: bool = False   # result hit MAX_RESULT_BYTES


class MongoService:
    def __init__(self) -> None:
        self._connections: dict[str, Connection] = {}
        self._clients: dict[str, MongoClient] = {}
        self._last_used: dict[str, float] = {}  # conn name -> monotonic-ish last user touch
        self._cache = TTLCache()
        self._lock = threading.Lock()
        self._conn_lock = threading.Lock()  # guards _connections mutation + file write
        self._jobs: dict[str, Job] = {}
        self._jobs_lock = threading.Lock()
        # Count of currently-running heavy jobs per connection, for the
        # slow-lane cap. Guarded by _jobs_lock.
        self._heavy_running: dict[str, int] = {}
        self._load_connections()
        self._start_reaper()

    # ---- idle-client reaper --------------------------------------------

    def _start_reaper(self) -> None:
        """Background daemon that closes MongoClients left idle too long.

        Idle = no user-initiated access (query/metadata) within
        CLIENT_IDLE_TIMEOUT_SECONDS. Health pings deliberately do NOT count
        as activity, so a passive 30s ping sweep can't keep a client warm
        forever — only real work does."""
        def loop() -> None:
            while True:
                time.sleep(REAPER_INTERVAL_SECONDS)
                try:
                    self.reap_idle_clients()
                except Exception:
                    # Reaper must never die — a transient close error on one
                    # client shouldn't stop us reaping the rest next tick.
                    pass

        t = threading.Thread(target=loop, daemon=True, name="client-reaper")
        t.start()

    def reap_idle_clients(self) -> list[str]:
        """Close clients untouched for longer than the idle timeout.

        Returns the names reaped so callers/tests can observe it."""
        cutoff = time.time() - CLIENT_IDLE_TIMEOUT_SECONDS
        # Never reap a client that has a job in flight — a long-running query
        # can easily outlive the idle window, and closing its client mid-flight
        # would kill the operation. This is what makes high timeouts safe.
        busy = self._connections_with_running_jobs()
        reaped: list[tuple[str, MongoClient]] = []
        with self._lock:
            for name, client in list(self._clients.items()):
                if name in busy:
                    continue
                last = self._last_used.get(name, 0.0)
                if last < cutoff:
                    self._clients.pop(name, None)
                    self._last_used.pop(name, None)
                    reaped.append((name, client))
        # Close outside the lock — close() can block on socket teardown and
        # we don't want to hold up _client() for live connections.
        for _name, client in reaped:
            try:
                client.close()
            except Exception:
                pass
        return [n for n, _ in reaped]

    def _connections_with_running_jobs(self) -> set[str]:
        with self._jobs_lock:
            return {j.conn for j in self._jobs.values() if j.status in ("running", "queued")}

    def idle_status(self) -> dict[str, dict[str, Any]]:
        """Per-connection liveness for the UI: whether a client is currently
        open and how long since it was last used. Lets the sidebar show an
        'idle/sleeping' state instead of implying every connection is live."""
        now = time.time()
        with self._lock:
            out: dict[str, dict[str, Any]] = {}
            for name in self._connections:
                open_ = name in self._clients
                last = self._last_used.get(name)
                out[name] = {
                    "open": open_,
                    "idle_seconds": round(now - last, 1) if last else None,
                }
            return out

    # ---- connection persistence ----------------------------------------

    def _load_connections(self) -> None:
        """Load saved connections. Tolerant by design: one malformed entry
        (hand-edited file, older/newer format) is skipped, not fatal — the
        app must still start and show the rest."""
        if not CONNECTIONS_FILE.exists():
            return
        try:
            data = json.loads(CONNECTIONS_FILE.read_text(encoding="utf-8"))
        except Exception as e:
            print(f"[decompass] could not read {CONNECTIONS_FILE}: {e}", file=sys.stderr)
            return
        items = data.get("connections", []) if isinstance(data, dict) else []
        for item in items:
            if not isinstance(item, dict) or not item.get("name") or not item.get("uri"):
                print(f"[decompass] skipping malformed connection entry: {item!r:.80}", file=sys.stderr)
                continue
            conn = Connection(name=str(item["name"]), uri=str(item["uri"]),
                              default_db=item.get("default_db") or None)
            self._connections[conn.name] = conn

    def _save_connections(self) -> None:
        """Atomic write: temp file + os.replace, so a crash mid-write can
        never leave a truncated connections.json. Caller holds _conn_lock."""
        payload = {"connections": [c.to_dict() for c in self._connections.values()]}
        tmp = CONNECTIONS_FILE.with_name(CONNECTIONS_FILE.name + ".tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        os.replace(tmp, CONNECTIONS_FILE)

    def list_connections(self) -> list[dict[str, Any]]:
        return [
            {"name": c.name, "uri": c.safe_uri(), "default_db": c.default_db}
            for c in self._connections.values()
        ]

    def add_connection(self, name: str, uri: str, default_db: str | None = None,
                       *, overwrite: bool = False) -> None:
        """Add or (with overwrite=True) replace a saved connection.

        Replacing closes the old pooled client and drops its cached metadata,
        so the very next query goes to the new URI — not the old one until
        the reaper happens to run."""
        if not name or not uri:
            raise ValueError("name and uri required")
        if not _CONN_NAME_RE.match(name):
            raise ValueError(
                "connection name may only use letters, digits, space and _ . @ ( ) - "
                "(max 64 chars, must start with a letter or digit)")
        if not uri.startswith(("mongodb://", "mongodb+srv://")):
            raise ValueError("uri must start with mongodb:// or mongodb+srv://")
        with self._conn_lock:
            if name in self._connections and not overwrite:
                raise FileExistsError(f"a connection named {name!r} already exists")
            self._connections[name] = Connection(name=name, uri=uri, default_db=default_db)
            self._drop_client(name)
            self._save_connections()

    def get_full_uri(self, name: str) -> str:
        """Complete, unredacted URI (for the explicit 'copy connection string' action)."""
        with self._conn_lock:
            conn = self._connections.get(name)
            if conn is None:
                raise KeyError(f"no connection named {name!r}")
            return conn.uri

    def remove_connection(self, name: str) -> None:
        with self._conn_lock:
            self._connections.pop(name, None)
            self._drop_client(name)
            self._save_connections()

    def _drop_client(self, name: str) -> None:
        """Close and forget the pooled client + cached metadata for `name`."""
        with self._lock:
            client = self._clients.pop(name, None)
            self._last_used.pop(name, None)
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
        self._cache.invalidate(prefix=f"{name}:")

    # ---- client pool ----------------------------------------------------

    def _client(self, name: str, *, touch: bool = True) -> MongoClient:
        """Return the pooled client for `name`, creating it on first use.

        `touch=True` (the default for all user-initiated work) marks the
        connection active so the reaper leaves it alone. Health pings pass
        touch=False so a passive sweep never counts as real usage."""
        with self._lock:
            client = self._clients.get(name)
            if client is not None:
                if touch:
                    self._last_used[name] = time.time()
                return client
            if name not in self._connections:
                raise KeyError(f"no connection named {name!r}")
            conn = self._connections[name]
            client = MongoClient(
                conn.uri,
                serverSelectionTimeoutMS=DEFAULT_SERVER_SELECTION_MS,
                appname="mongo_explorer",
                read_preference=ReadPreference.SECONDARY_PREFERRED,
                maxPoolSize=CLIENT_MAX_POOL_SIZE,
                maxIdleTimeMS=CLIENT_MAX_IDLE_TIME_MS,
            )
            self._clients[name] = client
            if touch:
                self._last_used[name] = time.time()
            return client

    def _existing_client(self, name: str) -> MongoClient | None:
        """Return the open client for `name` if one exists, else None.

        Never creates a client and never updates last-used. Used by health
        pings so checking a sleeping connection doesn't resurrect it."""
        with self._lock:
            return self._clients.get(name)

    # ---- mongosh launcher ----------------------------------------------

    def open_mongosh(self, name: str, db: str | None = None) -> dict[str, Any]:
        """Spawn mongosh in a new console window connected to this URI.

        Read-only is enforced in our app, but the user is free to make
        writes via mongosh — this is the explicit escape hatch.

        Returns metadata about the launched process so the caller can show
        a confirmation. Does NOT block on the mongosh process.
        """
        if name not in self._connections:
            raise KeyError(f"no connection named {name!r}")
        conn = self._connections[name]

        binary = os.environ.get("DECOMPASS_MONGOSH") or shutil.which("mongosh") or MONGOSH_FALLBACK
        if not Path(binary).exists():
            raise FileNotFoundError(
                f"mongosh not found (checked $DECOMPASS_MONGOSH, PATH, {MONGOSH_FALLBACK})"
            )

        # Build the URI with the requested DB folded into the path so
        # mongosh lands in db.<coll> straight away.
        target_uri = _uri_with_db(conn.uri, db) if db else conn.uri

        # Open in a fresh console window so the user can interact with it
        # independent of the Flask process. Pass argv as a list so cmd.exe
        # never gets a chance to mangle the URI's `&` and quotes.
        if os.name == "nt":
            CREATE_NEW_CONSOLE = 0x00000010
            subprocess.Popen(
                [binary, target_uri],
                creationflags=CREATE_NEW_CONSOLE,
                close_fds=True,
            )
        elif sys.platform == "darwin":
            # Without a terminal, mongosh would start headless. Ask Terminal.app
            # to run it; shlex-quote for the shell, then escape for AppleScript.
            cmd = shlex.join([binary, target_uri])
            cmd = cmd.replace("\\", "\\\\").replace('"', '\\"')
            subprocess.Popen([
                "osascript",
                "-e", f'tell application "Terminal" to do script "{cmd}"',
                "-e", 'tell application "Terminal" to activate',
            ])
        else:
            # Linux: first available terminal emulator.
            for term in ("x-terminal-emulator", "gnome-terminal", "konsole", "xterm"):
                term_path = shutil.which(term)
                if term_path:
                    flag = "--" if term == "gnome-terminal" else "-e"
                    subprocess.Popen([term_path, flag, binary, target_uri])
                    break
            else:
                raise FileNotFoundError(
                    "no terminal emulator found (tried x-terminal-emulator, "
                    "gnome-terminal, konsole, xterm)"
                )

        return {
            "binary": binary,
            "db": db,
            "conn": name,
        }

    def ping(self, name: str, *, passive: bool = False) -> dict[str, Any]:
        """Round-trip a connection.

        passive=True (used by the background sweep) only pings connections
        that already have an open client — it never creates one and never
        marks the connection as used. This keeps the sweep from resurrecting
        clients the reaper just closed, or keeping idle ones alive forever.
        A passive ping on a sleeping connection returns {"idle": True}.
        """
        if passive:
            if name not in self._connections:
                raise KeyError(f"no connection named {name!r}")
            client = self._existing_client(name)
            if client is None:
                return {"ok": True, "idle": True}
        else:
            client = self._client(name)
        start = time.time()
        client.admin.command("ping")
        rtt_ms = (time.time() - start) * 1000
        info = client.server_info()
        return {
            "ok": True,
            "idle": False,
            "rtt_ms": round(rtt_ms, 1),
            "version": info.get("version"),
        }

    # ---- metadata (cached) ---------------------------------------------

    def list_databases(self, name: str) -> list[dict[str, Any]]:
        key = f"{name}:dbs"
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        client = self._client(name)
        result = client.admin.command("listDatabases", nameOnly=False)
        dbs = [
            {
                "name": d["name"],
                "sizeOnDisk": d.get("sizeOnDisk"),
                "empty": d.get("empty", False),
            }
            for d in result.get("databases", [])
        ]
        self._cache.set(key, dbs, META_TTL_SECONDS)
        return dbs

    def list_collections(self, name: str, db: str) -> list[dict[str, Any]]:
        """Return collections with their type so the sidebar can mark views.

        We drop nameOnly=True (the previous fast path) because we need the
        type field to distinguish views from regular collections. listCollections
        without nameOnly is still acceptable on Atlas — and the result is cached.
        """
        key = f"{name}:{db}:colls"
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        client = self._client(name)
        cursor = client[db].list_collections(filter=None)
        out = []
        for info in cursor:
            out.append(
                {
                    "name": info["name"],
                    "type": info.get("type", "collection"),
                }
            )
        out.sort(key=lambda x: (x["type"] != "collection", x["name"]))
        self._cache.set(key, out, META_TTL_SECONDS)
        return out

    def collection_stats(self, name: str, db: str, coll: str) -> dict[str, Any]:
        """Use estimatedDocumentCount() + collStats. Fast even on huge colls."""
        key = f"{name}:{db}:{coll}:stats"
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        client = self._client(name)
        database = client[db]
        col = database[coll]

        # Views don't support estimatedDocumentCount or collStats; fall back gracefully.
        info = next(iter(database.list_collections(filter={"name": coll})), None)
        is_view = bool(info and info.get("type") == "view")

        est_count = None
        stats: dict[str, Any] = {}
        if not is_view:
            try:
                est_count = col.estimated_document_count()
            except PyMongoError:
                est_count = None
            try:
                stats = database.command("collStats", coll, scale=1)
            except PyMongoError:
                stats = {}

        result = {
            "estimated_count": est_count,
            "size": stats.get("size"),
            "storage_size": stats.get("storageSize"),
            "total_index_size": stats.get("totalIndexSize"),
            "avg_obj_size": stats.get("avgObjSize"),
            "nindexes": stats.get("nindexes"),
            "capped": stats.get("capped", False),
            "sharded": stats.get("sharded", False),
            "is_view": is_view,
        }
        self._cache.set(key, result, STATS_TTL_SECONDS)
        return result

    def list_indexes(self, name: str, db: str, coll: str) -> list[dict[str, Any]]:
        client = self._client(name)
        return list(client[db][coll].list_indexes())

    def index_usage(self, name: str, db: str, coll: str) -> dict[str, Any]:
        """Per-index ops/since via $indexStats. Cheap — reads in-memory
        counters, no doc scan. Cached briefly because the Indexes tab can
        re-render on every subtab switch.

        Returns {"usage": {...}, "error": "..."?}. When $indexStats is
        forbidden (common on Atlas with read-only roles), `error` is set
        so the UI can explain why everything reads "—" instead of just
        showing dashes silently.
        """
        key = f"{name}:{db}:{coll}:idxstats"
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        client = self._client(name)
        usage: dict[str, dict[str, Any]] = {}
        result: dict[str, Any] = {"usage": usage, "error": None}
        try:
            cursor = client[db][coll].aggregate([{"$indexStats": {}}], maxTimeMS=10_000)
            for row in cursor:
                accesses = row.get("accesses", {}) or {}
                usage[row.get("name")] = {
                    "ops": accesses.get("ops"),
                    "since": accesses.get("since"),
                    "host": row.get("host"),
                    "shard": row.get("shard"),
                }
        except PyMongoError as e:
            # Views and read-only roles can't run $indexStats. Surface the
            # reason so the UI can show it instead of silent dashes.
            result["error"] = str(e)
            return result
        self._cache.set(key, result, STATS_TTL_SECONDS)
        return result

    def collection_schema(self, name: str, db: str, coll: str) -> dict[str, Any]:
        """Constraints + indexes in one shot.

        Pulls the collection's options (validator, capped flags, view source,
        timeseries config, etc.) from listCollections, then attaches indexes.
        """
        client = self._client(name)
        database = client[db]
        info = next(
            iter(database.list_collections(filter={"name": coll})), None
        )
        if info is None:
            raise KeyError(f"collection {db}.{coll} not found")
        options = info.get("options", {}) or {}
        ctype = info.get("type", "collection")
        idx_info = info.get("idIndex")

        result: dict[str, Any] = {
            "type": ctype,
            "options": options,
            "validator": options.get("validator"),
            "validation_level": options.get("validationLevel"),
            "validation_action": options.get("validationAction"),
            "capped": options.get("capped", False),
            "capped_size": options.get("size"),
            "capped_max": options.get("max"),
            "view_on": options.get("viewOn"),
            "view_pipeline": options.get("pipeline"),
            "timeseries": options.get("timeseries"),
            "clustered_index": options.get("clusteredIndex"),
            "id_index": idx_info,
        }
        # Views don't have indexes; list_indexes errors out on them.
        if ctype == "view":
            result["indexes"] = []
        else:
            result["indexes"] = list(database[coll].list_indexes())
        return result

    # ---- raw query implementations (run inside jobs) -------------------

    def _do_find(
        self,
        name: str, db: str, coll: str,
        filter_: dict | None, projection: dict | None,
        sort: list | None, skip: int, limit: int,
        timeout_ms: int, comment: str | None = None,
    ) -> list[dict[str, Any]]:
        client = self._client(name)
        cur = client[db][coll].find(
            filter=filter_ or {},
            projection=projection,
            comment=comment,
        ).max_time_ms(timeout_ms)
        if sort:
            cur = cur.sort(sort)
        if skip:
            cur = cur.skip(skip)
        cur = cur.limit(min(max(limit, 1), MAX_RESULT_DOCS))
        return _collect(cur)

    def _do_sample(self, name: str, db: str, coll: str, size: int,
                   timeout_ms: int = DEFAULT_QUERY_TIMEOUT_MS,
                   comment: str | None = None) -> list[dict[str, Any]]:
        client = self._client(name)
        size = min(max(size, 1), MAX_PREVIEW_DOCS)
        cur = client[db][coll].aggregate(
            [{"$sample": {"size": size}}],
            maxTimeMS=timeout_ms, comment=comment,
        )
        return _collect(cur)

    def _do_schema_sample(self, name: str, db: str, coll: str, size: int,
                          timeout_ms: int = DEFAULT_QUERY_TIMEOUT_MS,
                          comment: str | None = None) -> dict[str, Any]:
        """Sample `size` docs and tally per-field type frequency in-process.

        Deliberately sample-only and bounded (<=200): a small $sample on an
        indexed collection is cheap, but $sample degrades to a blocking
        collection scan once the size exceeds ~5% of the collection or no
        index helps. We never offer a full-collection mode for that reason.
        The type tally runs in Python over just the sampled docs — trivial
        CPU, zero extra DB load."""
        size = min(max(size, 1), MAX_PREVIEW_DOCS)
        client = self._client(name)
        docs = _collect(client[db][coll].aggregate(
            [{"$sample": {"size": size}}],
            maxTimeMS=timeout_ms, comment=comment,
        ))
        sampled = len(docs)
        # field path -> {type -> count}; "occurrences" tracks presence so we
        # can show how often a field appears across sampled docs.
        fields: dict[str, dict[str, Any]] = {}

        def note(path: str, value: Any) -> None:
            entry = fields.setdefault(path, {"count": 0, "types": {}})
            entry["count"] += 1
            t = _bson_type_name(value)
            entry["types"][t] = entry["types"].get(t, 0) + 1

        def walk(doc: Any, prefix: str, depth: int) -> None:
            # Bound recursion depth so a pathologically nested doc can't blow
            # the stack or the report size.
            if depth > 8 or not isinstance(doc, dict):
                return
            for k, v in doc.items():
                path = f"{prefix}.{k}" if prefix else k
                note(path, v)
                if isinstance(v, dict) and not _is_bson_wrapper(v):
                    walk(v, path, depth + 1)
                elif isinstance(v, list) and v and isinstance(v[0], dict):
                    # Descend the first object element only — enough to surface
                    # array-of-subdoc shape without exploding on huge arrays.
                    walk(v[0], f"{path}[]", depth + 1)

        for d in docs:
            walk(d, "", 0)

        report = [
            {
                "path": path,
                "count": e["count"],
                "presence": round(e["count"] / sampled, 3) if sampled else 0,
                "types": sorted(
                    ({"type": t, "count": c} for t, c in e["types"].items()),
                    key=lambda x: -x["count"],
                ),
            }
            for path, e in fields.items()
        ]
        report.sort(key=lambda r: (-r["presence"], r["path"]))
        return {"sampled": sampled, "requested": size, "fields": report}

    def _do_count(
        self, name: str, db: str, coll: str, filter_: dict | None, timeout_ms: int,
        comment: str | None = None,
    ) -> int:
        client = self._client(name)
        return client[db][coll].count_documents(
            filter_ or {}, maxTimeMS=timeout_ms, comment=comment,
        )

    def _do_explain(
        self, name: str, db: str, coll: str,
        filter_: dict | None, sort: list | None, limit: int,
        verbosity: str = "queryPlanner",
        timeout_ms: int = DEFAULT_QUERY_TIMEOUT_MS,
        comment: str | None = None,
    ) -> dict[str, Any]:
        """Explain a find via the explain *command* so we control verbosity.

        Default is "queryPlanner": the server only plans the query (picks an
        index, builds the stage tree) and does NOT execute it — effectively
        instant even on a billion-doc collection. pymongo's Cursor.explain()
        defaults to "allPlansExecution", which RUNS every candidate plan; we
        deliberately avoid that. "executionStats" is opt-in for when the user
        actually wants timings / docs-examined, and even then we cap it with
        maxTimeMS so a bad filter can't pin a secondary."""
        if verbosity not in ("queryPlanner", "executionStats", "allPlansExecution"):
            verbosity = "queryPlanner"
        client = self._client(name)
        find_cmd: dict[str, Any] = {
            "find": coll,
            "filter": filter_ or {},
            "limit": min(max(limit, 1), MAX_RESULT_DOCS),
        }
        if sort:
            find_cmd["sort"] = dict(sort)
        # maxTimeMS lives on the inner command for execution verbosities; for
        # pure planning it's a no-op but harmless. The comment lets cancel
        # find and killOp an executionStats run.
        find_cmd["maxTimeMS"] = timeout_ms
        if comment:
            find_cmd["comment"] = comment
        return client[db].command(
            {"explain": find_cmd, "verbosity": verbosity},
            maxTimeMS=timeout_ms,
        )

    def _do_aggregate(
        self, name: str, db: str, coll: str,
        stages: list[dict], timeout_ms: int, final_limit: int | None,
        comment: str | None = None,
    ) -> list[dict[str, Any]]:
        """Run an aggregation pipeline read-only. allowDiskUse stays off so
        a heavy pipeline can't quietly spill to disk on a shared cluster."""
        client = self._client(name)
        pipeline = list(stages)
        if final_limit and not _has_terminal_stage(pipeline):
            pipeline.append({"$limit": min(max(final_limit, 1), MAX_RESULT_DOCS)})
        # Reject obvious write stages defensively, even though our endpoints
        # don't expose them — defense in depth, the whole tool is read-only.
        for s in pipeline:
            for op in s.keys():
                if op in _WRITE_STAGES:
                    raise PyMongoError(f"write stage {op} not allowed in read-only explorer")
        cur = client[db][coll].aggregate(
            pipeline, maxTimeMS=timeout_ms, allowDiskUse=False, comment=comment,
        )
        return _collect(cur)

    # ---- generic job dispatch ------------------------------------------

    def start_job(
        self,
        kind: str,
        name: str, db: str, coll: str,
        fn: Callable[..., Any],
        meta: dict | None = None,
        timeout_ms: int = 0,
    ) -> Job:
        """Spawn a daemon thread, return the Job. Caller can wait on
        job.done_event for a sync fast path, or poll get_job() later.

        `fn` is called with the job's op_comment (fn(comment)) so the work can
        tag its MongoDB operation for best-effort killOp on cancel. Jobs whose
        timeout exceeds HEAVY_THRESHOLD_MS run in the slow lane (see _run_job)."""
        # Validate connection synchronously so caller errors out cleanly.
        self._client(name)
        job_id = uuid.uuid4().hex
        heavy = timeout_ms > HEAVY_THRESHOLD_MS
        # Unique, greppable marker so cancel can find this op via $currentOp.
        op_comment = f"mxp:{kind}:{job_id}"
        job = Job(id=job_id, kind=kind, conn=name, db=db, coll=coll, meta=meta or {},
                  heavy=heavy, timeout_ms=timeout_ms, op_comment=op_comment,
                  status="queued" if heavy else "running")
        with self._jobs_lock:
            self._gc_jobs_locked()
            self._jobs[job_id] = job
        t = threading.Thread(
            target=self._run_job, args=(job_id, fn), daemon=True,
            name=f"{kind}-{name}.{db}.{coll}",
        )
        t.start()
        return job

    def _acquire_heavy_slot(self, job: Job) -> bool:
        """Block until this connection has a free heavy slot, or the job is
        cancelled while queued. Returns False if it was cancelled first."""
        while True:
            with self._jobs_lock:
                if job.status == "cancelled":
                    return False
                running = self._heavy_running.get(job.conn, 0)
                if running < MAX_HEAVY_JOBS_PER_CONN:
                    self._heavy_running[job.conn] = running + 1
                    job.status = "running"
                    job.started_at = time.time()
                    return True
            time.sleep(0.25)

    def _release_heavy_slot(self, job: Job) -> None:
        with self._jobs_lock:
            n = self._heavy_running.get(job.conn, 0)
            if n <= 1:
                self._heavy_running.pop(job.conn, None)
            else:
                self._heavy_running[job.conn] = n - 1

    def _run_job(self, job_id: str, fn: Callable[..., Any]) -> None:
        with self._jobs_lock:
            job = self._jobs.get(job_id)
        if job is None:
            return
        # Heavy jobs wait for a slow-lane slot so they can't starve the pool.
        if job.heavy:
            if not self._acquire_heavy_slot(job):
                job.done_event.set()  # cancelled while queued
                return
        try:
            # Keep the client pinned for the whole run so the idle reaper can't
            # close it mid-flight (a heavy job easily outlives the idle window).
            self._client(job.conn)  # touch: stamps last_used now
            value = fn(job.op_comment)
            with self._jobs_lock:
                # A cancel that landed while we were running wins: the result
                # is discarded and the status stays "cancelled".
                if job.status != "cancelled":
                    job.result = value
                    job.truncated = bool(getattr(value, "truncated", False))
                    job.status = "done"
                    job.finished_at = time.time()
        except Exception as e:
            with self._jobs_lock:
                # killOp makes the in-flight op raise ("operation was
                # interrupted"). That's the cancel working, not a failure —
                # never let it overwrite the cancelled status.
                if job.status != "cancelled":
                    job.error = str(e)
                    job.status = "error"
                    job.finished_at = time.time()
        finally:
            # Stamp last-used so the reaper's idle clock starts fresh from job
            # end, and release the slow-lane slot if this was a heavy job.
            self._stamp_used(job.conn)
            if job.heavy:
                self._release_heavy_slot(job)
            job.done_event.set()

    def _stamp_used(self, name: str) -> None:
        with self._lock:
            if name in self._clients:
                self._last_used[name] = time.time()

    # Convenience wrappers each endpoint uses ----------------------------
    # Each lambda takes the op_comment injected by _run_job and threads it to
    # the underlying operation so cancel can killOp it. Every wrapper honours
    # the UI's timeout (clamped to [1s, MAX_AGGREGATE_TIMEOUT_MS]).

    def job_find(self, name, db, coll, *, filter_, projection, sort, skip, limit,
                 timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, DEFAULT_QUERY_TIMEOUT_MS)
        return self.start_job(
            "find", name, db, coll,
            lambda c: self._do_find(name, db, coll, filter_, projection, sort, skip, limit, ms, c),
            meta={"filter": filter_, "limit": limit, "skip": skip, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_sample(self, name, db, coll, *, size, timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, DEFAULT_QUERY_TIMEOUT_MS)
        return self.start_job(
            "sample", name, db, coll,
            lambda c: self._do_sample(name, db, coll, size, ms, c),
            meta={"size": size, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_schema_sample(self, name, db, coll, *, size, timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, DEFAULT_QUERY_TIMEOUT_MS)
        return self.start_job(
            "schema_sample", name, db, coll,
            lambda c: self._do_schema_sample(name, db, coll, size, ms, c),
            meta={"size": size, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_count(self, name, db, coll, *, filter_, timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, LONG_COUNT_TIMEOUT_MS)
        return self.start_job(
            "count", name, db, coll,
            lambda c: self._do_count(name, db, coll, filter_, ms, c),
            meta={"filter": filter_, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_explain(self, name, db, coll, *, filter_, sort, limit, verbosity="queryPlanner",
                    timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, DEFAULT_QUERY_TIMEOUT_MS)
        return self.start_job(
            "explain", name, db, coll,
            lambda c: self._do_explain(name, db, coll, filter_, sort, limit, verbosity, ms, c),
            meta={"filter": filter_, "limit": limit, "verbosity": verbosity, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_aggregate(self, name, db, coll, *, stages, final_limit=50, timeout_ms=None) -> Job:
        ms = _clamp_timeout(timeout_ms, AGGREGATE_TIMEOUT_MS)
        return self.start_job(
            "aggregate", name, db, coll,
            lambda c: self._do_aggregate(name, db, coll, stages, ms, final_limit, c),
            meta={"stages": stages, "final_limit": final_limit, "timeout_ms": ms},
            timeout_ms=ms,
        )

    def job_aggregate_preview(self, name, db, coll, *, stages, size, timeout_ms=None) -> Job:
        """Run the given (already sliced + normalized) stages then $limit size.
        An empty stage list previews the raw collection with a cheap $limit —
        not $sample, which can degrade to a collection scan."""
        sliced = list(stages)
        sliced.append({"$limit": min(max(size, 1), MAX_PREVIEW_DOCS)})
        ms = _clamp_timeout(timeout_ms, PREVIEW_TIMEOUT_MS)
        return self.start_job(
            "preview", name, db, coll,
            lambda c: self._do_aggregate(name, db, coll, sliced, ms, None, c),
            meta={"size": size, "stages": stages, "timeout_ms": ms},
            timeout_ms=ms,
        )

    # ---- job inspection -------------------------------------------------

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._jobs_lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            elapsed = (job.finished_at or time.time()) - job.started_at
            return {
                "id": job.id,
                "kind": job.kind,
                "conn": job.conn,
                "db": job.db,
                "coll": job.coll,
                "status": job.status,
                "result": job.result,
                "error": job.error,
                "elapsed_ms": round(elapsed * 1000),
                "meta": job.meta,
                "heavy": job.heavy,
                "timeout_ms": job.timeout_ms,
                "truncated": job.truncated,
            }

    def cancel_job(self, job_id: str) -> bool:
        """Cancel a job: mark it cancelled, discard the result, AND make a
        best-effort attempt to kill the underlying MongoDB operation so it
        stops consuming server cursors/CPU instead of running to maxTimeMS."""
        with self._jobs_lock:
            job = self._jobs.get(job_id)
            if job is None or job.status not in ("running", "queued"):
                return False
            was_queued = job.status == "queued"
            job.status = "cancelled"
            job.finished_at = time.time()
            job.done_event.set()
            comment, conn = job.op_comment, job.conn
        # A still-queued heavy job never acquired a slot and never hit the DB,
        # so there's nothing to kill server-side. Otherwise killOp in the
        # background (don't block the HTTP response on $currentOp).
        if comment and not was_queued:
            threading.Thread(target=self._kill_with_retry, args=(conn, comment),
                             daemon=True, name=f"cancel-{job_id[:8]}").start()
        return True

    def _kill_with_retry(self, name: str, comment: str) -> None:
        """A cancel can land in the gap between the job thread starting and
        its op appearing in $currentOp (driver still selecting a server /
        sending). Retry briefly so that race doesn't let the op run on."""
        for delay in (0, 0.3, 1.0):
            time.sleep(delay)
            try:
                if self._kill_op_by_comment(name, comment):
                    return
            except Exception:
                return  # no privilege / unreachable — maxTimeMS is the backstop

    def _kill_op_by_comment(self, name: str, comment: str) -> bool:
        """Find the in-flight op carrying our comment marker and killOp it.
        Returns True if at least one op was found and killed.

        Best-effort: requires the connection's user to have the killop /
        inprog privileges (Atlas often grants these). If not, the op simply
        runs to its maxTimeMS — no worse than before. Limitation: with
        secondaryPreferred reads, $currentOp runs on one selected member;
        if the op landed on a different secondary it won't be found."""
        client = self._existing_client(name)
        if client is None:
            return False
        admin = client.admin
        cursor = admin.aggregate([
            {"$currentOp": {"allUsers": True, "idleConnections": False}},
            {"$match": {"$or": [{"command.comment": comment},
                                {"command.explain.comment": comment},
                                {"originatingCommand.comment": comment}]}},
        ], maxTimeMS=5_000)
        killed = False
        for op in cursor:
            opid = op.get("opid")
            if opid is not None:
                admin.command("killOp", op=opid)
                killed = True
        return killed

    def _gc_jobs_locked(self) -> None:
        cutoff = time.time() - JOB_RETENTION_SECONDS
        for jid, j in list(self._jobs.items()):
            if j.finished_at is not None and j.finished_at < cutoff:
                self._jobs.pop(jid, None)

    # ---- cache control --------------------------------------------------

    def invalidate(self, name: str, db: str | None = None, coll: str | None = None) -> None:
        if coll and db:
            self._cache.invalidate(prefix=f"{name}:{db}:{coll}:")
        elif db:
            self._cache.invalidate(prefix=f"{name}:{db}:")
        else:
            self._cache.invalidate(prefix=f"{name}:")


_WRITE_STAGES = {"$out", "$merge"}

# bson wrapper types that look like dicts to extended-JSON but are scalar
# values — schema sampling must not recurse into them as if they were subdocs.
_BSON_SCALARS = (ObjectId, _dt.datetime, Decimal128, Int64, Timestamp, Binary)


def _is_bson_wrapper(value: Any) -> bool:
    """True if a dict is actually an extended-JSON wrapper ($oid/$date/etc.),
    not a real embedded document — so schema sampling stops recursing."""
    if not isinstance(value, dict) or len(value) != 1:
        return False
    only_key = next(iter(value))
    return only_key in {
        "$oid", "$date", "$numberLong", "$numberDecimal",
        "$binary", "$timestamp", "$regularExpression", "$numberDouble",
    }


def _bson_type_name(value: Any) -> str:
    """Map a sampled value (raw bson/python type) to a short type label."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, ObjectId):
        return "objectId"
    if isinstance(value, _dt.datetime):
        return "date"
    # Int64 must be checked before int (Int64 subclasses int). Labels match the
    # frontend's bsonType() exactly so the Schema tab and doc tree agree.
    if isinstance(value, Int64):
        return "int64"
    if isinstance(value, int):
        return "int32"
    if isinstance(value, float):
        return "double"
    if isinstance(value, Decimal128):
        return "decimal"
    if isinstance(value, str):
        return "string"
    if isinstance(value, Timestamp):
        return "timestamp"
    if isinstance(value, Binary):
        return "binary"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        # An extended-JSON wrapper still scalar-types correctly; real docs are objects.
        if _is_bson_wrapper(value):
            k = next(iter(value))
            return {
                "$oid": "objectId", "$date": "date", "$numberLong": "int64",
                "$numberInt": "int32", "$numberDecimal": "decimal", "$binary": "binary",
                "$timestamp": "timestamp", "$regularExpression": "regex",
                "$numberDouble": "double",
            }.get(k, "object")
        return "object"
    return type(value).__name__


def _clamp_timeout(requested_ms, default_ms):
    """Clamp a UI-supplied timeout into [1s, MAX_AGGREGATE_TIMEOUT_MS].
    None / 0 / negative falls back to the default for the call site."""
    try:
        v = int(requested_ms) if requested_ms else 0
    except (TypeError, ValueError):
        v = 0
    if v <= 0:
        return default_ms
    return max(1000, min(v, MAX_AGGREGATE_TIMEOUT_MS))


def _has_terminal_stage(pipeline: list[dict]) -> bool:
    """True if the pipeline already ends with a stage that bounds output."""
    if not pipeline:
        return False
    last = pipeline[-1]
    for op in last.keys():
        if op in {"$limit", "$count", "$out", "$merge", "$facet"}:
            return True
    return False


def _uri_with_db(uri: str, db: str) -> str:
    """Insert/replace the database name in a Mongo URI's path.

    Handles both mongodb:// and mongodb+srv://. We avoid urlparse's
    netloc rewriting because Atlas URIs with passwords interact awkwardly
    with reserved characters."""
    if not db:
        return uri
    # Split off query string; rejoin after.
    head, sep, query = uri.partition("?")
    # head looks like: mongodb+srv://user:pass@host[/db]
    scheme_split = head.split("://", 1)
    if len(scheme_split) != 2:
        return uri  # malformed; let mongosh complain
    scheme, rest = scheme_split
    # rest = user:pass@host[/db]
    if "/" in rest:
        host_part, _, _existing_db = rest.partition("/")
        new_rest = f"{host_part}/{db}"
    else:
        new_rest = f"{rest}/{db}"
    return f"{scheme}://{new_rest}{sep}{query}" if sep else f"{scheme}://{new_rest}"


def to_extended_json(value: Any) -> Any:
    """Convert pymongo result to plain JSON in RELAXED extended-JSON.

    Used for METADATA responses (stats, counts, explain, schema-sample) where
    the frontend reads numbers as bare JS numbers. Relaxed keeps int32/int64/
    double as plain numbers and dates as ISO strings — do NOT use this for
    raw document results, which need exact type tagging (see to_canonical_json)."""
    return json.loads(json_util.dumps(value))


def to_canonical_json(value: Any) -> Any:
    """Convert pymongo document results in CANONICAL extended-JSON.

    Used for raw DOCUMENT results (find/sample/pipeline/preview) so the UI can
    tell int32 ($numberInt) from int64 ($numberLong) from double ($numberDouble).
    This is also a correctness fix: int64 values past 2**53 survive as strings
    instead of silently losing precision when JS parses them as Number. The
    cost is purely serialization-side string assembly — no extra DB work."""
    return json.loads(json_util.dumps(value, json_options=json_util.CANONICAL_JSON_OPTIONS))


def from_extended_json(text: str) -> Any:
    """Parse a user-supplied query the way Compass's filter box does.

    Accepts both strict extended-JSON ($oid/$date/...) AND relaxed MongoDB
    shell syntax: unquoted keys, unquoted $operators, single-quoted strings,
    trailing commas, and shell helpers (ObjectId(), ISODate()/Date(),
    NumberLong/Int/Decimal(), /regex/flags).

    Strategy: try strict first (fast, zero risk for already-valid input); only
    if that fails do we normalize shell syntax and retry. Errors from the
    normalized attempt are surfaced with the original text for a clear message."""
    if not text or not text.strip():
        return {}
    try:
        return json_util.loads(text)
    except Exception:
        normalized = _normalize_shell_query(text)
        try:
            return json_util.loads(normalized)
        except Exception as e:
            raise ValueError(f"could not parse query: {e}") from e


# Shell helpers Compass accepts, mapped to their extended-JSON equivalents.
# Each takes the already-parsed inner text (without the surrounding parens).
_SHELL_HELPERS = {
    "ObjectId", "ISODate", "Date", "NumberLong", "NumberInt",
    "NumberDecimal", "UUID", "BinData", "Timestamp",
}
_IDENT_START = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$"
_IDENT_CHARS = _IDENT_START + "0123456789."


def _normalize_shell_query(text: str) -> str:
    """Rewrite MongoDB-shell-style query text into strict extended-JSON.

    A single string-aware pass: string literals are copied verbatim (so a
    value containing { : ' or / is never mangled), and only tokens *outside*
    strings are transformed — key barewords get quoted, single quotes become
    double, shell helpers become $-wrappers, and /regex/ becomes
    $regularExpression.

    A container stack tracks whether we're inside an object or an array, so
    we know if the next token is a KEY (after `{` or `,` in an object) or a
    VALUE (after `:`, or anywhere in an array). That distinction matters:
    a bareword key is quoted, but a bareword VALUE that isn't a known literal
    or helper is rejected — Compass errors on `{status: A}` and so do we,
    instead of silently querying for the string "A"."""
    out: list[str] = []
    i, n = 0, len(text)
    stack: list[str] = []          # '{' or '['
    expect = "value"               # "key" | "value" | "after"

    def skip_ws(j: int) -> int:
        while j < n and text[j] in " \t\r\n":
            j += 1
        return j

    def after_value() -> None:
        nonlocal expect
        expect = "after"

    while i < n:
        c = text[i]
        if c in " \t\r\n":
            out.append(c); i += 1; continue
        if c == "{":
            stack.append("{"); out.append(c); i += 1; expect = "key"; continue
        if c == "[":
            stack.append("["); out.append(c); i += 1; expect = "value"; continue
        if c in "}]":
            if stack:
                stack.pop()
            out.append(c); i += 1; after_value(); continue
        if c == ":":
            out.append(c); i += 1; expect = "value"; continue
        if c == ",":
            # Drop trailing commas (before } or ]) — Compass tolerates them,
            # strict JSON does not.
            k = skip_ws(i + 1)
            if k < n and text[k] in "}]":
                i += 1; continue
            out.append(c); i += 1
            expect = "key" if (stack and stack[-1] == "{") else "value"
            continue
        # String literal — single or double quoted. Re-emit as a JSON double-
        # quoted string, escaping as needed.
        if c in "'\"":
            s, i = _read_string(text, i)
            out.append(json.dumps(s)); after_value(); continue
        # Regex literal /pattern/flags — only where a value is expected.
        if c == "/" and expect == "value":
            pattern, flags, i = _read_regex(text, i)
            out.append(json.dumps({"$regularExpression": {"pattern": pattern, "options": flags}}))
            after_value(); continue
        # Identifier: key, literal, or shell helper call.
        if c in _IDENT_START:
            j = i + 1
            while j < n and text[j] in _IDENT_CHARS:
                j += 1
            ident = text[i:j]
            if expect == "key":
                out.append(json.dumps(ident)); i = j; after_value(); continue
            # `new Date(...)`, `new ObjectId(...)` — drop the `new`.
            if ident == "new":
                i = skip_ws(j); continue
            k = skip_ws(j)
            if k < n and text[k] == "(" and ident in _SHELL_HELPERS:
                rendered, i = _read_helper(text, ident, k)
                out.append(rendered); after_value(); continue
            if ident in ("true", "false", "null"):
                out.append(ident); i = j; after_value(); continue
            if ident in ("NaN", "Infinity"):
                # A preceding unary minus was already emitted as "-"; fold it.
                neg = bool(out) and out[-1] == "-"
                if neg:
                    out.pop()
                out.append(json.dumps({"$numberDouble": ("-" if neg else "") + ident}))
                i = j; after_value(); continue
            if ident == "undefined":
                raise ValueError("undefined is not a valid query value — use null")
            if k < n and text[k] == "(":
                raise ValueError(f"unsupported shell function {ident}()")
            raise ValueError(
                f"unexpected bare word {ident!r} — wrap it in quotes if it's a string")
        # A sign directly before NaN/Infinity: emit it; the ident branch folds it.
        if c in "+-" and i + 1 < n and text[i + 1] in _IDENT_START:
            if c == "-":
                out.append(c)
            i += 1; continue
        # Numeric literal — consume the whole token (1.5e-3) in one go so the
        # exponent isn't mistaken for a bareword.
        if c in "+-.0123456789":
            j = i + 1
            while j < n and (text[j] in "0123456789.eE" or
                             (text[j] in "+-" and text[j - 1] in "eE")):
                j += 1
            out.append(text[i:j].lstrip("+")); i = j; after_value(); continue
        # Anything else passes through; strict JSON parsing reports it.
        out.append(c); i += 1
    return "".join(out)


def _read_string(text: str, i: int) -> tuple[str, int]:
    """Read a quoted string starting at text[i] (quote char). Returns the
    decoded value and the index just past the closing quote."""
    quote = text[i]
    i += 1
    buf: list[str] = []
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            nxt = text[i + 1]
            # Preserve standard JSON escapes; for others keep the char as-is.
            if nxt in "\\\"'/bfnrtu":
                if nxt == "'":
                    buf.append("'")        # \' has no meaning in JSON
                else:
                    buf.append("\\"); buf.append(nxt)
            else:
                buf.append(nxt)
            i += 2; continue
        if ch == quote:
            i += 1
            break
        buf.append(ch); i += 1
    # buf may contain raw JSON escape sequences (e.g. \n); decode via json.
    raw = "".join(buf)
    try:
        return json.loads('"' + raw + '"'), i
    except Exception:
        return raw, i


def _read_regex(text: str, i: int) -> tuple[str, str, int]:
    """Read /pattern/flags starting at the opening slash."""
    i += 1
    n = len(text)
    buf: list[str] = []
    while i < n and text[i] != "/":
        if text[i] == "\\" and i + 1 < n:
            buf.append(text[i]); buf.append(text[i + 1]); i += 2; continue
        buf.append(text[i]); i += 1
    pattern = "".join(buf)
    i += 1  # past closing /
    fstart = i
    while i < n and text[i] in "imxslu":
        i += 1
    return pattern, text[fstart:i], i


def _split_args(inner: str) -> list[str]:
    """Split helper-call arguments on top-level commas (quote- and
    nesting-aware, so Timestamp({t: 1, i: 2}) stays one argument)."""
    args, buf, quote, depth = [], [], None, 0
    for ch in inner:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in "'\"":
            quote = ch; buf.append(ch); continue
        if ch in "{[(":
            depth += 1
        elif ch in "}])":
            depth -= 1
        elif ch == "," and depth == 0:
            args.append("".join(buf).strip()); buf = []; continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail or args:
        args.append(tail)
    return args


def _unquote(s: str) -> str:
    s = s.strip()
    if len(s) >= 2 and s[0] in "'\"" and s[-1] == s[0]:
        return s[1:-1]
    return s


def _read_helper(text: str, ident: str, paren: int) -> tuple[str, int]:
    """Render a shell helper call (e.g. ObjectId("..")) as extended-JSON.
    `paren` indexes the opening '('. Returns (json_fragment, index_past_')')."""
    depth, j, n, quote = 0, paren, len(text), None
    while j < n:
        ch = text[j]
        if quote:
            if ch == "\\":
                j += 2; continue
            if ch == quote:
                quote = None
        elif ch in "'\"":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                j += 1
                break
        j += 1
    else:
        raise ValueError(f"unclosed {ident}( … — missing ')'")
    args = [_unquote(a) for a in _split_args(text[paren + 1:j - 1])]
    arg = args[0] if args else ""

    def need_arg() -> str:
        if not arg:
            raise ValueError(f"{ident}() needs an argument")
        return arg

    if ident in ("ISODate", "Date"):
        # Shell semantics: no argument means "now".
        if not arg:
            now = _dt.datetime.now(_dt.timezone.utc)
            arg = now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"
        elif arg.lstrip("-").isdigit():
            return json.dumps({"$date": {"$numberLong": arg}}), j   # epoch millis
        return json.dumps({"$date": arg}), j
    if ident == "ObjectId":
        return json.dumps({"$oid": need_arg()}), j
    if ident == "NumberLong":
        return json.dumps({"$numberLong": arg or "0"}), j
    if ident == "NumberInt":
        return json.dumps({"$numberInt": arg or "0"}), j
    if ident == "NumberDecimal":
        return json.dumps({"$numberDecimal": arg or "0"}), j
    if ident == "UUID":
        return json.dumps({"$uuid": need_arg()}), j
    if ident == "Timestamp":
        # Timestamp(t, i) — or Timestamp({t: .., i: ..}) in newer shells.
        try:
            if len(args) == 2:
                t, inc = int(args[0]), int(args[1])
            elif len(args) == 1 and args[0].startswith("{"):
                obj = json_util.loads(_normalize_shell_query(args[0]))
                t, inc = int(obj["t"]), int(obj["i"])
            else:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise ValueError("Timestamp() expects Timestamp(<seconds>, <increment>)") from None
        return json.dumps({"$timestamp": {"t": t, "i": inc}}), j
    if ident == "BinData":
        # BinData(subtype, "base64")
        if len(args) != 2:
            raise ValueError('BinData() expects BinData(<subtype>, "<base64>")')
        try:
            sub = int(args[0], 0)
        except ValueError:
            raise ValueError(f"BinData subtype must be a number, got {args[0]!r}") from None
        return json.dumps({"$binary": {"base64": args[1], "subType": f"{sub:02x}"}}), j
    raise ValueError(f"unsupported shell function {ident}()")
