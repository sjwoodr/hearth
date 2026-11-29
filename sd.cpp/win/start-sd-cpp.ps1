# Starts sd-server (serve.cmd, next to this script) as the scheduled task "sd-cpp", run as SYSTEM, so it keeps
# running after an SSH session ends (Windows kills what a session started) and needs no password. Its output goes
# to out\sd-server.log; the previous run's is kept as out\sd-server.prev.log.
#   .\start-sd-cpp.ps1                  the CUDA build if it's installed, else Vulkan (else ROCm, else CPU)
#   .\start-sd-cpp.ps1 -Backend vulkan  a given build (bin-<backend> next to this script; setup-sd-cpp.ps1 installs them)
# then .\logs-sd-cpp.ps1 to watch it, .\stop-sd-cpp.ps1 to stop it. To switch builds: stop, then start with -Backend.
# Each run (re)registers the task, so editing this file updates it. On demand only: no startup trigger.
# Needs an admin shell (an SSH session as an administrator is one; locally, "Run as administrator").
param([ValidateSet('cuda12', 'vulkan', 'rocm', 'cpu')][string]$Backend)
$ErrorActionPreference = 'Stop'
$name = 'sd-cpp'
$port = 1234
$root = $PSScriptRoot
$serve = Join-Path $root 'serve.cmd'
$out = Join-Path $root 'out'
$log = Join-Path $out 'sd-server.log'

# The builds installed, in the order the default prefers them (serve.cmd picks the same way when run by hand).
$installed = @('cuda12', 'vulkan', 'rocm', 'cpu' | Where-Object { Test-Path (Join-Path $root "bin-$_\sd-server.exe") })
if (-not $installed) { "No sd.cpp build in $root\bin-*: run setup-sd-cpp.ps1 first."; exit 1 }
if (-not $Backend) { $Backend = $installed[0] }
elseif ($installed -notcontains $Backend) {
  "No $Backend build ($root\bin-$Backend\sd-server.exe). Installed: $($installed -join ', '). setup-sd-cpp.ps1 -Backend $(@($installed + $Backend) -join ',') adds it."
  exit 1
}
New-Item -ItemType Directory -Force $out | Out-Null

if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
  "Something already listens on port $port (an sd-server already running?); not starting another. stop-sd-cpp.ps1 stops it."
  exit 1
}

# cmd runs serve.cmd with its output in the log (cmd /c drops the outer quotes, so paths with spaces work). The
# working directory matters: sd-server writes previews under <working dir>\output, and a task's default is
# C:\Windows\System32.
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$serve`" $Backend > `"$log`" 2>&1`"" -WorkingDirectory $root
# No time limit (the default stops a task after 3 days), keep running on battery (on a laptop), and priority 4
# (Normal): a task's default, 7, is BelowNormal with low disk priority too, and reading the models then took ~30x
# longer (klein's 4 GB in 98 s instead of 5 s).
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -Priority 4
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $name -Action $action -Settings $settings -Principal $principal -Force `
  -Description "sd-server (stable-diffusion.cpp, the $Backend build) from $serve; start/stop/logs/status-sd-cpp.ps1 in $root" | Out-Null

if (Test-Path $log) { Move-Item -Force $log (Join-Path $out 'sd-server.prev.log') }
Start-ScheduledTask -TaskName $name

$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt 60) {
  if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
    "sd-server ($Backend build) is up on port $port ({0:N0} s). Watch it: .\logs-sd-cpp.ps1   Stop it: .\stop-sd-cpp.ps1" -f $sw.Elapsed.TotalSeconds
    exit 0
  }
  if ((Get-ScheduledTask -TaskName $name).State -ne 'Running') { break }
  Start-Sleep -Milliseconds 500
}
"sd-server didn't come up. Last lines of ${log}:"
Get-Content $log -Tail 20 -ErrorAction SilentlyContinue
exit 1
