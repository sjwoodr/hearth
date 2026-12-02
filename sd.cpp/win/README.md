# sd-server on Windows

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server` on a machine with a GPU (README, "Drawing pictures"). These scripts set it up on Windows and run
it, in `C:\sd`.

| File | What it does |
|---|---|
| `setup-sd-cpp.ps1` | Sets up or updates `C:\sd`: the folders, sd.cpp's latest Windows build (a folder per backend, so CUDA and Vulkan can sit side by side), the scripts below, an API key, the firewall rule and, with `-Models`, the models. Safe to run again. |
| `serve.cmd` | sd-server's command line: port 1234, the models in `models\`, starting on Kroma, the key in `api-key.txt`, and the idle model unloaded after 30 minutes. It runs the build named as its argument (`serve.cmd vulkan`), else CUDA if installed, else Vulkan. |
| `start-sd-cpp.ps1` | Starts `serve.cmd` as the scheduled task `sd-cpp`, run as SYSTEM at Normal priority, so it outlives an SSH session. The log goes to `out\sd-server.log`. The CUDA build if it's installed, else Vulkan; `-Backend vulkan` for another (below). |
| `stop-sd-cpp.ps1` | Stops the task and any sd-server on port 1234. |
| `logs-sd-cpp.ps1` | Shows the log and follows it (`-Tail 200`, `-NoFollow`, `-Previous`). |
| `status-sd-cpp.ps1` | Running or not, which build, uptime, priority, RAM, the GPU memory it holds and whether it's busy. Exit 0 when running, 3 when not. |
| `run-klein-cli.ps1`, `run-kroma-cli.ps1`, `run-flux3-cli.ps1` | Draw one picture on the running server with FLUX.2 klein, Kroma or FLUX.3 Image Klein, over the same API as hearth, into `out\` (below); klein's and FLUX.3's also change pictures you give them (`-In`). |
| `run-kroma-edit-cli.ps1` | Changes a picture with Kroma and a non-commercial edit LoRA, for trying edits by hand (below); hearth doesn't use it. |
| `run-klein9b-cli.ps1` | Draws one picture with FLUX.2 klein 9B (BFL's non-commercial licence, so for trying by hand; hearth doesn't use it), from a prompt only, with `-Lora` for LoRAs made for klein 9B. Its first lines say which files it needs (the setup doesn't fetch them). |

The scripts find everything relative to their own folder, so a root other than `C:\sd` works too
(`-Root`), but there's one task name and one port per machine.

## Setting it up

1. Install the GPU driver (NVIDIA, AMD or Intel). A new install gets the CUDA build when NVIDIA's driver is there,
   else the Vulkan one, which works with any vendor's GPU (the driver brings Vulkan).
2. Copy this folder onto the machine (a hearth checkout, or just these files) and open PowerShell as
   administrator in it:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-sd-cpp.ps1 -Models kroma,klein
   C:\sd\start-sd-cpp.ps1
   ```

3. Point hearth at it by the machine's IP address (sd-server refuses a request addressed to its name; see
   Notes): `HEARTH_DRAWING_URL=http://<address>:1234`, and the contents of `C:\sd\api-key.txt`
   as `HEARTH_DRAWING_API_KEY` (in the chart: `drawing.url`, and a Secret named in
   `drawing.apiKeySecret`). Give the machine a fixed address, such as a DHCP reservation for its wired MAC,
   so the URL keeps working. The firewall rule covers Private networks, so Windows must count this network
   as Private.

Run the setup again at any time. It changes only what's missing or out of date, so a re-run picks up a newer
sd.cpp release and nothing else. A new build replaces its folder (`bin-cuda12`, `bin-vulkan`, ...), so stop the
server first if it runs from that one (`stop-sd-cpp.ps1`); the setup checks and asks. The previous build stays in
`bin-<backend>.prev`.

| Option | |
|---|---|
| `-Models kroma,klein` | Download those model sets (`kroma`, `klein`, `flux3`; `all`: every one). A file already there with the right size is kept, a file two sets share is downloaded once, and a stopped download resumes. Each new file is checked against its SHA-256. |
| `-Verify` | Also check every model file that's already there against its SHA-256 (it reads all ~24 GB). A wrong file is reported, never replaced: move it away and run again. |
| `-Backend cuda12,vulkan` | Which builds (`cuda12`, `vulkan`, `rocm`, `cpu`; one or more). A new install gets `cuda12` when NVIDIA's driver is there, else `vulkan`. A re-run keeps every build that's installed and brings them all to the same release; this adds others. `cuda12` is NVIDIA's (it also downloads the CUDA runtime, ~540 MB). |
| `-Release <tag>` | A given release (e.g. `master-1154-3d0df00`) instead of the latest. |
| `-Root <folder>` | Somewhere other than `C:\sd`. |

