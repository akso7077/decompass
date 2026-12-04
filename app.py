"""Flask read-only Mongo explorer (Decompass).

Run from source:
    python app.py            # dev server
    python app.py --serve    # waitress, logs to logs/ (used by service/install-task.ps1)
Then open http://127.0.0.1:5057

Also packagable into a standalone Windows .exe — see README ("Building the
executable"). When frozen, templates/ and static/ are unpacked from the bundle
via resource_path(); see also CONNECTIONS_FILE in mongo_service.py for where
saved connections persist.
"""
from __future__ import annotations

import os
import sys
import webbrowser

from flask import Flask, jsonify, render_template, request
from pymongo.errors import PyMongoError
from werkzeug.exceptions import HTTPException

from mongo_service import (
    MongoService, from_extended_json, to_extended_json, to_canonical_json,
    MAX_RESULT_DOCS, MAX_PREVIEW_DOCS,
)


def resource_path(rel: str) -> str:
    """Absolute path to a bundled resource, working both from source and from a
    PyInstaller bundle. PyInstaller unpacks data files (templates/, static/) to
    a temp dir exposed as sys._MEIPASS; from source they sit next to this file."""
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, rel)

# Job kinds whose result is raw documents — serialize CANONICAL so the UI can
# distinguish int32/int64/double and big int64s keep full precision. All other
# kinds (count/explain/schema_sample) are metadata read as bare numbers → relaxed.
_DOC_RESULT_KINDS = {"find", "sample", "aggregate", "preview"}


def _serialize_result(kind, result):
    return (to_canonical_json if kind in _DOC_RESULT_KINDS else to_extended_json)(result)


HOST = "127.0.0.1"
PORT = int(os.environ.get("DECOMPASS_PORT", "5057"))

app = Flask(
    __name__,
    template_folder=resource_path("templates"),
    static_folder=resource_path("static"),
)
# Preserve server field order: documents and compound-index keys are ordered in
# MongoDB, and Flask's default alphabetical sort would scramble them.
app.json.sort_keys = False
service = MongoService()

# Default sync wait window for read jobs. Below this the request blocks
# and returns the result inline; over this we hand back {status:"running"}
# and the client polls /api/jobs/<id>. Tuned to feel instant on fast
# queries while keeping slow ones non-blocking across tabs.
DEFAULT_SYNC_WAIT_MS = 2000
MAX_SYNC_WAIT_MS = 10_000


# ---- local-only request gate ------------------------------------------
#
# The server has no login: anything that can reach 127.0.0.1:PORT can drive
# it. Two browser-borne attacks matter for a localhost tool:
#   * DNS rebinding — evil.com re-resolves to 127.0.0.1 and talks to us as
#     "same origin". Defeated by requiring the Host header to be our own
#     loopback name (the rebinding page still sends Host: evil.com).
#   * CSRF — a page you visit fires a cross-site POST (text/plain needs no
#     preflight). Defeated by requiring a custom header on every API call:
#     a cross-origin page can only add one after a CORS preflight, which we
#     never answer, and the Origin check is a second belt.

_ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
_ALLOWED_ORIGINS = {f"http://{h}" for h in _ALLOWED_HOSTS}
CSRF_HEADER = "X-Decompass"


@app.before_request
def _local_only_gate():
    if request.host not in _ALLOWED_HOSTS:
        return _err("forbidden host", 403)
    if not request.path.startswith("/api/"):
        return None  # page + static assets: Host check is enough
    origin = request.headers.get("Origin")
    if origin and origin not in _ALLOWED_ORIGINS:
        return _err("forbidden origin", 403)
    if request.headers.get(CSRF_HEADER) != "1":
        return _err(f"missing {CSRF_HEADER} header", 403)
    return None


@app.errorhandler(Exception)
def _json_errors(e):
    """API routes always answer JSON — never an HTML error page the client
    can't parse. Non-API routes keep Flask's default handling."""
    if isinstance(e, HTTPException):
        if request.path.startswith("/api/"):
            return _err(e.description or e.name, e.code or 500)
        return e
    if isinstance(e, ValueError):
        return _err(str(e), 400)
    if isinstance(e, KeyError):
        return _err(str(e).strip("'\""), 404)
    if isinstance(e, PyMongoError):
        return _err(str(e), 502)
    app.logger.exception("unhandled error")
    return _err(f"internal error: {e}", 500)


