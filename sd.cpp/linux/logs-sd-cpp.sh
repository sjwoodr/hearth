#!/usr/bin/env bash
# Shows sd-server's log (the "sd-cpp" service from start-sd-cpp.sh) and follows it; Ctrl-C stops watching, not
# the server.
#   ./logs-sd-cpp.sh                 last 50 lines, then follow
#   ./logs-sd-cpp.sh --tail 200      more history
#   ./logs-sd-cpp.sh --no-follow     print and exit
#   ./logs-sd-cpp.sh --previous      the run before this one (sd-server.prev.log)
set -euo pipefail
sd=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
lines=50 follow=1 log=$sd/out/sd-server.log
while [ $# -gt 0 ]; do
  case $1 in
    --tail) lines=$2; shift 2 ;;
    --no-follow) follow=0; shift ;;
    --previous) log=$sd/out/sd-server.prev.log; follow=0; shift ;;
    *) echo "unknown option $1 (--tail N, --no-follow, --previous)" >&2; exit 1 ;;
  esac
done
[ -f "$log" ] || { echo "no log at $log yet (start-sd-cpp.sh starts the server)"; exit 1; }
echo "== $log (service: $(systemctl --user is-active sd-cpp 2>/dev/null || true))"
if [ $follow -eq 1 ]; then exec tail -n "$lines" -F "$log"; else tail -n "$lines" "$log"; fi
