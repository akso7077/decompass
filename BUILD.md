# Decompass - build & run instructions

Read-only MongoDB explorer (Flask + pymongo). Needs Python 3.10+.
Full feature docs are in README.md.

## 1. Run from source (any OS)

    python -m venv .venv
    # Windows:      .venv\Scripts\activate
    # macOS/Linux:  source .venv/bin/activate
    pip install -r requirements.txt
    python app.py

Open http://127.0.0.1:5057  (set DECOMPASS_PORT to change the port).
It binds to localhost only.

## 2. Add a connection

Either use the "add connection" button in the UI, or copy
`connections.example.json` to `connections.json` (next to app.py) and put
your real URI in it. connections.json stores URIs in plain text - keep it
private and never send it onward.

## 3. Build a standalone Windows .exe (optional)

    pip install pyinstaller
    pyinstaller Decompass.spec

Output: dist\Decompass.exe (single file, ~30 MB). Double-click to run;
connections.json is created next to the .exe. The build is per-OS: build on
Windows for a Windows exe. Antivirus may flag one-file PyInstaller exes; if so,
run from source instead.

## 4. Optional: always-on background task (Windows)

Then, from the project root:

    powershell -NoProfile -ExecutionPolicy Bypass -File service\install-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File service\status.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File service\uninstall-task.ps1

## 5. Optional: mongosh launcher

The UI can launch mongosh for writes. It looks for mongosh on PATH; the
fallback path is hardcoded at MONGOSH_FALLBACK in mongo_service.py - edit it
if your mongosh lives elsewhere.