def _err(msg: str, status: int = 400):
    return jsonify({"ok": False, "error": msg}), status


def _ok(value):
    return jsonify({"ok": True, "data": to_extended_json(value)})


def _body() -> dict:
    """JSON request body or {} — never raises on an empty/absent body."""
    body = request.get_json(silent=True)
    return body if isinstance(body, dict) else {}


def _int(body: dict, key: str, default: int | None, *, lo: int | None = None,
         hi: int | None = None) -> int | None:
    """Parse an integer field with a clean 400 on garbage input."""
    raw = body.get(key)
    if raw is None or raw == "":
        return default
    try:
        v = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{key} must be an integer, got {raw!r}") from None
    if lo is not None:
        v = max(lo, v)
    if hi is not None:
        v = min(hi, v)
    return v


def _sync_wait(body: dict, default: int = DEFAULT_SYNC_WAIT_MS) -> int:
    return _int(body, "sync_wait_ms", default, lo=0, hi=MAX_SYNC_WAIT_MS)


def _await_or_defer(job, sync_wait_ms: int = DEFAULT_SYNC_WAIT_MS):
    """Wait briefly for the job; return either the inline result or a
    job_id the client can poll. Same response shape either way so the
    frontend has one path."""
    job.done_event.wait(timeout=sync_wait_ms / 1000.0)
    snap = service.get_job(job.id)
    if snap is None:
        return _err("job lost", 500)
    data = {"status": snap["status"], "job_id": snap["id"],
            "elapsed_ms": snap["elapsed_ms"], "heavy": snap["heavy"],
            "truncated": snap["truncated"]}
    if snap["status"] == "done":
        data["result"] = _serialize_result(snap["kind"], snap["result"])
    elif snap["status"] == "error":
        data["error"] = snap["error"]
    return jsonify({"ok": True, "data": data})


# ---- pages -------------------------------------------------------------

@app.get("/")
def index():
    return render_template("index.html")


# ---- connections -------------------------------------------------------

@app.get("/api/connections")
def connections_list():
    return jsonify({"ok": True, "data": service.list_connections()})


@app.post("/api/connections")
def connections_add():
    body = _body()
    try:
        service.add_connection(
            name=(body.get("name") or "").strip(),
            uri=(body.get("uri") or "").strip(),
            default_db=(body.get("default_db") or "").strip() or None,
            overwrite=bool(body.get("overwrite")),
        )
    except FileExistsError as e:
        return _err(str(e), 409)
    return jsonify({"ok": True})


@app.delete("/api/connections/<name>")
def connections_remove(name: str):
    service.remove_connection(name)
    return jsonify({"ok": True})


@app.get("/api/connections/<name>/uri")
def connections_uri(name: str):
    """Full, non-redacted connection string — only for the copy action."""
    try:
        return jsonify({"ok": True, "data": {"uri": service.get_full_uri(name)}})
    except KeyError as e:
        return _err(str(e), 404)


@app.post("/api/connections/<name>/ping")
def connections_ping(name: str):
    # ?passive=1 (the background sweep) only pings already-open clients and
    # never resurrects a reaped one; a manual ping click is active.
    passive = request.args.get("passive") in ("1", "true", "yes")
    try:
        return jsonify({"ok": True, "data": service.ping(name, passive=passive)})
    except PyMongoError as e:
        return _err(f"ping failed: {e}", 502)


@app.get("/api/connections/idle-status")
def connections_idle_status():
    """Per-connection liveness (open client? how long idle?) so the sidebar
    can show a 'sleeping' state for reaped/never-opened connections."""
    return jsonify({"ok": True, "data": service.idle_status()})


@app.post("/api/connections/<name>/invalidate")
def connections_invalidate(name: str):
    service.invalidate(name, db=request.args.get("db"), coll=request.args.get("coll"))
    return jsonify({"ok": True})


