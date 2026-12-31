# sd-server on Linux

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server` on a machine with a GPU (README, "Drawing pictures"). These scripts set it up on Linux and run it,
in a folder of your choice (`~/src/other/sd.cpp` unless you say otherwise). The Windows version is in
[`../win`](../win/README.md).

| File | What it does |
|---|---|
| `setup-sd-cpp.sh` | Asks where, then sets up or updates that folder: the folders, sd.cpp's latest release (its own build, or built from source where that can't run), the scripts below, an API key and, with `--models`, the models. Safe to run again. Needs no root. |
| `serve.sh` | sd-server's command line: port 1234, the models in `models/`, starting on Kroma (or klein, or no model, by what's there), the key in `api-key.txt`, and the idle model unloaded after 30 minutes, or `SD_IDLE_UNLOAD` seconds from `sd-cpp.env` beside it (this machine's own settings; the setup never touches that file). |
| `start-sd-cpp.sh` | Starts `serve.sh` as the systemd user service `sd-cpp`, so it outlives an SSH session, restarting it if it crashes. `--at-boot` also starts it at every boot (for an always-on server, such as hearth's backup), `--not-at-boot` stops that. The log goes to `out/sd-server.log`. |
| `stop-sd-cpp.sh` | Stops the service and any sd-server of yours on port 1234. |
| `logs-sd-cpp.sh` | Shows the log and follows it (`--tail 200`, `--no-follow`, `--previous`). |
| `status-sd-cpp.sh` | Running or not, whether it starts at boot, uptime, RAM, the GPU memory it holds and whether it's busy. Exit 0 when running, 3 when not. |
| `run-klein-cli.sh` | Draws one picture on a running server with FLUX.2 klein, over the same API as hearth, into `out/` (below): a check that the server works. It also changes pictures you give it (`--in`). |

The scripts find everything relative to their own folder, but there's one service name and one port per user.

## Setting it up

```bash
sd.cpp/linux/setup-sd-cpp.sh --models kroma,klein     # asks where; Enter takes ~/src/other/sd.cpp
~/src/other/sd.cpp/start-sd-cpp.sh
```

Then point hearth at it by the machine's IP address (sd-server refuses a request addressed to its name; see
Notes): `HEARTH_DRAWING_URL=http://<address>:1234`, and the contents of `api-key.txt` as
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
| `--models kroma,klein` | Download those model sets (`kroma`, `klein`, `flux3`; `all`: every one). A file already there with the right size is kept, a file two sets share is downloaded once, and a stopped download resumes. Each new file is checked against its SHA-256. |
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
| `flux3` | FLUX.3 Image Klein Q8_0 (unsloth's GGUF), with Kroma's Qwen3-VL-4B and klein's FLUX.2 VAE | 10.7 GB (6.1 GB beside the other two) | `flux3-klein` | FLUX Kommunity License; Apache 2.0 for the other two |

hearth names a model by its recipe and its files' ids under `models/` (e.g.
`diffusion_models/flux-2-klein-4b-Q8_0.gguf`), in `HEARTH_DRAWING_CATALOG` or the chart's `drawing.catalog`.
Krea 2's licence allows commercial use under a revenue cap and asks whoever deploys it to filter or review what's
drawn, which is why hearth keeps Kroma to admins. FLUX.3 Image Klein's (the FLUX Kommunity License) is much the same,
with a higher cap: hearth leaves who may use it to the admin, in Settings, and no tier starts on it.

## Drawing a picture from the command line

`run-klein-cli.sh` draws one picture on a running server, the way hearth does: it checks that the server has klein's
recipe and files, sends a request naming them (so the server loads that model for it), and polls the job until the
picture is done, with each stage and its time. With no options it draws a test prompt at seed 42, 1024x768, on this
machine's server. It needs `curl` and `jq` (and ImageMagick for `--in`).

