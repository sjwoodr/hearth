# sd-server on Windows

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s
`sd-server` on a machine with a GPU (README, "Drawing pictures"). These scripts set it up on Windows and run
it, in `C:\sd`.

| File | What it does |
|---|---|
| `setup-sd-cpp.ps1` | Sets up or updates `C:\sd`: the folders, sd.cpp's latest Windows build, the scripts below, an API key, the firewall rule and, with `-Models`, the models. Safe to run again. |
| `serve.cmd` | sd-server's command line: port 1234, the models in `models\`, starting on Kroma, the key in `api-key.txt`, and the idle model unloaded after 30 minutes. |
| `start-sd-cpp.ps1` | Starts `serve.cmd` as the scheduled task `sd-cpp`, run as SYSTEM at Normal priority, so it outlives an SSH session. The log goes to `out\sd-server.log`. |
| `stop-sd-cpp.ps1` | Stops the task and any sd-server on port 1234. |
| `logs-sd-cpp.ps1` | Shows the log and follows it (`-Tail 200`, `-NoFollow`, `-Previous`). |
| `status-sd-cpp.ps1` | Running or not, uptime, priority, RAM, the GPU memory it holds and whether it's busy. Exit 0 when running, 3 when not. |
| `run-klein-cli.ps1`, `run-kroma-cli.ps1` | Draw one picture on the running server with FLUX.2 klein or Kroma, over the same API as hearth, into `out\` (below). |

The scripts find everything relative to their own folder, so a root other than `C:\sd` works too
(`-Root`), but there's one task name and one port per machine.

## Setting it up

1. Install the GPU driver (NVIDIA, AMD or Intel). It brings Vulkan, which the default build uses.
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
sd.cpp release and nothing else. A new build replaces `bin`, so stop the server first (`stop-sd-cpp.ps1`);
the setup checks and asks. The previous build stays in `bin.prev`.

| Option | |
|---|---|
| `-Models kroma,klein` | Download those model sets (`all`: both). A file already there with the right size is kept, and a stopped download resumes. Each new file is checked against its SHA-256. |
| `-Verify` | Also check every model file that's already there against its SHA-256 (it reads all ~24 GB). A wrong file is reported, never replaced: move it away and run again. |
| `-Backend vulkan\|cuda12\|rocm\|cpu` | Which build. A new install gets Vulkan, which works with any vendor's GPU. A re-run keeps whatever is installed unless this says otherwise. `cuda12` is NVIDIA's (it also downloads the CUDA runtime, ~540 MB). |
| `-Release <tag>` | A given release (e.g. `master-1154-3d0df00`) instead of the latest. |
| `-Root <folder>` | Somewhere other than `C:\sd`. |

## The models

| Set | Files (in `models\`) | Size | sd-server recipe | Licence |
|---|---|---|---|---|
| `klein` | FLUX.2 klein 4B Q8_0, Qwen3-4B Q8_0 (text encoder), FLUX.2 VAE | 8.9 GB | `flux2-klein-4b` | Apache 2.0 |
| `kroma` | Kroma turbo Q6_K (a Krea 2 fine-tune), Qwen3-VL-4B Q8_0 (text encoder), Wan 2.1 VAE | 15.1 GB | `krea2-turbo` | Krea 2 Community License; Apache 2.0 for the other two |

hearth names a model by its recipe and its files' ids under `models\` (e.g.
`diffusion_models/flux-2-klein-4b-Q8_0.gguf`), in `HEARTH_DRAWING_CATALOG` or the chart's `drawing.catalog`.
`serve.cmd` starts on Kroma, so a request that names no model gets it; with only klein, change the start model
there. Krea 2's licence allows commercial use under a revenue cap and asks whoever deploys it to filter or
review what's drawn, which is why hearth keeps Kroma to admins.

## Drawing a picture from the command line

`run-klein-cli.ps1` and `run-kroma-cli.ps1` draw one picture on the running server (`start-sd-cpp.ps1`), the way
hearth does: they check that the server has the model's recipe and files, send a request naming them (so the
server loads that model for it), and poll the job until the picture is done, with each stage and its time. With no options they draw a test prompt at
seed 42, 1024x768.

```powershell
C:\sd\run-klein-cli.ps1
C:\sd\run-kroma-cli.ps1 -Prompt "a lighthouse at dusk, oil painting" -Seed 7 -Shape portrait -Open
C:\sd\run-klein-cli.ps1 -Seed -1                     # a random seed, printed and in the file name
C:\sd\run-kroma-cli.ps1 -Server http://<machine>:1234 -KeyFile <its api-key.txt>   # another machine's server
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

Ctrl-C cancels the job on the server. A refused key, a model the server doesn't have, a server that doesn't answer
or one that stops answering ends the script with a message and exit code 1. The two scripts are the same apart from the model block at the top,
so each works on its own. Tested in Windows PowerShell 5.1 against the Linux backup's sd-server (a Radeon 780M):
48 s with klein and 193 s with Kroma for a 1024x768 picture, both cold, and Ctrl-C stopped the job on the server;
and on the GPU laptop itself: klein 8.6 s warm, Kroma 65.4 s including the switch from klein. The same request from
`run-klein-cli.sh` on Linux drew a byte-identical picture.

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
- **Not measured:** the Vulkan build against CUDA on an NVIDIA card. The laptop runs `cuda12`.
