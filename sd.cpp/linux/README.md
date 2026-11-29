# sd-server on Linux

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server` on a machine with a GPU (README, "Drawing pictures"). These scripts set it up on Linux and run it,
in a folder of your choice (`~/src/other/sd.cpp` unless you say otherwise). The Windows version is in
[`../win`](../win/README.md).

| File | What it does |
|---|---|
| `setup-sd-cpp.sh` | Asks where, then sets up or updates that folder: the folders, sd.cpp's latest release (its own build, or built from source where that can't run), the scripts below, an API key and, with `--models`, the models. Safe to run again. Needs no root. |
| `serve.sh` | sd-server's command line: port 1234, the models in `models/`, starting on Kroma (or klein, or no model, by what's there), the key in `api-key.txt`, and the idle model unloaded after 30 minutes. |
| `start-sd-cpp.sh` | Starts `serve.sh` as the systemd user service `sd-cpp`, so it outlives an SSH session. The log goes to `out/sd-server.log`. |
| `stop-sd-cpp.sh` | Stops the service and any sd-server of yours on port 1234. |
| `logs-sd-cpp.sh` | Shows the log and follows it (`--tail 200`, `--no-follow`, `--previous`). |
| `status-sd-cpp.sh` | Running or not, uptime, RAM, the GPU memory it holds and whether it's busy. Exit 0 when running, 3 when not. |

The scripts find everything relative to their own folder, but there's one service name and one port per user.

## Setting it up

```bash
sd.cpp/linux/setup-sd-cpp.sh --models kroma,klein     # asks where; Enter takes ~/src/other/sd.cpp
~/src/other/sd.cpp/start-sd-cpp.sh
```

Then point hearth at it: `HEARTH_DRAWING_URL=http://<machine>:1234`, and the contents of `api-key.txt` as
`HEARTH_DRAWING_API_KEY` (in the chart: `drawing.url`, and a Secret named in `drawing.apiKeySecret`). If the machine
runs a firewall, let hearth reach TCP port 1234 (the setup never changes it). A folder that already holds other
files is used only when you say so, and nothing in it is deleted. Model files left loose in `models/` by an
older layout are moved into their folders instead of downloaded again.

**Building from source.** sd.cpp's Linux release builds come from a recent Ubuntu (26.04 for `master-1154`) and
need its glibc, so on an older system (Ubuntu 24.04's glibc is 2.39) they don't run. The setup tries the release's
build first and, when it fails, builds the same release from source: the submodules it needs, no web UI, a static
`sd-cli` and `sd-server`. That needs `git`, `cmake` and a C++ compiler, plus `libvulkan-dev`, `glslc` and
`spirv-headers` for Vulkan; the setup names whatever is missing, all at once (`sudo apt install ...`). The build log
is kept in `dl/`.

Run the setup again at any time. It changes only what's missing or out of date, so a re-run picks up a newer sd.cpp
release and nothing else. Each build lives in `releases/<tag>-<backend>`, and `bin` is a symlink to the current one;
the one before is kept. A running server carries on with the old build until it's restarted (the setup says so).

| Option | |
|---|---|
| `--dir <folder>` | Set up there, without asking. |
| `--models kroma,klein` | Download those model sets (`all`: both). A file already there with the right size is kept, and a stopped download resumes. Each new file is checked against its SHA-256. |
| `--verify` | Also check every model file that's already there against its SHA-256 (it reads all ~24 GB). A wrong file is reported, never replaced: move it away and run again. |
| `--backend vulkan\|rocm\|cpu` | Which build. A new install gets Vulkan, which works with any vendor's GPU (Mesa's RADV on AMD). A re-run keeps whatever is installed unless this says otherwise. |
| `--build` | Build from source even when the release's own build runs here (it's tuned for this CPU, too). |
| `--release <tag>` | A given release (e.g. `master-1154-3d0df00`) instead of the latest. |
| `--yes` | Ask nothing: the default folder (or `--dir`), even one holding other files. |

## The models

| Set | Files (in `models/`) | Size | sd-server recipe | Licence |
|---|---|---|---|---|
| `klein` | FLUX.2 klein 4B Q8_0, Qwen3-4B Q8_0 (text encoder), FLUX.2 VAE | 8.9 GB | `flux2-klein-4b` | Apache 2.0 |
| `kroma` | Kroma turbo Q6_K (a Krea 2 fine-tune), Qwen3-VL-4B Q8_0 (text encoder), Wan 2.1 VAE | 15.1 GB | `krea2-turbo` | Krea 2 Community License; Apache 2.0 for the other two |

hearth names a model by its recipe and its files' ids under `models/` (e.g.
`diffusion_models/flux-2-klein-4b-Q8_0.gguf`), in `HEARTH_DRAWING_CATALOG` or the chart's `drawing.catalog`.
Krea 2's licence allows commercial use under a revenue cap and asks whoever deploys it to filter or review what's
drawn, which is why hearth keeps Kroma to admins.

## Notes

- **An integrated GPU is slow, and shares memory.** On the mini PC's Radeon 780M (Vulkan), Kroma took ~22 s a step,
  about 3 minutes a 1024x768 picture, against ~30 s on an 8 GB RTX 4060 laptop. Its "VRAM" is system RAM (GTT), so a
  loaded model counts against the same memory as everything else, Ollama's models included, until the idle unload.
  The service has `OOMScoreAdjust=500`, so if memory runs out the kernel ends sd-server first.
- **Don't run `sd-cli` beside the server**: each loads its own copy of the model.
- **The service needs lingering** to outlive your last session (`loginctl enable-linger`); `start-sd-cpp.sh` says
  when it's off.
- **Not measured here:** FLUX.2 klein on an integrated GPU, and the ROCm build.
