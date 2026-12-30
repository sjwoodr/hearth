# stable-diffusion.cpp for hearth

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s `sd-server`
(README, "Drawing pictures"). [`win/`](win/README.md) and [`linux/`](linux/README.md) set it up and run it.

## Setting it up for hearth

The owner's setup, step by step, so it can be rebuilt: the **main** image server is a Windows laptop with an 8 GB
RTX 4060, switched on when wanted; the **backup** is the Linux mini PC that runs hearth, on its integrated Radeon
780M, always on and slower (a 1024x768 picture: klein 49 s, Kroma 189 s, against ~30 s for Kroma on the laptop). hearth draws on the main server when it
answers and on the backup otherwise. Both serve the same models, the same sd.cpp release and the same key, so either
can draw any picture hearth asks for, and a seed draws the same composition on both (with some details different;
see Versions tested). Addresses here are
placeholders.

**1. The main server (Windows, NVIDIA).** In an admin PowerShell, in a copy of [`win/`](win/README.md):

```powershell
powershell -ExecutionPolicy Bypass -File .\setup-sd-cpp.ps1 -Backend cuda12 -Release master-1352-400a530 -Models kroma,klein,flux3
powercfg /change standby-timeout-ac 0      # don't sleep while plugged in (the lid stays open)
powercfg /change hibernate-timeout-ac 0
C:\sd\start-sd-cpp.ps1                     # when you want pictures; .\stop-sd-cpp.ps1, .\status-sd-cpp.ps1
```

Vulkan works on this card too, but draws Kroma about half as fast; see [`win/`](win/README.md). The setup makes `C:\sd\api-key.txt` and the firewall rule (TCP 1234, Private networks). Give the laptop a fixed
address: a DHCP reservation for its **wired** MAC, and keep the cable in (on Wi-Fi it gets another address, and
hearth sees it as off).

**2. The backup (Linux, any GPU with Vulkan).** On the machine, from a hearth checkout:

```bash
sudo apt install git cmake build-essential libvulkan-dev glslc spirv-headers   # to build sd.cpp (see linux/)
sd.cpp/linux/setup-sd-cpp.sh --release master-1352-400a530 --models kroma,klein   # Enter: ~/src/other/sd.cpp
cp <the main server's api-key.txt> ~/src/other/sd.cpp/api-key.txt && chmod 600 ~/src/other/sd.cpp/api-key.txt
echo 'SD_IDLE_UNLOAD=300' > ~/src/other/sd.cpp/sd-cpp.env    # unload after 5 idle minutes, not 30
loginctl enable-linger "$USER"                                # user services outlive logins and start at boot
~/src/other/sd.cpp/start-sd-cpp.sh --at-boot
```

The shared key means one Secret serves both. The shorter idle unload matters on an integrated GPU: its memory is
the machine's RAM, shared with Ollama's models. Measured on the mini PC (60 GB, Gemma loaded, 2026-11-29): klein
added ~7.7 GB of GPU memory and Kroma ~14.5 GB; with Kroma loaded, 11.3 GB was left available. sd-server keeps the
previous model after a switch until the idle unload, and has no setting to hold only one, so Fast then Hi-Res within
the 5 minutes would hold both, leaving ~3-4 GB: give the machine generous swap (the owner chose 24 GB for the mini
PC, up from 8), so idle programs can move out of the way. If the machine runs a firewall, let the cluster reach TCP 1234.

**3. hearth.** The key in a Secret, then the chart's values:

```bash
kubectl -n hearth create secret generic hearth-drawing --from-file=api-key=api-key.txt   # or a SealedSecret
```

```yaml
drawing:
  url: http://<laptop's address>:1234        # an IP address: sd-server refuses a request addressed to a name
  fallback:
    url: http://<the backup's address>:1234    # the cluster's own node, by its IP
  apiKeySecret: {name: hearth-drawing}         # the backup uses it too unless drawing.fallback.apiKeySecret names another
  catalog:
    - id: klein
      label: FLUX.2 klein 4B
      recipe: flux2-klein-4b
      models: {diffusion_model: diffusion_models/flux-2-klein-4b-Q8_0.gguf, llm: text_encoders/Qwen3-4B-Q8_0.gguf, vae: vae/flux2-vae.safetensors}
    - id: kroma
      label: Kroma (Krea 2 turbo)
      recipe: krea2-turbo
      models: {diffusion_model: diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf, llm: text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf, vae: vae/wan_2.1_vae.safetensors}
      review: true                              # Krea 2's licence asks for review of what's drawn: admins only
    - id: flux3                                 # draws and changes pictures; no tier starts on it
      label: FLUX.3 Image Klein
      recipe: flux3-klein
      models: {diffusion_model: diffusion_models/flux-3-image-klein-Q8_0.gguf, llm: text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf, vae: vae/flux2-vae.safetensors}
  fast: {model: klein, users: everyone}
  hires: {model: kroma, users: admins}
  edit: {model: klein, users: everyone}         # Changes, the card's Change it (the default: Fast's model and users)
```

An admin can then pick FLUX.3 for Fast, Hi-Res or Changes in Settings (For everyone, Drawing), and choose who may
use it. The backup can draw it only if it has its files too (`--models flux3`); otherwise, with the main server off,
a picture on FLUX.3 says drawing is off.

