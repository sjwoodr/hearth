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
| `run-klein-cli.sh`, `run-kroma-cli.sh`, `run-flux3-cli.sh` | Draw one picture on a running server with FLUX.2 klein, Kroma or FLUX.3 Image Klein, over the same API as hearth, into `out/` (below); klein's and FLUX.3's also change pictures you give them (`--in`). |
| `run-kroma-edit-cli.sh` | Changes a picture with Kroma and a non-commercial edit LoRA, for trying edits by hand (below); hearth doesn't use it. |
| `run-klein9b-cli.sh` | Draws one picture with FLUX.2 klein 9B (BFL's non-commercial licence, so for trying by hand; hearth doesn't use it), from a prompt only, with `--lora` for LoRAs made for klein 9B. Its first lines say which files it needs (the setup doesn't fetch them). |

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

`run-klein-cli.sh`, `run-kroma-cli.sh` and `run-flux3-cli.sh` draw one picture on a running server, the way hearth
does: they check that the server has the model's recipe and files, send a request naming them (so the server loads
that model for it), and poll the job until the picture is done, with each stage and its time. With no options they
draw a test prompt at seed 42, 1024x768, on this machine's server. They need `curl` and `jq` (and ImageMagick for
`--in`).

```bash
~/src/other/sd.cpp/run-klein-cli.sh
~/src/other/sd.cpp/run-kroma-cli.sh --prompt "a lighthouse at dusk, oil painting" --seed 7 --shape portrait --open
~/src/other/sd.cpp/run-klein-cli.sh --seed -1                 # a random seed, printed and in the file name
~/src/other/sd.cpp/run-kroma-cli.sh --server http://<machine>:1234 --key-file <its api-key.txt>   # another machine
~/src/other/sd.cpp/run-klein-cli.sh --in photo.jpg --prompt "Make it a snowy evening. Keep everything else the same."
~/src/other/sd.cpp/run-flux3-cli.sh --in scene.png --in person.png --prompt "Put the person from the second picture into the first."
```

