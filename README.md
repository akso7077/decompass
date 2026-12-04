<p align="center"><img src="static/logo.png" width="96" height="96" alt="Decompass logo"></p>

<h1 align="center">Decompass</h1>

<p align="center"><strong>The fast, read-only MongoDB GUI that doesn't get stuck.</strong><br>
Many clusters. Zero freezes. No accidental writes.</p>

<p align="center">
  <a href="https://decompass-f4d.pages.dev">Website</a> ·
  <a href="https://github.com/akso7077/decompass/releases/latest">Download (Windows)</a> ·
  <a href="#run">Run from source</a> ·
  <a href="benchmarks/">Benchmark</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://github.com/akso7077/decompass/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/akso7077/decompass"></a>
  <img alt="Python 3.10+" src="https://img.shields.io/badge/python-3.10%2B-blue">
  <img alt="Read-only" src="https://img.shields.io/badge/writes-none-brightgreen">
</p>

**De-compass:** the Compass you reach for when Compass won't move. It's built for
clusters with billions of documents and many saved connections, where Compass's
UI lag on metadata, find, and stats gets in the way of daily inspection.

Every cluster, tab, and slow query is isolated, so **a dead cluster or a long
query never freezes the rest**. Read-only is non-negotiable: there is no
insert/update/delete anywhere in the tool, so it's safe to point at production.
The escape hatch for writes is the **mongosh** launcher (see below).

![Decompass with eight connections: a dead cluster shows its error in its own sidebar entry while prod-1 returns 50 documents in 2 ms](docs/images/multi-cluster.png)

### Why it doesn't get stuck

| Stress test: 8 connections, one **unreachable**, one running a **15-second query** | Median | Max |
|---|---|---|
| Full browse of a healthy cluster (list DBs, list collections, stats, find 50 docs), cached | 9.5 ms | 44.2 ms |
| Same, first visit to a cluster | 30.8 ms | 54.7 ms |
| Six clusters browsed in parallel | 18.0 ms | 18.7 ms |
| The busy cluster itself, while its 15 s query runs | 8.1 ms | 11.6 ms |
| The dead cluster | clean error after 5.0 s, shown only on that cluster | |

<sub>Measured on a MacBook against a local `mongod` with fictional data, through Decompass's HTTP API. Each "cluster" is a separate connection with its own client and pool. Real clusters add network latency, and Compass wasn't part of this test. Reproduce it with [`benchmarks/`](benchmarks/).</sub>

How it's built:
- **Per-cluster isolation.** Each connection has its own `MongoClient` and pool, plus a 5 s server-selection timeout.
- **Never blocks the UI.** The server is threaded. Requests wait at most 2 s, then continue as background jobs you can poll or cancel.
- **A slow lane for heavy work.** Queries over 60 s run with at most 2 per connection, so metadata calls stay instant.
- **Caching and bounded reads.** Database and collection lists are cached for 60 s and stats for 30 s. Estimated counts come first, and schema analysis uses a bounded sample.
- **Read-only by code.** There are no write calls, `$out`/`$merge` are rejected, `allowDiskUse` is off, and reads use `secondaryPreferred`.

---

<a id="run"></a>
## Run