@app.post("/api/connections/<name>/mongosh")
def connections_mongosh(name: str):
    """Spawn mongosh in a new console window. The body may include
    {"db": "<name>"} to land directly in that database."""
    try:
        return jsonify({"ok": True, "data": service.open_mongosh(name, db=_body().get("db"))})
    except FileNotFoundError as e:
        return _err(str(e), 500)
    except OSError as e:
        return _err(f"failed to launch mongosh: {e}", 500)


# ---- metadata ----------------------------------------------------------

@app.get("/api/<name>/databases")
def databases(name: str):
    return _ok(service.list_databases(name))


@app.get("/api/<name>/<db>/collections")
def collections(name: str, db: str):
    return _ok(service.list_collections(name, db))


@app.get("/api/<name>/<db>/<coll>/stats")
def coll_stats(name: str, db: str, coll: str):
    return _ok(service.collection_stats(name, db, coll))


@app.get("/api/<name>/<db>/<coll>/indexes")
def coll_indexes(name: str, db: str, coll: str):
    return _ok(service.list_indexes(name, db, coll))


@app.get("/api/<name>/<db>/<coll>/index-usage")
def coll_index_usage(name: str, db: str, coll: str):
    return _ok(service.index_usage(name, db, coll))


@app.get("/api/<name>/<db>/<coll>/schema")
def coll_schema(name: str, db: str, coll: str):
    return _ok(service.collection_schema(name, db, coll))


# ---- queries -----------------------------------------------------------

def _parse_sort(raw: str | None):
    if not raw or not str(raw).strip():
        return None
    parsed = from_extended_json(raw)
    if isinstance(parsed, dict):
        return list(parsed.items()) or None
    if isinstance(parsed, list):
        return parsed or None
    raise ValueError("sort must be an object like { field: 1 }")


def _parse_doc(raw, what: str):
    """Parse a filter/projection box; must be an object (or empty)."""
    parsed = from_extended_json(raw or "")
    if not isinstance(parsed, dict):
        raise ValueError(f"{what} must be an object, got {type(parsed).__name__}")
    return parsed


@app.post("/api/<name>/<db>/<coll>/find")
def coll_find(name: str, db: str, coll: str):
    body = _body()
    try:
        filter_ = _parse_doc(body.get("filter"), "filter")
        projection = _parse_doc(body.get("projection"), "projection") or None
        sort = _parse_sort(body.get("sort"))
    except ValueError as e:
        return _err(f"bad query: {e}")
    job = service.job_find(
        name, db, coll, filter_=filter_, projection=projection, sort=sort,
        skip=_int(body, "skip", 0, lo=0),
        limit=_int(body, "limit", 50, lo=1, hi=MAX_RESULT_DOCS),
        timeout_ms=_int(body, "timeout_ms", None),
    )
    return _await_or_defer(job, _sync_wait(body))


@app.post("/api/<name>/<db>/<coll>/sample")
def coll_sample(name: str, db: str, coll: str):
    body = _body()
    job = service.job_sample(name, db, coll,
                             size=_int(body, "size", 20, lo=1, hi=MAX_PREVIEW_DOCS),
                             timeout_ms=_int(body, "timeout_ms", None))
    return _await_or_defer(job, _sync_wait(body))


@app.post("/api/<name>/<db>/<coll>/count")
def coll_count(name: str, db: str, coll: str):
    """Exact count. Counts on billion-doc collections take real time, so
    the sync wait window is short and the UI usually polls."""
    body = _body()
    try:
        filter_ = _parse_doc(body.get("filter"), "filter")
    except ValueError as e:
        return _err(f"bad filter: {e}")
    job = service.job_count(name, db, coll, filter_=filter_,
                            timeout_ms=_int(body, "timeout_ms", None))
    return _await_or_defer(job, _sync_wait(body, 500))  # short — we expect to defer


