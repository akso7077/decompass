First public release of **Decompass**, a fast, read-only MongoDB GUI that doesn't get stuck when you juggle many clusters. 🌐 https://decompass-f4d.pages.dev

### Download
- **Windows:** `Decompass.exe` below (single file, no Python needed). Double-click it and your browser opens to `http://127.0.0.1:5057`. Verify it with `Decompass.exe.sha256`.
- **macOS / Linux:** run from source (Python 3.10+):
  ```
  git clone https://github.com/akso7077/decompass
  cd decompass && pip install -r requirements.txt && python app.py
  ```

### Highlights
- **Never stuck on one cluster:** each connection is isolated; a dead cluster fails in ~5 s without freezing the others; slow requests become cancellable background jobs.
- **Read-only by design:** no insert/update/delete code paths; `$out` / `$merge` rejected. Writes go through the built-in **mongosh** launcher.
- Shell-syntax queries, aggregation pipeline builder with per-stage preview and code export, schema analysis, indexes and `$indexStats`, and explain plans.
- Measured stress test (dead cluster + 15 s query running): browsing six other clusters took a median of 9.5 ms. Reproduce it with [`benchmarks/`](https://github.com/akso7077/decompass/tree/main/benchmarks).

### Notes
- The exe is unsigned, so Windows SmartScreen or some antivirus tools may warn on first run. Choose "More info → Run anyway", or run from source.
- `connections.json` is created next to the exe and stores URIs in plain text. Keep it private.

Decompass is an independent project, not affiliated with or endorsed by MongoDB, Inc.
