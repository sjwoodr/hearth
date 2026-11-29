# Stops sd-server: the scheduled task "sd-cpp" (start-sd-cpp.ps1), and whatever sd-server.exe listens on port
# 1234 (ending the task ends its cmd.exe, not always the server under it; this also stops one started by hand
# with serve.cmd). Test servers on other ports are left alone.
$name = 'sd-cpp'
$port = 1234
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -TaskName $name; "ended the $name task" }

$stopped = $false
foreach ($c in @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'sd-server') { Stop-Process -Id $p.Id -Force; "stopped sd-server (pid $($p.Id))"; $stopped = $true }
  elseif ($p) { "port $port belongs to $($p.ProcessName) (pid $($p.Id)), not sd-server: left alone" }
}
foreach ($i in 1..20) {
  if (-not (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 250
}
if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { "port $port is still in use"; exit 1 }
if (-not $stopped -and -not ($task -and $task.State -eq 'Running')) { 'sd-server was not running' }
