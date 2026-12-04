<#
  Show whether the Decompass task is registered and the server is answering.
    powershell -NoProfile -ExecutionPolicy Bypass -File service\status.ps1
#>
param([int]$Port = 5057)
$t = Get-ScheduledTask -TaskName "Decompass" -ErrorAction SilentlyContinue
if (-not $t) { Write-Host "task:   not installed (run service\install-task.ps1)" }
else {
    $i = Get-ScheduledTaskInfo -TaskName "Decompass"
    Write-Host ("task:   {0}   last run {1}   last result 0x{2:X}" -f $t.State, $i.LastRunTime, $i.LastTaskResult)
}
try {
    $r = Invoke-RestMethod "http://127.0.0.1:$Port/healthz" -TimeoutSec 2
    Write-Host "server: up at http://127.0.0.1:$Port (pid $($r.pid))"
} catch {
    Write-Host "server: NOT answering on http://127.0.0.1:$Port"
}
$log = Join-Path (Split-Path -Parent $PSScriptRoot) "logs\decompass.log"
if (Test-Path $log) { Write-Host "`nlast log lines ($log):"; Get-Content $log -Tail 5 }