| Option | |
|---|---|
| `--prompt` | What to draw. |
| `--seed` | 42 by default; below 0 picks one at random. The same prompt, seed, shape and model draw the same picture again. |
| `--shape landscape\|square\|portrait` | 1024x768 (the default), 1024x1024 or 768x1024, hearth's three shapes. |
| `--steps` | Overrides the recipe's steps (klein 4, Kroma 8). |
| `--out` | Where to save the PNG. By default `out/<model>-<date>-<time>-seed<N>.png` beside the script. |
| `--server`, `--key-file` | `http://127.0.0.1:1234` and `api-key.txt` beside the script by default. A machine's name works: the script looks up its address (see Notes). |
| `--open` | Opens the picture when it's done (`xdg-open`). |
| `--uncensored` (FLUX.3 only) | Draws with AtomicChat's FLUX.3 files instead, to compare them with the same prompt and seed: their Q8_0 of the model (the same weights, quantized by them) and their Qwen3-VL-4B-Instruct with its refusal direction projected out of the weights (Apache 2.0). The setup doesn't fetch them: put [their](https://huggingface.co/AtomicChat/FLUX-3-Image-Klein-GGUF) `FLUX-3-Image-Klein-Q8_0.gguf` in `models/diffusion_models/` as `flux-3-image-klein-atomicchat-Q8_0.gguf` (on Windows its own name is the same file as the stock one) and [the encoder](https://huggingface.co/AtomicChat/FLUX-3-Image-Klein-TE-Uncensored-GGUF) `Qwen3-VL-4B-Instruct-Uncensored-Q8_0.gguf` in `models/text_encoders/`, then restart the server. The picture is saved as `flux3-uncensored-...`. hearth doesn't use them. |
| `--in` (klein and FLUX.3) | A picture to change; give it up to 10 times. Each is turned upright by its orientation tag, shrunk to about one megapixel and sent as PNG with its metadata stripped (GPS included), by ImageMagick. The result takes the first one's shape unless `--shape` says otherwise; with `--in`, `--prompt` says what to change. |
| `--lora`, `--lora-strength` (klein, klein 9B, FLUX.3, Kroma) | A LoRA from the server's `models/loras`, named as `GET /sdapi/v1/loras` lists it, at a strength from 0 to 2 (default 1). It must be made for that model (klein 4B, klein 9B, FLUX.3 / Klein Base, or Krea 2 for Kroma, where Kroma's card says ones trained on Kroma's base carry over): one for another won't fit, and nothing checks that. The script checks the server lists it before sending anything. On the laptop, FLUX.3 with a relighting LoRA took ~3.4 s a step instead of ~2.5 (sd.cpp applies a LoRA as it draws). |

The key goes to `curl` in a file only you can read, so it never shows in the process list. Ctrl-C cancels the job
on the server. A refused key, a missing model, a server that doesn't answer or one that stops answering ends the
script with a message and exit code 1. klein's and FLUX.3's scripts are the same apart from the model block at the top,
and Kroma's is the same without `--in` (Kroma alone can't change a picture), so each works on its own. Tested against
the GPU laptop's server (CUDA, RTX 4060): klein 20.9 s cold and 8.2 s warm, a klein change ~24 s with the model
loading first (the same request from the laptop's PowerShell script drew a byte-identical picture), Kroma 36.4 s; Ctrl-C stopped a job mid-sampling; FLUX.3 changed a sideways 12-megapixel
phone-style JPEG (sent upright at 1168x880, its GPS tag stripped) in 99.6 s with the model loading first.

### Changing a picture with Kroma and an edit LoRA

`run-kroma-edit-cli.sh` changes a picture with Kroma and a community LoRA, the Krea 2 General Edit V2, for trying
edits by hand. hearth doesn't use it: the LoRA is free for non-commercial use only. It sends sd-server's Krea 2 edit
recipe (`krea2-turbo-edit`) with Kroma's files, Qwen3-VL-4B's vision projector in the `llm_vision` slot and the LoRA,
and otherwise works like FLUX.3's script with `--in`, except that `--in` and `--prompt` are required, and `--lora-strength`
(0 to 2, default 1) sets the LoRA's weight. `--lora` picks another edit LoRA by the name `GET /sdapi/v1/loras` lists,
such as the same author's Krea 2 Identity Edit V2, which puts the person from one photo into a new scene, pose, outfit
or light. Its card advises saying how much of the person shows ("full body", "sitting cross-legged on a log"),
describing the outfit concretely, and saying where light lands. Use one of the two LoRAs at a time.

```bash
~/src/other/sd.cpp/run-kroma-edit-cli.sh --in photo.jpg --prompt "Make it a snowy evening. Keep everything else the same."
~/src/other/sd.cpp/run-kroma-edit-cli.sh --in photo.jpg --prompt "..." --seed 7 --lora-strength 0.8 --open
~/src/other/sd.cpp/run-kroma-edit-cli.sh --in me.jpg --lora krea2_identity_edit_v2.safetensors --prompt "Full body, ..."
```

The setup doesn't fetch these files; put them in `models/` by hand (the identity LoRA only if you use it):

| File | From | Licence |
|---|---|---|
| `text_encoders/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf` (0.45 GB) | [Qwen/Qwen3-VL-4B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF) | Apache 2.0 |
| `loras/krea2_general_edit_v2.safetensors` (1.8 GB) | [conradlocke/krea2-identity-edit](https://huggingface.co/conradlocke/krea2-identity-edit) | its own, non-commercial, on top of Krea 2's |
| `loras/krea2_identity_edit_v2.safetensors` (1.8 GB; `_r128` 0.91 GB and `_r64` 0.46 GB are smaller, near the same) | the same repo | the same |

The server reads its model files when it starts, so restart it after adding the projector (or `POST
/sdcpp/v1/models/refresh`); it lists LoRAs as soon as they're there. The script checks the recipe, the files and the
LoRA before sending anything. Against the GPU laptop's server, a 1024x768 change took 123 s with the edit setup loading first and 97 s
warm (8 steps at ~11 s, against ~3 s for Kroma alone), and the same request from `run-kroma-edit-cli.ps1` on the laptop
drew a byte-identical picture. In the edit trial it kept Kroma's look but redrew more of the scene than FLUX.3 did
(the camera, people in the background); the LoRA's ComfyUI settings (`ref_boost`, reference placement) have no
equivalent in sd.cpp. The LoRA doesn't linger: a plain Kroma picture drawn right after came out byte-identical to one
drawn before, its getting ready taking ~14 s instead of a few (41 s in all).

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
