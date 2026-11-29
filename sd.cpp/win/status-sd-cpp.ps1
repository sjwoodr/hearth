# Says whether sd-server is running: the "sd-cpp" task (start-sd-cpp.ps1), the process on port 1234, how much
# of the GPU it holds, and a rough "busy or idle". Exit code 0 when it's running, 3 when it isn't.
#   .\status-sd-cpp.ps1
# From another machine: ssh <user>@<host> 'C:\sd\status-sd-cpp.ps1; exit $LASTEXITCODE' (without the exit, ssh
# reports 1 for any non-zero).
$port = 1234
$log = Join-Path $PSScriptRoot 'out\sd-server.log'
$task = Get-ScheduledTask -TaskName 'sd-cpp' -ErrorAction SilentlyContinue
$listen = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)[0]
$proc = if ($listen) { Get-Process -Id $listen.OwningProcess -ErrorAction SilentlyContinue }

function Ago([TimeSpan]$t) {
  if ($t.TotalSeconds -lt 90) { return '{0:N0} s' -f $t.TotalSeconds }
  if ($t.TotalMinutes -lt 90) { return '{0:N0} min' -f $t.TotalMinutes }
  return '{0}h {1:D2}m' -f [int][Math]::Floor($t.TotalHours), $t.Minutes
}

$taskState = if ($task) { $task.State } else { 'not registered' }
if (-not $proc -or $proc.ProcessName -ne 'sd-server') {
  if ($proc) { "sd-cpp: NOT RUNNING (port $port belongs to $($proc.ProcessName), pid $($proc.Id))" }
  else { 'sd-cpp: NOT RUNNING' }
  "  task: $taskState. Start it with .\start-sd-cpp.ps1"
  exit 3
}

# The priority from WMI: Get-Process can't read it for a process the SYSTEM task started. 8 is Normal (the task's
# priority 4); 6, BelowNormal, would mean the task kept its default 7 and reads models slowly.
$cim = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)" -ErrorAction SilentlyContinue
$prio = switch ($cim.Priority) { 4 { 'Idle' } 6 { 'BelowNormal' } 8 { 'Normal' } 10 { 'AboveNormal' } 13 { 'High' } 24 { 'Realtime' } default { 'unknown' } }
$how = if ($task -and $task.State -eq 'Running') { 'the sd-cpp task' } else { 'by hand, not the task' }
"sd-cpp: RUNNING (pid $($proc.Id), started $how, up $(Ago ((Get-Date) - $proc.StartTime)), priority $prio)"
"  listening: $($listen.LocalAddress):$port"
# Which build: the folder it runs from (bin-cuda12, bin-vulkan, ...; start-sd-cpp.ps1 -Backend picks one).
$exe = $cim.ExecutablePath
$build = 'unknown (no path for the process)'
if ($exe) {
  $dir = Split-Path -Parent $exe
  $build = if ((Split-Path -Leaf $dir) -match '^bin-(.+)$') { "$($Matches[1]) ($dir)" } else { "unknown ($exe)" }
}
"  build:     $build"
'  memory:    {0:N1} GB of RAM in the process' -f ($proc.WorkingSet64 / 1GB)

# The GPU, from Windows' own counters (any vendor; what Task Manager shows): the memory sd-server holds (a model
# loaded; the idle unload after 30 minutes frees it; "shared" is system RAM the GPU uses, most of it on an
# integrated GPU) and, for "busy", its busiest GPU engine over two samples (sampling and decoding run there;
# reading a model from disk mostly doesn't).
$util = 0
try {
  $id = $proc.Id
  $mem = @((Get-Counter "\GPU Process Memory(pid_${id}_*)\Dedicated Usage", "\GPU Process Memory(pid_${id}_*)\Shared Usage" -ErrorAction Stop).CounterSamples)
  $dedicated = [double]($mem | Where-Object { $_.Path -like '*\dedicated usage' } | Measure-Object CookedValue -Sum).Sum
  $shared = [double]($mem | Where-Object { $_.Path -like '*\shared usage' } | Measure-Object CookedValue -Sum).Sum
  $engines = @((Get-Counter "\GPU Engine(pid_${id}_*)\Utilization Percentage" -SampleInterval 1 -MaxSamples 2 -ErrorAction Stop).CounterSamples)
  if ($engines) { $util = [int]($engines | Measure-Object CookedValue -Maximum).Maximum }
  '  gpu:       {0:N1} GB dedicated + {1:N1} GB shared, {2}% busy' -f ($dedicated / 1GB), ($shared / 1GB), $util
} catch {
  "  gpu:       unknown (Windows' GPU counters: $($_.Exception.Message))"
}

# The log's progress bars rewrite it while a model loads or a picture samples, so a fresh write means work.
if (Test-Path $log) {
  $quiet = (Get-Date) - (Get-Item $log).LastWriteTime
  $activity = if ($util -ge 10) { 'busy: drawing' } elseif ($quiet.TotalSeconds -lt 10) { 'busy: loading or getting ready' } else { "idle (log quiet for $(Ago $quiet))" }
  "  activity:  $activity"
  $last = Get-Content $log -Tail 40 | Where-Object { $_ -match '^\[[IWE]\]' } | Select-Object -Last 1
  if ($last) { "  last log:  $($last -replace ' --- \S+$', '')" }
} else {
  "  activity:  $(if ($util -ge 10) { 'busy: drawing' } else { 'idle' }) (no log at ${log}: started by hand?)"
}
exit 0
