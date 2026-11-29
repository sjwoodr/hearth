@echo off
rem sd-server (stable-diffusion.cpp), the image server hearth draws pictures through. It serves the models in
rem models\ next to this file (diffusion_models, text_encoders, vae): each request may name a recipe and its
rem files, and the server switches to them. It starts on Kroma (Krea 2 turbo), so a request that names no model
rem gets Kroma. Clients send the key in api-key.txt (Authorization: Bearer). An idle model is unloaded after
rem 30 minutes, freeing the GPU; the next picture reloads it (about a minute).
rem start-sd-cpp.ps1 runs this as a scheduled task that outlives an SSH session; run it by hand to watch it.
setlocal
set "SD=%~dp0"
set "SD=%SD:~0,-1%"
"%SD%\bin\sd-server.exe" -l 0.0.0.0 --listen-port 1234 --model-dir "%SD%\models" ^
  --diffusion-model "%SD%\models\diffusion_models\kroma-v0.3.1-turbo-opd-Q6_K.gguf" ^
  --llm "%SD%\models\text_encoders\Qwen3VL-4B-Instruct-Q8_0.gguf" ^
  --vae "%SD%\models\vae\wan_2.1_vae.safetensors" ^
  --flash-attn off,diffusion=on --vae-tiling ^
  --api-key-file "%SD%\api-key.txt" --weight-residency-ttl 1800
