#!/usr/bin/env bash
# sd-server (stable-diffusion.cpp), the image server hearth draws pictures through. It serves the models in models/
# next to this file (diffusion_models, text_encoders, vae): each request may name a recipe and its files, and the
# server switches to them. It starts on Kroma (Krea 2 turbo) when Kroma's files are here, else on FLUX.2 klein,
# else on no model (hearth names its model on every picture anyway), and a request that names none gets that.
# Clients send the key in api-key.txt (Authorization: Bearer). An idle model is unloaded after 30 minutes,
# freeing the GPU; the next picture reloads it (about a minute).
# start-sd-cpp.sh runs this as a systemd user service that outlives an SSH session; run it by hand to watch it.
#
# This machine's own settings go in sd-cpp.env next to this file (the setup never touches it), e.g.
#   SD_IDLE_UNLOAD=300     seconds an unused model stays loaded (default 1800); shorter where the GPU's memory
#                          is shared with other models, as on an integrated GPU beside Ollama
set -euo pipefail
sd=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
m=$sd/models
SD_IDLE_UNLOAD=1800
# shellcheck source=/dev/null
[ -f "$sd/sd-cpp.env" ] && . "$sd/sd-cpp.env"

have() { for f in "$@"; do [ -f "$m/$f" ] || return 1; done; }
start=()
if have diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf vae/wan_2.1_vae.safetensors; then
  start=(--diffusion-model "$m/diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf"
         --llm "$m/text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf" --vae "$m/vae/wan_2.1_vae.safetensors")
elif have diffusion_models/flux-2-klein-4b-Q8_0.gguf text_encoders/Qwen3-4B-Q8_0.gguf vae/flux2-vae.safetensors; then
  start=(--diffusion-model "$m/diffusion_models/flux-2-klein-4b-Q8_0.gguf"
         --llm "$m/text_encoders/Qwen3-4B-Q8_0.gguf" --vae "$m/vae/flux2-vae.safetensors")
fi

exec "$sd/bin/sd-server" -l 0.0.0.0 --listen-port 1234 --model-dir "$m" ${start[@]+"${start[@]}"} \
  --flash-attn off,diffusion=on --vae-tiling \
  --api-key-file "$sd/api-key.txt" --weight-residency-ttl "$SD_IDLE_UNLOAD"