## Two builds side by side

Each build has its own folder, so CUDA and Vulkan can both be installed, and you pick one when you start the
server. Only one runs at a time: both would want the GPU and port 1234.

```powershell
.\setup-sd-cpp.ps1 -Backend cuda12,vulkan                         # both, on the same release
C:\sd\start-sd-cpp.ps1                                            # CUDA, the default when it's installed
C:\sd\stop-sd-cpp.ps1; C:\sd\start-sd-cpp.ps1 -Backend vulkan     # switch to Vulkan
C:\sd\status-sd-cpp.ps1                                           # build: vulkan (C:\sd\bin-vulkan)
```

To remove a build, delete its folder. A setup from before this layout kept its one build in `bin`; the next run
moves it to `bin-<backend>` (the old `bin.prev`, if any, is left for you to delete).

## The models

| Set | Files (in `models\`) | Size | sd-server recipe | Licence |
|---|---|---|---|---|
| `klein` | FLUX.2 klein 4B Q8_0, Qwen3-4B Q8_0 (text encoder), FLUX.2 VAE | 8.9 GB | `flux2-klein-4b` | Apache 2.0 |
| `kroma` | Kroma turbo Q6_K (a Krea 2 fine-tune), Qwen3-VL-4B Q8_0 (text encoder), Wan 2.1 VAE | 15.1 GB | `krea2-turbo` | Krea 2 Community License; Apache 2.0 for the other two |
| `flux3` | FLUX.3 Image Klein Q8_0 (unsloth's GGUF), with Kroma's Qwen3-VL-4B and klein's FLUX.2 VAE | 10.7 GB (6.1 GB beside the other two) | `flux3-klein` | FLUX Kommunity License; Apache 2.0 for the other two |

hearth names a model by its recipe and its files' ids under `models\` (e.g.
`diffusion_models/flux-2-klein-4b-Q8_0.gguf`), in `HEARTH_DRAWING_CATALOG` or the chart's `drawing.catalog`.
`serve.cmd` starts on Kroma, so a request that names no model gets it; with only klein, change the start model
there. Krea 2's licence allows commercial use under a revenue cap and asks whoever deploys it to filter or
review what's drawn, which is why hearth keeps Kroma to admins. FLUX.3 Image Klein's (the FLUX Kommunity License) is
much the same, with a higher cap: hearth leaves who may use it to the admin, in Settings, and no tier starts on it.

## Drawing a picture from the command line

`run-klein-cli.ps1`, `run-kroma-cli.ps1` and `run-flux3-cli.ps1` draw one picture on the running server
(`start-sd-cpp.ps1`), the way hearth does: they check that the server has the model's recipe and files, send a request
naming them (so the server loads that model for it), and poll the job until the picture is done, with each stage and
its time. With no options they draw a test prompt at seed 42, 1024x768.

```powershell
C:\sd\run-klein-cli.ps1
C:\sd\run-kroma-cli.ps1 -Prompt "a lighthouse at dusk, oil painting" -Seed 7 -Shape portrait -Open
C:\sd\run-klein-cli.ps1 -Seed -1                     # a random seed, printed and in the file name
C:\sd\run-kroma-cli.ps1 -Server http://<machine>:1234 -KeyFile <its api-key.txt>   # another machine's server
C:\sd\run-klein-cli.ps1 -In photo.jpg -Prompt "Make it a snowy evening. Keep everything else the same."
C:\sd\run-flux3-cli.ps1 -In scene.png,person.png -Prompt "Put the person from the second picture into the first."
```

| Option | |
|---|---|
| `-Prompt` | What to draw. |
| `-Seed` | 42 by default; below 0 picks one at random. The same prompt, seed, shape and model draw the same picture again. |
| `-Shape landscape\|square\|portrait` | 1024x768 (the default), 1024x1024 or 768x1024, hearth's three shapes. |
| `-Steps` | Overrides the recipe's steps (klein 4, Kroma 8). |
| `-Out` | Where to save the PNG. By default `out\<model>-<date>-<time>-seed<N>.png` beside the script. |
| `-Server`, `-KeyFile` | `http://127.0.0.1:1234` and `api-key.txt` beside the script by default. A machine's name works: the script looks up its address (see Notes). |
| `-Open` | Opens the picture when it's done. |
| `-Uncensored` (FLUX.3 only) | Draws with AtomicChat's FLUX.3 files instead, to compare them with the same prompt and seed: their Q8_0 of the model (the same weights, quantized by them) and their Qwen3-VL-4B-Instruct with its refusal direction projected out of the weights (Apache 2.0). The setup doesn't fetch them: put [their](https://huggingface.co/AtomicChat/FLUX-3-Image-Klein-GGUF) `FLUX-3-Image-Klein-Q8_0.gguf` in `models\diffusion_models\` as `flux-3-image-klein-atomicchat-Q8_0.gguf` (on Windows its own name is the same file as the stock one) and [the encoder](https://huggingface.co/AtomicChat/FLUX-3-Image-Klein-TE-Uncensored-GGUF) `Qwen3-VL-4B-Instruct-Uncensored-Q8_0.gguf` in `models\text_encoders\`, then restart the server. The picture is saved as `flux3-uncensored-...`. hearth doesn't use them. |
| `-In` (klein and FLUX.3) | Pictures to change, up to 10 (`-In scene.png,person.png`). Each is turned upright by its orientation tag, shrunk to about one megapixel and sent as PNG, so a photo's metadata (GPS included) stays on this machine. The result takes the first one's shape unless `-Shape` says otherwise; with `-In`, `-Prompt` says what to change. |
| `-Lora`, `-LoraStrength` (klein, klein 9B, FLUX.3, Kroma) | A LoRA from the server's `models\loras`, named as `GET /sdapi/v1/loras` lists it, at a strength from 0 to 2 (default 1). It must be made for that model (klein 4B, klein 9B, FLUX.3 / Klein Base, or Krea 2 for Kroma, where Kroma's card says ones trained on Kroma's base carry over): one for another won't fit, and nothing checks that. The script checks the server lists it before sending anything. On the laptop, FLUX.3 with a relighting LoRA took ~3.4 s a step instead of ~2.5 (sd.cpp applies a LoRA as it draws). |

Ctrl-C cancels the job on the server. A refused key, a model the server doesn't have, a server that doesn't answer
or one that stops answering ends the script with a message and exit code 1. klein's and FLUX.3's scripts are the same apart from
the model block at the top, and Kroma's is the same without `-In` (Kroma alone can't change a picture), so each works
on its own. klein on the laptop: a change at 1024x768 ~14 s warm, ~24 s with the model loading first. FLUX.3: a plain picture
~31 s, a change at 1168x880 ~69 s (16 steps, ~3.4 s a step with a picture to change). Tested in Windows PowerShell 5.1 against the Linux backup's sd-server (a Radeon 780M):
48 s with klein and 193 s with Kroma for a 1024x768 picture, both cold, and Ctrl-C stopped the job on the server;
and on the GPU laptop itself: klein 8.6 s warm, Kroma 65.4 s including the switch from klein. The same request from
`run-klein-cli.sh` on Linux drew a byte-identical picture.

### Changing a picture with Kroma and an edit LoRA

`run-kroma-edit-cli.ps1` changes a picture with Kroma and a community LoRA, the Krea 2 General Edit V2, for trying
edits by hand. hearth doesn't use it: the LoRA is free for non-commercial use only. It sends sd-server's Krea 2 edit
recipe (`krea2-turbo-edit`) with Kroma's files, Qwen3-VL-4B's vision projector in the `llm_vision` slot and the LoRA,
and otherwise works like FLUX.3's script with `-In`, except that `-In` and `-Prompt` are required, and `-LoraStrength`
(0 to 2, default 1) sets the LoRA's weight. `-Lora` picks another edit LoRA by the name `GET /sdapi/v1/loras` lists,
such as the same author's Krea 2 Identity Edit V2, which puts the person from one photo into a new scene, pose, outfit
or light. Its card advises saying how much of the person shows ("full body", "sitting cross-legged on a log"),
describing the outfit concretely, and saying where light lands. Use one of the two LoRAs at a time.

```powershell
C:\sd\run-kroma-edit-cli.ps1 -In photo.jpg -Prompt "Make it a snowy evening. Keep everything else the same."
C:\sd\run-kroma-edit-cli.ps1 -In photo.jpg -Prompt "..." -Seed 7 -LoraStrength 0.8 -Open
C:\sd\run-kroma-edit-cli.ps1 -In me.jpg -Lora krea2_identity_edit_v2.safetensors -Prompt "Full body, ..."
```

The setup doesn't fetch these files; put them in `models\` by hand (the identity LoRA only if you use it):

| File | From | Licence |
|---|---|---|
| `text_encoders\mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf` (0.45 GB) | [Qwen/Qwen3-VL-4B-Instruct-GGUF](https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF) | Apache 2.0 |
| `loras\krea2_general_edit_v2.safetensors` (1.8 GB) | [conradlocke/krea2-identity-edit](https://huggingface.co/conradlocke/krea2-identity-edit) | its own, non-commercial, on top of Krea 2's |
| `loras\krea2_identity_edit_v2.safetensors` (1.8 GB; `_r128` 0.91 GB and `_r64` 0.46 GB are smaller, near the same) | the same repo | the same |

The server reads its model files when it starts, so restart it after adding the projector (or `POST
/sdcpp/v1/models/refresh`); it lists LoRAs as soon as they're there. The script checks the recipe, the files and the
LoRA before sending anything. On the laptop, a 1024x768 change took 123 s with the edit setup loading first and 97 s
warm (8 steps at ~11 s, against ~3 s for Kroma alone), and the same request from `run-kroma-edit-cli.sh` on Linux
drew a byte-identical picture. In the edit trial it kept Kroma's look but redrew more of the scene than FLUX.3 did
(the camera, people in the background); the LoRA's ComfyUI settings (`ref_boost`, reference placement) have no
equivalent in sd.cpp. The LoRA doesn't linger: a plain Kroma picture drawn right after came out byte-identical to one
drawn before, its getting ready taking ~14 s instead of a few (41 s in all).

## Notes (measured on an 8 GB RTX 4060 laptop with 32 GB of RAM)

- **Kroma:** a picture takes ~30 s once the model is loaded, and the first after a start or an idle unload
  about a minute. FLUX.2 klein edited a 1024x768 picture in ~25 s.
- **Task priority 4.** A scheduled task's default, 7, is BelowNormal with low disk priority too: the models
  then loaded ~30x slower (klein's 4 GB in 98 s instead of 5 s). `start-sd-cpp.ps1` sets 4, and
  `status-sd-cpp.ps1` should say Normal.
- **Don't run `sd-cli` beside the server.** The server keeps a used model in RAM until the idle unload (~8-11 GB
  for Kroma), and `sd-cli` loads its own copy (~15 GB for Kroma), so together they can run a 32 GB machine
  short. `stop-sd-cpp.ps1` first.
- **Two sd-server rules (`master-1154-3d0df00`).** It answers only requests addressed to `localhost` or an IP
  address, as a guard against DNS rebinding: by the machine's name it says 403 "Request origin is not allowed"
  (unless its `--cors-origins` lists `http://<name>:1234`), so give hearth the address. And a picture request
  naming a file the server lacks is refused (400 `invalid_model_config`), after which the server answers nothing at
  all until it's restarted (reproduced; no fix upstream as of `master-1158`). A file in the wrong slot gets the same
  refusal, so probably the same wedge (untested). hearth and the run scripts check that the files are there first,
  but neither checks the slots.
  An early test's `Invoke-RestMethod` that "hung" on `POST /sdcpp/v1/img_gen` was probably this, not PowerShell.
- **CUDA against Vulkan on the 4060** (both builds of `master-1154-3d0df00` side by side, 1024x768, seed 42, the
  run scripts' test prompt, 2026-11-29). Once loaded, Kroma took 29.1-29.2 s on CUDA (~3.0 s a step) and 60.2-60.3 s
  on Vulkan (~6.8 s a step); klein 7.4 s and 8.1 s. Each model's first picture after a start also waited longer on
  Vulkan before its first step (Kroma ~145 s against ~40 s, klein ~56 s against ~13 s; probably Vulkan compiling
  its shaders, untested): 222 s against 69 s, and 74 s against 21 s. Kroma (10.5 GB) doesn't fit in the 8 GB and
  klein does, which may be why the gap is Kroma's (untested). Each build drew its picture byte for byte the same
  every time, but the two builds' pictures differ: the same composition with other details (Kroma: the player a
  little to one side, other banner text; klein: another shirt number, other shorts, a goalpost gone). So CUDA stays
  the default, and Vulkan is there to compare.
