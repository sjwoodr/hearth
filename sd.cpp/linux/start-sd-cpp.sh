#!/usr/bin/env bash
# Starts sd-server (serve.sh, next to this script) as the systemd user service "sd-cpp", so it keeps running after
# an SSH session ends (as long as lingering is on: loginctl enable-linger). Its output goes to out/sd-server.log;
# the previous run's is kept as out/sd-server.prev.log. It restarts by itself if it crashes.
#   ./start-sd-cpp.sh                start it now (on demand: not at boot, unless --at-boot said so before)
#   ./start-sd-cpp.sh --at-boot      and at every boot from now on: for an image server that should always be up,
#                                    such as hearth's backup
#   ./start-sd-cpp.sh --not-at-boot  and no longer at boot
# Each run rewrites the unit, so editing this file updates it (a running server picks it up when restarted).
set -euo pipefail
name='sd-cpp'
port=1234
boot=''
for arg in "$@"; do
  case $arg in
    --at-boot) boot=on ;;
    --not-at-boot) boot=off ;;
    *) echo "unknown option $arg (--at-boot, --not-at-boot)" >&2; exit 1 ;;
  esac
done
sd=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
out=$sd/out
log=$out/sd-server.log
mkdir -p "$out"

units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$units"
# OOMScoreAdjust: if memory runs out, the kernel ends this before anything else (on a machine that shares its GPU
# memory with Ollama, a loaded model is several GB of it). WantedBy: what --at-boot enables.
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
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
case $boot in
  on) systemctl --user enable --quiet "$name" && echo "It starts at boot from now on." ;;
  off) systemctl --user disable --quiet "$name" && echo "It no longer starts at boot." ;;
esac

listening() { ss -ltnH "sport = :$port" | grep . >/dev/null; }
if listening; then
  if systemctl --user is-active --quiet "$name"; then echo "sd-server is already running (the $name service)."; exit 0; fi
  echo "Something already listens on port $port (an sd-server started by hand?); not starting another. stop-sd-cpp.sh stops it."
  exit 1
fi

[ -f "$log" ] && mv -f "$log" "$out/sd-server.prev.log"
systemctl --user start "$name"

for i in $(seq 1 120); do
  if listening; then
    echo "sd-server is up on port $port ($((i / 2)) s). Watch it: ./logs-sd-cpp.sh   Stop it: ./stop-sd-cpp.sh"
    if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = no ]; then
      echo "Note: lingering is off, so it stops when your last session ends (and doesn't start at boot). To fix: loginctl enable-linger"
    fi
    exit 0
  fi
  systemctl --user is-active --quiet "$name" || break
  sleep 0.5
done
echo "sd-server didn't come up. Last lines of $log:"
tail -n 20 "$log" 2>/dev/null || true
exit 1
