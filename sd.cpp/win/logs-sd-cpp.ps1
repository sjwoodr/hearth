# Shows sd-server's log (the "sd-cpp" task from start-sd-cpp.ps1) and follows it; Ctrl-C stops watching, not
# the server.
#   .\logs-sd-cpp.ps1               last 50 lines, then follow
#   .\logs-sd-cpp.ps1 -Tail 200     more history
#   .\logs-sd-cpp.ps1 -NoFollow     print and exit
#   .\logs-sd-cpp.ps1 -Previous     the run before this one (sd-server.prev.log)
# From another machine: ssh <user>@<host> 'C:\sd\logs-sd-cpp.ps1'
param([int]$Tail = 50, [switch]$NoFollow, [switch]$Previous)
$out = Join-Path $PSScriptRoot 'out'
$log = if ($Previous) { Join-Path $out 'sd-server.prev.log' } else { Join-Path $out 'sd-server.log' }
if (-not (Test-Path $log)) { "no log at $log yet (start-sd-cpp.ps1 starts the server)"; exit 1 }
$task = Get-ScheduledTask -TaskName 'sd-cpp' -ErrorAction SilentlyContinue
"== $log (task: $(if ($task) { $task.State } else { 'not registered' }))"
if ($NoFollow -or $Previous) { Get-Content $log -Tail $Tail } else { Get-Content $log -Tail $Tail -Wait }