**Windows, no Python needed:** download `Decompass.exe` from the
[latest release](https://github.com/akso7077/decompass/releases/latest) and
double-click it.

**From source, any OS:**

```bash
git clone https://github.com/akso7077/decompass
cd decompass
```

Requirements: Python 3.10+, with `flask`, `pymongo` and `waitress` (see `requirements.txt`; waitress is only
  used by `--serve` mode).

```bash
# from the project root
pip install -r requirements.txt
python app.py
```

Using a virtualenv is recommended:

```bash
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python app.py
```

Then open **http://127.0.0.1:5057** in a browser. The server binds to localhost
only and runs threaded so a slow query in one tab never blocks another. Set
`DECOMPASS_PORT` to use a different port.

**Local-only by design.** API calls are accepted only with a `127.0.0.1`/`localhost`
Host header, a same-origin (or absent) `Origin`, and an `X-Decompass: 1` header.
That blocks other web pages you have open from driving the server (CSRF / DNS
rebinding). Scripts calling the API directly must send that header.

`connections.json` (saved connections) is created automatically on first add —
the app starts fine without it.

### Always-on (background task)

To keep Decompass running permanently, install it as a per-user scheduled task:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File service\install-task.ps1   # install + start
powershell -NoProfile -ExecutionPolicy Bypass -File service\status.ps1         # is it up?
powershell -NoProfile -ExecutionPolicy Bypass -File service\uninstall-task.ps1 # stop + remove
```

It starts at logon with no console window (`pythonw app.py --serve`), served
by **waitress** rather than Flask's dev server. It restarts within about a
minute if the process dies. A second launch exits immediately if the port is
already taken. Logs go to `logs\decompass.log`, and `GET /healthz` is a
liveness check.

It's a scheduled task rather than a Windows service on purpose. A service needs
admin to install and runs in session 0 under another account, where the mongosh
button couldn't open a console on your desktop.

**After changing the code, restart it** (templates are cached until restart):

```powershell
Stop-ScheduledTask Decompass; Start-ScheduledTask Decompass
```

For development, stop the task first so `python app.py` can bind the port.

---

## Connect

1. In the sidebar, click **+ New**.
2. Enter a **name** (letters, digits, space, `_ . @ ( ) -`), a MongoDB **URI**
   (`mongodb://…` or `mongodb+srv://…`), and an optional default DB.
   Re-using an existing name asks before replacing it. Hover a connection for
   **ping · edit · ✕**. Editing closes the old client immediately, so the next
   query goes to the new URI.
3. The status dot shows liveness:
   - 🟢 reachable · 🔴 unreachable · 🟡 checking
   - ⚪ **hollow ring = idle** — the connection was closed to save resources
     after ~5 min unused. Click the dot (or just use it) to wake it instantly.

Click a connection to expand its databases, a database to expand its
collections. Each database has a **collection search** box that filters *that
database's* list only.

---

## Explore

Click a collection to open it in a **tab**. Tabs are independent workspaces —
each keeps its own query, results, and scroll position; switching tabs never
re-runs anything. Click again (or the `+`) for a second tab on the same
collection to compare queries side by side.

### Documents tab
- **Filter**, then **Find** (or **Enter** / **Ctrl+Enter** in any box).
  **Options ▸** holds projection / sort / skip / limit / timeout. Non-default
  values show as chips next to it, so nothing is hidden.
- **‹ ›** pages through results using skip + limit.
- **Sample** — random `$sample` of documents (fast, bounded).
- **Count** — exact count, runs in the background (you can keep working).
- **Timeout (s)** — server-side `maxTimeMS` for find, count, explain-with-stats
  and sample (see *Long-running*).
- **History ▾** — re-run a recent query for this collection.
- Errors show in a red banner, and the offending box is outlined. Each document
  card has **expand** and **copy** (extended JSON) on hover.

The query boxes accept **MongoDB shell syntax**, like Compass — not just strict
JSON. All of these work:

```js
{ EXT_SSO_USER: { $exists: true } }
{ ATTRIBUTE: { $in: ['TH_TEMPLATE_INV', 'TH_TEMPLATE_SCH'] }, PRODUCT_CODE: '070412' }
{ _id: ObjectId("507f1f77bcf86cd799439011") }
{ created: { $gte: ISODate("2024-01-01T00:00:00Z") } }
{ name: /^foo/i }
```

Also supported: `new Date(...)`, `ISODate()` (now), `Date(<epoch ms>)`,
`NumberLong/NumberInt/NumberDecimal(...)`, `Timestamp(t, i)`,
`BinData(subtype, "b64")`, `UUID(...)`, `NaN` / `Infinity`, trailing commas.
An unquoted word used as a *value* (`{ status: A }`) is an error, as in Compass.
It is not silently turned into the string `"A"`.

> **Quoting matters for type.** `'070412'` is the string "070412" (leading zero
> preserved); unquoted `070412` is the number `70412`. If a query returns
> nothing, check the field's stored type in the **Schema** tab. The box is not a
> JavaScript evaluator — use literals / `ISODate(...)`, not `Date.now()-1000`.

### Other sub-tabs
- **JSON** — raw documents as extended-JSON. Number types are exact: `int32`,
  `int64` (`$numberLong`), `double`, and `decimal` are distinguished, and large
  `int64` values keep full precision.
- **Schema** — click **analyze sample** to infer field types from a bounded
  document sample (never a full-collection scan). Shows per-field type mix and
  how often each field is present.
- **Indexes** — index keys, flags, and `$indexStats` usage counts.
- **Constraints** — validator rules, capped/timeseries/view options.
- **Explain** — runs `explain` on the current filter. Defaults to **plan only**
  (`queryPlanner`, instant — shows the index used / COLLSCAN warning). Tick
  **execution stats** to actually run it and get timings + docs-examined.

---

## Aggregation pipelines

Open a collection with **shift-click** (or **⇢ Aggregation pipeline**, which
carries the current filter over as the first `$match`) for a pipeline tab.
Stages are on the left and output on the right.

- **+ Stage** adds a stage. Picking an operator fills in a starter body, or
  choose **custom…** to type your own.
- The toggle switches a stage off without deleting it.
- **Preview** on any stage runs stages `1..N` and shows that intermediate
  output. **Ctrl+Shift+Enter** in a stage previews it; **Ctrl+Enter** runs the
  whole pipeline.
- Editing a stage marks any open previews below it as stale.
- Parse errors highlight the stage they came from.
- **Views** open with their definition as locked stages and run against the
  view's source collection, so the view pipeline isn't applied twice. You can
  add your own stages after the locked ones.
- **Export code** generates runnable **mongosh, Python, Node.js, Java** code.
  mongosh gets your stages as typed. The other languages get them parsed into
  canonical extended JSON (exact ObjectId / date / int64 types). Parsing goes
  through the server's parser, and no database is touched.

---

## Long-running queries & pipelines

Set a higher **timeout (s)** on a find, count, or pipeline (up to 30 min).
Defaults: 10 s for documents-tab queries, 60 s for pipelines.

- Anything over **60s** is treated as a **background ("heavy") job**: you're
  asked to confirm once, then it runs in an isolated *slow lane* (max 2 per
  connection) so heavy analytics can never starve fast metadata calls on the
  same cluster. The status shows `running (background)…` or `queued…`.
- **Cancel** stops it and makes a best-effort attempt to kill the operation
  server-side (so it stops consuming cluster resources, not just your screen).
  This needs the `inprog` + `killop` privileges. On a replica set the op may run
  on a different secondary than the one `$currentOp` checks, in which case it
  runs until its timeout.
- Results are capped at 500 docs (200 for samples and previews) **and 32 MB**.
  If the byte cap cuts a result short, the status line says so.

---

## mongosh (the write escape hatch)

Right-click a database (or use the **mongosh** link) to launch a `mongosh`
terminal connected to that DB. Decompass itself never writes — mongosh is where
you go if you need to. Lookup order: `$DECOMPASS_MONGOSH`, then `mongosh` on
`PATH`, then
`C:\softwares\mongosh-2.5.9-win32-x64\bin\mongosh.exe`.

---

## Building the executable

Decompass can be packaged into a single standalone `Decompass.exe` (Windows) so
colleagues can run it without installing Python or any dependencies.

```bash
pip install pyinstaller
pyinstaller Decompass.spec
```

Output: **`dist/Decompass.exe`** (~15 MB, self-contained). Double-click it — it
starts the local server, prints the URL, and opens your browser to
`http://127.0.0.1:5057`.

Notes:
- `templates/` and `static/` are bundled inside the exe (via `Decompass.spec`);
  `app.py`'s `resource_path()` locates them at runtime.
- **`connections.json` is written next to the `.exe`**, not inside the bundle —
  so saved connections persist across restarts. Keep the exe somewhere
  writable.
- The build is **per-OS**: a Windows exe runs on Windows only. Rebuild on
  macOS/Linux for those.
- **Heads-up:** PyInstaller one-file exes are sometimes flagged by corporate
  antivirus / SmartScreen. Code-signing or an AV allow-list may be needed for
  wide distribution.
- The exe is *not* a code vault — it bundles the source rather than hiding it
  (the browser still receives `app.js`/`app.css` in cleartext, and Python
  bytecode is decompilable). Its value is easy distribution + keeping `.py`
  source out of the shared artifact.
- `mongosh` is **not** bundled; the mongosh launcher still needs `mongosh` on
  the target machine.

## Tips

- **Theme** — 🌙/☀️ toggle (top right) switches dark/light; the choice is
  remembered.
- **Sidebar width** — drag the divider between the sidebar and the workspace.
- **Idle connections** sleep automatically and wake on use — leave many saved
  connections without paying for them.

---

## License

[MIT](LICENSE). Decompass is an independent project. It is not affiliated with,
endorsed by, or sponsored by MongoDB, Inc. "MongoDB", "MongoDB Compass" and
"mongosh" are trademarks of MongoDB, Inc., used here only descriptively.
