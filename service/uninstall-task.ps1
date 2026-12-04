<#
  Stop Decompass and remove its scheduled task.
    powershell -NoProfile -ExecutionPolicy Bypass -File service\uninstall-task.ps1
#>
param([int]$Port = 5057)
$TaskName = "Decompass"

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'"
} else {
    Write-Host "No scheduled task named '$TaskName'"
}

# Stop-ScheduledTask does not always kill a pythonw child; stop whatever is
# still listening on the port, but only if it is a Decompass python process.
$conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($conn.OwningProcess)"
    if ($proc -and $proc.CommandLine -match 'app\.py' -and $proc.Name -match '^pythonw?\.exe$') {
        Stop-Process -Id $proc.ProcessId -Force
        Write-Host "Stopped Decompass process $($proc.ProcessId)"
    } else {
        Write-Warning "Port $Port is held by something else ($($proc.Name) pid $($conn.OwningProcess)) - left alone"
    }
}