With NetworkPolicies, let the api pod reach both on TCP 1234 (an `ipBlock` for each address; the backup on the
node itself works the same way, as the model gateway on the host network does).

Two sd-server rules to know (found on `master-1154`, not rechecked since; the Notes in [`win/`](win/README.md) and [`linux/`](linux/README.md)): it
answers only requests addressed to an IP address or `localhost`, so give hearth addresses, not names; and a picture
request naming a file it doesn't have leaves it answering nothing until it's restarted. hearth checks the files are
there before asking, so keep each catalog file in its right slot (`diffusion_model`, `llm`, `vae`).

**4. Check it.** `status-sd-cpp.ps1` / `status-sd-cpp.sh` on each machine (running, at boot, memory, GPU). hearth's
start-up log names both servers (`drawing http://<laptop>:1234, backup http://<backup>:1234 ...`). In a chat, ask
for a picture: with the laptop on, the card draws in about half a minute; with it off, the card says the slower
backup is drawing it, and the caption says where it was drawn.

## Versions tested

| | sd.cpp release | Released | Build | Where |
|---|---|---|---|---|
| Windows | `master-1352-400a530` | 2026-12-27 | the release's CUDA 12 build | an RTX 4060 laptop (8 GB): `sd-server`, hearth's main image server (since 2026-12-30) |
| Linux | `master-1352-400a530` | 2026-12-27 | built from source, Vulkan | the mini PC's Radeon 780M: `sd-server`, hearth's backup (since 2026-12-30) |
| Windows | `master-1154-3d0df00` | 2026-11-28 | the release's CUDA 12 build | the same laptop: `sd-cli`, and `sd-server` until 2026-12-30 |
| Linux | `master-1154-3d0df00` | 2026-11-28 | built from source, Vulkan | the mini PC: the backup until 2026-12-30 |
| Linux | `master-1039-290148d` | 2026-11-01 | the release's Vulkan build | the mini PC: `sd-cli` |

**Use `master-1352` or later with LoRAs on Kroma** (2026-12-30). On `master-1154` a LoRA on a model that doesn't fit
the card (Kroma's 10 GB on the laptop's 8 GB) is applied at run time, and that tipped the server into reloading Kroma
from disk in small pieces on every step: a picture with a character LoRA took 200-290 s on the laptop, the same
picture without it 29 s, on a freshly started server. `--lora-apply-mode immediately` there crashed the server on the
first step. On `master-1352` (whose changes include LoRA merging with weights off the GPU, Krea 2's LoRA deltas and a
fused CUDA path for runtime LoRAs), with no new settings: the same LoRA picture 33.6 s warm (71 s with the first load,
50.8 s after a switch from klein, byte-identical to the warm one), without it 36.8 s; klein 27.6 s, a klein change
17.1 s. On the mini PC, from cold: Kroma with the LoRA 177 s (Kroma alone was 189 s on `master-1154`), klein 46.7 s.
A seed drew the same composition on both machines, as before.

The same prompt and seed with the same Kroma files (`kroma-v0.3.1-turbo-opd-Q6_K`, Qwen3-VL-4B Q8_0, the Wan 2.1
VAE) drew nearly identical pictures on the two, 115 commits and CUDA against Vulkan apart. A seed fixes the starting
noise, which sd.cpp makes the same way on every backend; the arithmetic after it can differ a little between
versions and backends, so nearly identical, not byte for byte.

**It's the backend and the GPU, not the version** (2026-11-29). One release, `master-1154-3d0df00`, drew FLUX.2
klein's test picture (the run scripts' prompt, seed 42, 1024x768) three ways: CUDA and Vulkan on the 4060, and
Vulkan on the 780M. Each repeated itself byte for byte; the three differed in details with the same composition (a
shirt number, the shorts, a goalpost; PSNR 16-18 dB between any two), and the 780M's was no closer to Vulkan's on
the 4060 than to CUDA's. Each GPU and backend sums and rounds in its own order, and the steps build on each other.

The Linux setup was also tested building `master-1154-3d0df00` from source, for Vulkan and the CPU, on Ubuntu 24.04
(the mini PC). `master-1352-400a530` was built with the setup's build commands for Vulkan (468 s), with a newer
shaderc `glslc` (2026.6) on the `PATH` ahead of Ubuntu 24.04's 2023.8, as a precaution; the older one wasn't tried.

## Going back to one of these

The setups take the latest release unless told otherwise, so if pictures start to differ:

```
.\setup-sd-cpp.ps1 -Release master-1352-400a530        # Windows
./setup-sd-cpp.sh --release master-1352-400a530          # Linux (built from source on Ubuntu 24.04)
.\setup-sd-cpp.ps1 -Release master-1154-3d0df00        # Windows (LoRAs on Kroma slow, above)
./setup-sd-cpp.sh --release master-1154-3d0df00          # Linux (built from source on Ubuntu 24.04)
./setup-sd-cpp.sh --release master-1039-290148d          # Linux (its Ubuntu 24.04 build runs as is)
```

`master-1039-290148d`'s `sd-server` already has the job API and `--model-dir` that hearth uses, but not
`--api-key-file` or `--weight-residency-ttl`. To serve hearth from it, take both out of `serve.sh` / `serve.cmd`:
the server then answers anyone who can reach its port, and keeps a model loaded until it stops.