@app.post("/api/<name>/<db>/<coll>/explain")
def coll_explain(name: str, db: str, coll: str):
    body = _body()
    try:
        filter_ = _parse_doc(body.get("filter"), "filter")
        sort = _parse_sort(body.get("sort"))
    except ValueError as e:
        return _err(f"bad query: {e}")
    # Default queryPlanner = plan only, no execution. Client opts into
    # executionStats explicitly when it wants real timings.
    job = service.job_explain(
        name, db, coll, filter_=filter_, sort=sort,
        limit=_int(body, "limit", 50, lo=1, hi=MAX_RESULT_DOCS),
        verbosity=body.get("verbosity") or "queryPlanner",
        timeout_ms=_int(body, "timeout_ms", None),
    )
    return _await_or_defer(job, _sync_wait(body))


@app.post("/api/<name>/<db>/<coll>/schema-sample")
def coll_schema_sample(name: str, db: str, coll: str):
    """Sample a bounded number of docs and return per-field type frequency.
    Sample-only and capped server-side — never scans the whole collection."""
    body = _body()
    job = service.job_schema_sample(name, db, coll,
                                    size=_int(body, "size", 100, lo=1, hi=MAX_PREVIEW_DOCS),
                                    timeout_ms=_int(body, "timeout_ms", None))
    return _await_or_defer(job, _sync_wait(body))


# ---- aggregation pipeline ---------------------------------------------

def _normalize_stages(raw_stages):
    """Accept the UI's {op, body, enabled} stage list OR raw mongo stages.

    The UI form lets users disable stages without deleting them, which is
    why we bother with the indirection — disabled stages are skipped here.
    Errors name the 1-based stage number so the UI can point at it."""
    if isinstance(raw_stages, str):
        raw_stages = from_extended_json(raw_stages) if raw_stages.strip() else []
    if not isinstance(raw_stages, list):
        raise ValueError("stages must be a list")
    out = []
    for i, s in enumerate(raw_stages, start=1):
        if not isinstance(s, dict):
            raise ValueError(f"stage {i}: must be an object, got {type(s).__name__}")
        if "op" in s and "body" in s:
            if s.get("enabled") is False:
                continue
            op = (s.get("op") or "").strip()
            if not op.startswith("$"):
                raise ValueError(f"stage {i}: operator must start with $, got {op!r}")
            body = s["body"]
            if isinstance(body, str):
                try:
                    body = from_extended_json(body) if body.strip() else {}
                except ValueError as e:
                    raise ValueError(f"stage {i} ({op}): {e}") from None
            out.append({op: body})
        else:
            out.append(s)
    return out


@app.post("/api/<name>/<db>/<coll>/aggregate")
def coll_aggregate(name: str, db: str, coll: str):
    """Run a full pipeline. Supports `enabled` flags so the UI can mute
    stages without removing them."""
    body = _body()
    try:
        stages = _normalize_stages(body.get("stages") or [])
    except ValueError as e:
        return _err(f"bad pipeline: {e}")
    job = service.job_aggregate(name, db, coll, stages=stages,
                                final_limit=_int(body, "limit", 50, lo=1, hi=MAX_RESULT_DOCS),
                                timeout_ms=_int(body, "timeout_ms", None))
    return _await_or_defer(job, _sync_wait(body))


@app.post("/api/<name>/<db>/<coll>/aggregate/preview")
def coll_aggregate_preview(name: str, db: str, coll: str):
    """Run stages[0..up_to] + $limit so the user sees what each stage
    produces. up_to is a 0-based index into the *submitted* list (disabled
    stages included), so it always matches the row the user clicked; disabled
    stages inside the slice are then skipped. -1 means the raw collection."""
    body = _body()
    raw = body.get("stages") or []
    if not isinstance(raw, list):
        return _err("bad preview request: stages must be a list")
    up_to = _int(body, "up_to", None)
    if up_to is None:
        return _err("bad preview request: up_to is required")
    if up_to >= len(raw):
        return _err(f"up_to {up_to} out of range (pipeline has {len(raw)} stages)")
    try:
        stages = _normalize_stages(raw[: up_to + 1]) if up_to >= 0 else []
    except ValueError as e:
        return _err(f"bad pipeline: {e}")
    job = service.job_aggregate_preview(
        name, db, coll, stages=stages,
        size=_int(body, "size", 20, lo=1, hi=MAX_PREVIEW_DOCS),
        timeout_ms=_int(body, "timeout_ms", None),
    )
    return _await_or_defer(job, _sync_wait(body))


