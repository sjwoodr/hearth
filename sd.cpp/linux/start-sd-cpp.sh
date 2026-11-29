#!/usr/bin/env bash
# Starts sd-server (serve.sh, next to this script) as the systemd user service "sd-cpp", so it keeps running after
# an SSH session ends (as long as lingering is on: loginctl enable-linger). Its output goes to out/sd-server.log;
# the previous run's is kept as out/sd-server.prev.log.
#   ./start-sd-cpp.sh      then ./logs-sd-cpp.sh to watch it, ./stop-sd-cpp.sh to stop it
# Each run rewrites the unit, so editing this file updates it. On demand only: not started at boot.
set -euo pipefail
name='sd-cpp'
port=1234
sd=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
out=$sd/out
log=$out/sd-server.log
mkdir -p "$out"

listening() { ss -ltnH "sport = :$port" | grep . >/dev/null; }
if listening; then
  echo "Something already listens on port $port (an sd-server started by hand?); not starting another. stop-sd-cpp.sh stops it."
  exit 1
fi

units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$units"
# OOMScoreAdjust: if memory runs out, the kernel ends this before anything else (on a machine that shares its GPU
# memory with Ollama, a loaded model is several GB of it).
cat >"$units/$name.service" <<EOF
[Unit]
Description=sd-server (stable-diffusion.cpp) from $sd/serve.sh; start/stop/logs/status-sd-cpp.sh in $sd

[Service]
Type=exec
ExecStart="$sd/serve.sh"
WorkingDirectory=$sd
StandardOutput=append:$log
StandardError=inherit
OOMScoreAdjust=500
EOF
systemctl --user daemon-reload

[ -f "$log" ] && mv -f "$log" "$out/sd-server.prev.log"
systemctl --user start "$name"

for i in $(seq 1 120); do
  if listening; then
    echo "sd-server is up on port $port ($((i / 2)) s). Watch it: ./logs-sd-cpp.sh   Stop it: ./stop-sd-cpp.sh"
    if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = no ]; then
      echo "Note: lingering is off, so it stops when your last session ends. To keep it: loginctl enable-linger"
    fi
    exit 0
  fi
  systemctl --user is-active --quiet "$name" || break
  sleep 0.5
done
echo "sd-server didn't come up. Last lines of $log:"
tail -n 20 "$log" 2>/dev/null || true
exit 1
