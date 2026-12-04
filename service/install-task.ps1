<#
  Install Decompass as an always-on background task for the current user.

  Why a Scheduled Task and not a Windows Service:
    * no admin rights needed (a service install requires elevation);
    * it runs in YOUR desktop session as YOU, so the "mongosh" button can open
      a console window and connections.json stays yours — a service runs in
      session 0 under another account and can do neither.

  What it registers ("Decompass" in Task Scheduler):
    * starts at logon, hidden (pythonw, no console window), serves with waitress;
    * restarts automatically within 1 minute if the process crashes or is killed;
    * a 5-minute keep-alive trigger re-launches it if it ever exited cleanly;
    * one instance only (a second launch exits immediately if the port is taken).

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File service\install-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File service\install-task.ps1 -Python C:\path\to\pythonw.exe
#>
param(
    [string]$Python = "",
    [int]$Port = 5057
)
$ErrorActionPreference = "Stop"
$TaskName = "Decompass"
$AppDir = Split-Path -Parent $PSScriptRoot
$User = "$env:USERDOMAIN\$env:USERNAME"

# Interpreter lookup: -Python, then $env:DECOMPASS_PYTHON, then the repo's
# own .venv, then pythonw.exe on PATH.
if (-not $Python) { $Python = $env:DECOMPASS_PYTHON }
if (-not $Python) {
    $venv = Join-Path $AppDir ".venv\Scripts\pythonw.exe"
    if (Test-Path $venv) { $Python = $venv }
}
if (-not $Python) {
    $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($cmd) { $Python = $cmd.Source }
}
if (-not $Python -or -not (Test-Path $Python)) { throw "pythonw.exe not found (pass -Python C:\path\to\pythonw.exe or set DECOMPASS_PYTHON)" }
Write-Host "Using interpreter $Python"
if (-not (Test-Path (Join-Path $AppDir "app.py"))) { throw "app.py not found in $AppDir" }
& ($Python -replace 'pythonw\.exe$', 'python.exe') -c "import flask, pymongo, waitress" 2>$null
if ($LASTEXITCODE -ne 0) { throw "missing packages in that interpreter - run: pip install -r `"$AppDir\requirements.txt`"" }

$action = New-ScheduledTaskAction -Execute $Python `
    -Argument "`"$AppDir\app.py`" --serve" -WorkingDirectory $AppDir

$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $User
# Keep-alive: fires every 5 min; with MultipleInstances=IgnoreNew it is a no-op
# while Decompass is running, and relaunches it if it ever stopped.
$keepAlive = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 5)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($atLogon, $keepAlive) `
    -Settings $settings -Principal $principal -Force `
    -Description "Decompass read-only MongoDB explorer on http://127.0.0.1:$Port (app: $AppDir)" | Out-Null
Write-Host "Registered scheduled task '$TaskName' for $User"

Start-ScheduledTask -TaskName $TaskName
$url = "http://127.0.0.1:$Port"
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $r = Invoke-RestMethod "$url/healthz" -TimeoutSec 2
        if ($r.app -eq "decompass") { Write-Host "Decompass is up at $url (pid $($r.pid))"; exit 0 }
    } catch { }
}
Write-Warning "Task started but $url/healthz did not answer within 15s - check $AppDir\logs\decompass.log"
exit 1