@app.post("/api/parse-stages")
def parse_stages():
    """Parse the UI's stage list into canonical extended JSON — used by the
    pipeline code export so shell-syntax bodies export correctly. Pure
    parsing; never touches a database."""
    body = _body()
    try:
        stages = _normalize_stages(body.get("stages") or [])
    except ValueError as e:
        return _err(str(e))
    return jsonify({"ok": True, "data": to_canonical_json(stages)})


# ---- jobs --------------------------------------------------------------

@app.get("/api/jobs/<job_id>")
def job_status(job_id: str):
    job = service.get_job(job_id)
    if job is None:
        return _err("job not found", 404)
    # Convert result for over-the-wire JSON only when present. Document
    # results get canonical typing; metadata stays relaxed. `meta` holds the
    # parsed filter/stages (may contain ObjectId/datetime) → relaxed JSON.
    job = {**job, "meta": to_extended_json(job["meta"])}
    if job.get("result") is not None:
        job["result"] = _serialize_result(job["kind"], job["result"])
    return jsonify({"ok": True, "data": job})


@app.delete("/api/jobs/<job_id>")
def job_cancel(job_id: str):
    return jsonify({"ok": service.cancel_job(job_id)})


@app.get("/healthz")
def healthz():
    """Liveness probe for the background-service launcher (no auth header
    needed — it reveals nothing and is still Host-gated)."""
    return jsonify({"ok": True, "app": "decompass", "pid": os.getpid()})


def _port_in_use(host: str, port: int) -> bool:
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def _setup_file_logging():
    """In --serve mode there is no console (pythonw), so everything —
    waitress, Flask, our own stderr prints — goes to a rotating log file
    next to the app (or next to the exe when frozen)."""
    import logging
    from logging.handlers import RotatingFileHandler
    from mongo_service import _data_dir
    log_dir = _data_dir() / "logs"
    log_dir.mkdir(exist_ok=True)
    handler = RotatingFileHandler(log_dir / "decompass.log", maxBytes=2_000_000,
                                  backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.addHandler(handler)
    # pythonw has no stdout/stderr; route stray prints into the log too.
    stream = open(log_dir / "decompass.stderr.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stdout or stream
    sys.stderr = sys.stderr or stream
    return logging.getLogger("decompass")


def serve_forever():
    """Production mode for the always-on background task: waitress instead
    of Flask's dev server. Exits 0 (not an error) if another instance already
    owns the port, so the scheduler's restart-on-failure doesn't loop."""
    log = _setup_file_logging()
    if _port_in_use(HOST, PORT):
        log.info("port %s already in use — another Decompass is running; exiting", PORT)
        return 0
    from waitress import serve
    log.info("Decompass serving at http://%s:%s (pid %s)", HOST, PORT, os.getpid())
    # threads: concurrent tabs + long polls; each heavy query sits in its own
    # job thread anyway, request threads only wait up to the sync window.
    serve(app, host=HOST, port=PORT, threads=16, ident="Decompass",
          channel_timeout=120)
    return 0


if __name__ == "__main__":
    if "--serve" in sys.argv:
        sys.exit(serve_forever())
    url = f"http://{HOST}:{PORT}"
    # When launched as a packaged .exe (double-clicked), pop the browser open
    # so the user isn't left staring at a console. Best-effort — failure is fine.
    if getattr(sys, "frozen", False):
        try:
            from threading import Timer
            Timer(1.0, lambda: webbrowser.open(url)).start()
        except Exception:
            pass
    print(f"Decompass running at {url}  (Ctrl+C to quit)")
    # threaded=True is the default on Flask 2.x but pin it explicitly: we
    # rely on it so concurrent tab requests don't serialize.
    app.run(host=HOST, port=PORT, debug=False, threaded=True)
