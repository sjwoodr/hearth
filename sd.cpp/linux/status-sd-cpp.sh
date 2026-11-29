#!/usr/bin/env bash
# Says whether sd-server is running: the "sd-cpp" service (start-sd-cpp.sh), the process on port 1234, how much of
# the GPU it holds, and a rough "busy or idle". Exit code 0 when it's running, 3 when it isn't.
#   ./status-sd-cpp.sh
set -uo pipefail
port=1234
sd=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
log=$sd/out/sd-server.log
state=$(systemctl --user is-active sd-cpp 2>/dev/null)
boot=$([ "$(systemctl --user is-enabled sd-cpp 2>/dev/null)" = enabled ] && echo 'yes' || echo 'no (start-sd-cpp.sh --at-boot)')
pid=$(ss -ltnpH "sport = :$port" | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2)
comm=$([ -n "$pid" ] && cat "/proc/$pid/comm" 2>/dev/null)

ago() {
  local s=$1
  if [ "$s" -lt 90 ]; then echo "$s s"; elif [ "$s" -lt 5400 ]; then echo "$(((s + 30) / 60)) min"
  else printf '%dh %02dm\n' $((s / 3600)) $((s % 3600 / 60)); fi
}

if [ "$comm" != sd-server ]; then
  if [ -n "$pid" ]; then echo "sd-cpp: NOT RUNNING (port $port belongs to $comm, pid $pid)"
  elif ss -ltnH "sport = :$port" | grep . >/dev/null; then echo "sd-cpp: NOT RUNNING (port $port belongs to another user's process)"
  else echo 'sd-cpp: NOT RUNNING'; fi
  echo "  service: ${state:-unknown}. Start it with ./start-sd-cpp.sh"
  echo "  at boot: $boot"
  [ "$state" = failed ] && echo "  it failed: ./logs-sd-cpp.sh --no-follow shows why"
  exit 3
fi

main=$(systemctl --user show -p MainPID --value sd-cpp 2>/dev/null)
how=$([ "$main" = "$pid" ] && echo 'the sd-cpp service' || echo 'by hand, not the service')
echo "sd-cpp: RUNNING (pid $pid, started $how, up $(ago "$(ps -o etimes= -p "$pid" | tr -d ' ')"), nice $(ps -o ni= -p "$pid" | tr -d ' '))"
echo "  listening: $(ss -ltnH "sport = :$port" | awk '{ print $4; exit }')"
echo "  at boot:   $boot"
awk '/^VmRSS:/ { printf "  memory:    %.1f GB of RAM in the process\n", $2 / 1048576 }' "/proc/$pid/status"

# The GPU, from the kernel's per-process DRM stats in /proc/<pid>/fdinfo (amdgpu, Intel, and other open drivers):
# the memory sd-server holds (VRAM, and GTT: system RAM the GPU uses, most of it on an integrated GPU) and, for
# "busy", its busiest engine over a second (sampling and decoding run there; reading a model from disk doesn't).
# A process can hold one GPU client through several file descriptors, so each client counts once.
drm_sample() {
  grep -H -E '^drm-(client-id|resident-(vram|gtt)|memory-(vram|gtt)|engine-[a-z0-9_-]+):' /proc/"$pid"/fdinfo/* 2>/dev/null |
    awk -v now="$(date +%s%N)" '{
      split($0, f, ":"); key = f[2]; val = f[3] + 0
      if (key == "drm-client-id") { skip = (val in seen); seen[val] = 1; clients++; next }
      if (skip) next
      if (key ~ /^drm-engine-/) eng[key] += val; else mem[key] += val
    } END {
      vram = ("drm-resident-vram" in mem) ? mem["drm-resident-vram"] : mem["drm-memory-vram"]
      gtt = ("drm-resident-gtt" in mem) ? mem["drm-resident-gtt"] : mem["drm-memory-gtt"]
      printf "%d %.0f %.0f %.0f", clients, vram, gtt, now
      for (k in eng) printf " %s=%.0f", k, eng[k]
      print ""
    }'
}
util=0
first=$(drm_sample)
if [ "${first%% *}" -gt 0 ] 2>/dev/null; then
  sleep 1
  second=$(drm_sample)
  util=$(awk -v a="$first" -v b="$second" 'BEGIN {
    n = split(a, x, " "); split(b, y, " "); dt = y[4] - x[4]; best = 0
    for (i = 5; i <= n; i++) { split(x[i], p, "="); before[p[1]] = p[2] }
    for (i = 5; i in y; i++) { split(y[i], p, "="); if (p[1] in before && dt > 0) { u = (p[2] - before[p[1]]) / dt * 100; if (u > best) best = u } }
    printf "%d", (best > 100 ? 100 : best)
  }')
  read -r _ vram gtt _ <<<"$second"
  awk -v v="$vram" -v g="$gtt" -v u="$util" 'BEGIN { printf "  gpu:       %.1f GB VRAM + %.1f GB GTT, %d%% busy\n", v / 1048576, g / 1048576, u }'
elif command -v nvidia-smi >/dev/null; then
  used=$(nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null | awk -F', ' -v p="$pid" '$1 == p { print $2 }')
  util=$(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -n 1)
  util=${util:-0}
  awk -v m="${used:-0}" -v u="$util" 'BEGIN { printf "  gpu:       %.1f GB held by sd-server, %d%% busy (the whole GPU)\n", m / 1024, u }'
else
  echo '  gpu:       none open (no model loaded, or a CPU build)'
fi

# The log's progress bars rewrite it while a model loads or a picture samples, so a fresh write means work.
if [ -f "$log" ]; then
  quiet=$(($(date +%s) - $(stat -c %Y "$log")))
  if [ "$util" -ge 10 ]; then activity='busy: drawing'
  elif [ "$quiet" -lt 10 ]; then activity='busy: loading or getting ready'
  else activity="idle (log quiet for $(ago "$quiet"))"; fi
  echo "  activity:  $activity"
  last=$(tail -n 40 "$log" | grep -E '^\[[IWE]\]' | tail -n 1 | sed 's/ --- [^ ]*$//')
  [ -n "$last" ] && echo "  last log:  $last"
else
  echo "  activity:  $([ "$util" -ge 10 ] && echo 'busy: drawing' || echo idle) (no log at $log: started by hand?)"
fi
exit 0
