#!/usr/bin/env bash
# Stops sd-server: the systemd user service "sd-cpp" (start-sd-cpp.sh), and an sd-server of yours listening on port
# 1234 (one started by hand with serve.sh). Test servers on other ports are left alone.
set -uo pipefail
name='sd-cpp'
port=1234
listener() { ss -ltnpH "sport = :$port" | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2; }
listening() { ss -ltnH "sport = :$port" | grep . >/dev/null; }

stopped=0
if systemctl --user is-active --quiet "$name"; then
  systemctl --user stop "$name" && echo "stopped the $name service" && stopped=1
fi
pid=$(listener)
if [ -n "$pid" ]; then
  if [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = sd-server ]; then
    kill "$pid" && echo "stopped sd-server (pid $pid)" && stopped=1
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
  else
    echo "port $port belongs to $(cat "/proc/$pid/comm" 2>/dev/null) (pid $pid), not sd-server: left alone"
  fi
elif listening; then
  echo "port $port belongs to another user's process: left alone"
fi
for _ in $(seq 1 20); do listening || break; sleep 0.25; done
if listening; then echo "port $port is still in use"; exit 1; fi
[ $stopped -eq 1 ] || echo 'sd-server was not running'
exit 0