```bash
~/src/other/sd.cpp/run-klein-cli.sh
~/src/other/sd.cpp/run-klein-cli.sh --prompt "a lighthouse at dusk, oil painting" --seed 7 --shape portrait --open
~/src/other/sd.cpp/run-klein-cli.sh --seed -1                 # a random seed, printed and in the file name
~/src/other/sd.cpp/run-klein-cli.sh --server http://<machine>:1234 --key-file <its api-key.txt>   # another machine
~/src/other/sd.cpp/run-klein-cli.sh --in photo.jpg --prompt "Make it a snowy evening. Keep everything else the same."
```

| Option | |
|---|---|
| `--prompt` | What to draw. |
| `--seed` | 42 by default; below 0 picks one at random. The same prompt, seed, shape and model draw the same picture again. |
| `--shape landscape\|square\|portrait` | 1024x768 (the default), 1024x1024 or 768x1024, hearth's three shapes. |
| `--steps` | Overrides the recipe's 4 steps. |
| `--out` | Where to save the PNG. By default `out/<model>-<date>-<time>-seed<N>.png` beside the script. |
| `--server`, `--key-file` | `http://127.0.0.1:1234` and `api-key.txt` beside the script by default. A machine's name works: the script looks up its address (see Notes). |
| `--open` | Opens the picture when it's done (`xdg-open`). |
| `--in` | A picture to change; give it up to 10 times. Each is turned upright by its orientation tag, shrunk to about one megapixel and sent as PNG with its metadata stripped (GPS included), by ImageMagick. The result takes the first one's shape unless `--shape` says otherwise; with `--in`, `--prompt` says what to change. |
| `--lora`, `--lora-strength` | A LoRA made for klein 4B from the server's `models/loras`, named as `GET /sdapi/v1/loras` lists it, at a strength from 0 to 2 (default 1). The script checks the server lists it before sending anything. |

The key goes to `curl` in a file only you can read, so it never shows in the process list. Ctrl-C cancels the job
on the server. A refused key, a missing model, a server that doesn't answer or one that stops answering ends the
script with a message and exit code 1. Tested against the GPU laptop's server (CUDA, RTX 4060): 20.9 s cold and 8.2 s
warm, a change ~24 s with the model loading first (the same request from the laptop's PowerShell script drew a
byte-identical picture); Ctrl-C stopped a job mid-sampling.

Scripts for trying other models, LoRAs, edits and video by hand (Kroma, FLUX.3, the Kroma edit LoRA, klein 9B, Wan) are kept
in a private workbench outside this repo; hearth doesn't use them.

## Notes

- **An integrated GPU is slower, and shares memory.** On the mini PC's Radeon 780M (Vulkan, `master-1154`), a
  1024x768 picture took 49 s with klein (4 steps of ~7 s) and 189 s with Kroma (8 of ~20 s), model loading included,
  against ~30 s for Kroma on an 8 GB RTX 4060 laptop. Its "VRAM" is system RAM (GTT), so a
  loaded model counts against the same memory as everything else, Ollama's models included, until the idle unload.
  The service has `OOMScoreAdjust=500`, so if memory runs out the kernel ends sd-server first.
- **Don't run `sd-cli` beside the server**: each loads its own copy of the model.
- **The service needs lingering** to outlive your last session and to start at boot (`loginctl enable-linger`);
  `start-sd-cpp.sh` says when it's off.
- **As hearth's backup** (the parent [README](../README.md), "Setting it up for hearth"): the main server's key in
  `api-key.txt`, `SD_IDLE_UNLOAD=300` in `sd-cpp.env`, and `start-sd-cpp.sh --at-boot`.
- **Two sd-server rules (`master-1154-3d0df00`).** It answers only requests addressed to `localhost` or an IP
  address, as a guard against DNS rebinding: by the machine's name it says 403 "Request origin is not allowed"
  (unless its `--cors-origins` lists `http://<name>:1234`), so give hearth the address. And a picture request
  naming a file the server lacks is refused (400 `invalid_model_config`), after which the server answers nothing at
  all until it's restarted (reproduced; no fix upstream as of `master-1158`). A file in the wrong slot gets the same
  refusal, so probably the same wedge (untested). hearth and the run scripts check that the files are there first,
  but neither checks the slots.
- **Not measured here:** the ROCm build.
