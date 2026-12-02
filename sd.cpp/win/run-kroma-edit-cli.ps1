# Changes a picture with Kroma and a Krea 2 edit LoRA (the General Edit V2 unless -Lora names another) on the running
# sd-server (start-sd-cpp.ps1), over its job API the way hearth does: the request names sd-server's Krea 2 edit recipe,
# Kroma's files, Qwen3-VL's vision projector and the LoRA, then the job is polled until the picture is done. For trying
# edits by hand: hearth doesn't use it (the LoRAs' licence is non-commercial, see below).
#   .\run-kroma-edit-cli.ps1 -In photo.jpg -Prompt "Make it a snowy winter evening. Keep everything else the same."
#   .\run-kroma-edit-cli.ps1 -In photo.jpg -Prompt "..." -Seed 7 -LoraStrength 0.8 -Open
#   .\run-kroma-edit-cli.ps1 -In me.jpg -Lora krea2_identity_edit_v2.safetensors `
#       -Prompt "Full body, sitting cross-legged on a log by a campfire at night, firelight on the left of her face"
#   .\run-kroma-edit-cli.ps1 -In photo.jpg -Prompt "..." -Seed -1     a random seed (printed, and in the file name)
# -In is the picture to change (PNG or JPEG; up to 10, though only one was tried). Each is turned upright by its
# orientation tag, shrunk to about one megapixel and sent as PNG (so a photo's metadata, GPS included, never leaves
# this machine). The picture comes out the shape of the first one, about one megapixel, unless -Shape says otherwise.
# -Lora names the LoRA as GET /sdapi/v1/loras lists it (default krea2_general_edit_v2.safetensors), -LoraStrength its
# weight (0 to 2, default 1).
# It goes to out\kroma-edit-<date>-<time>-seed<N>.png next to this script unless -Out says otherwise. The same prompt,
# pictures, seed, shape, strength and model draw the same picture again. Ctrl-C cancels the job on the server.
# Needs, on the server: Kroma's files (setup-sd-cpp.ps1 -Models kroma), and two files the setup doesn't fetch:
#   models\text_encoders\mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf   from https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF
#                                                            (Apache 2.0; then restart the server, or POST
#                                                            /sdcpp/v1/models/refresh, so it lists the file)
#   models\loras\krea2_general_edit_v2.safetensors             from https://huggingface.co/conradlocke/krea2-identity-edit
#                                                            (free for non-commercial use only, under its own licence
#                                                            and Krea 2's; listed as soon as it's there)
# The same repo has the Krea 2 Identity Edit V2, models\loras\krea2_identity_edit_v2.safetensors (same licence; its
# _r128 and _r64 files are smaller, near the same): one photo of a person in, that person in a new scene, pose, outfit
# or light out (-Lora krea2_identity_edit_v2.safetensors). Its card's prompting advice: say how much of the person
# shows ("full body", "sitting cross-legged on a log"), describe the outfit concretely and what should be gone, and
# say where light lands. Use one of the two LoRAs at a time: they share a lineage, and both at full strength break it.
# The author suggests 8 steps at CFG 1 (the recipe's own) for both. Their ComfyUI nodes' ref_boost and reference
# placement have no equivalent in sd.cpp.
# run-flux3-cli.ps1 changes pictures with FLUX.3 Image Klein, with no LoRA.
param(
  [string[]]$In = @(),                 # the picture(s) to change
  [string]$Prompt = '',                # what to change
  [long]$Seed = 42,                    # below 0: a random one
  [ValidateSet('landscape', 'square', 'portrait')][string]$Shape = 'landscape',
  [int]$Steps = 0,                     # 0: the recipe's own (8)
  [string]$Lora = 'krea2_general_edit_v2.safetensors',   # the edit LoRA, as the server lists it (above)
  [ValidateRange(0.0, 2.0)][double]$LoraStrength = 1.0,
  [string]$Out = '',
  [string]$Server = 'http://127.0.0.1:1234',
  [string]$KeyFile = (Join-Path $PSScriptRoot 'api-key.txt'),
  [switch]$Open
)

# The model: sd-server's recipe and the files' ids under models\ (the LoRA's id under models\loras\ is -Lora).
$name = 'kroma-edit'
$model = @{
  recipe = 'krea2-turbo-edit'
  models = @{
    diffusion_model = 'diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf'
    llm             = 'text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf'
    llm_vision      = 'text_encoders/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf'
    vae             = 'vae/wan_2.1_vae.safetensors'
  }
}

$ErrorActionPreference = 'Stop'
function Fail([string]$why) { Write-Host "${name}: $why" -ForegroundColor Red; exit 1 }
$Lora = $Lora.Trim()
if (-not $Lora) { Fail '-Lora needs a LoRA file name (as GET /sdapi/v1/loras lists it)' }
$label = "Kroma + the LoRA $Lora"
$Server = $Server.TrimEnd('/')
$In = @($In | ForEach-Object { $_ -split ',' } | Where-Object { $_ })   # powershell -File passes "a,b" as one string
if (-not $In.Count) { Fail 'give the picture to change with -In (Kroma draws from a prompt alone with run-kroma-cli.ps1)' }
if ($In.Count -gt 10) { Fail "at most 10 pictures, not $($In.Count)" }
if (-not $Prompt.Trim()) { Fail 'say what to change with -Prompt' }
if ($Seed -lt 0) { $Seed = Get-Random -Minimum 0 -Maximum 2147483647 }

# About one megapixel at the picture's own shape, each side a multiple of 16 (the recipe's size step); never larger.
function Fit([int]$w, [int]$h) {
  $scale = [Math]::Min(1.0, [Math]::Sqrt(1048576.0 / ($w * $h)))
  return @([Math]::Max(256, [int][Math]::Floor($w * $scale / 16) * 16), [Math]::Max(256, [int][Math]::Floor($h * $scale / 16) * 16))
}

# A picture to send: upright by its EXIF orientation, fitted to about one megapixel, re-encoded as PNG.
Add-Type -AssemblyName System.Drawing
function Prepare([string]$path) {
  if (-not (Test-Path $path)) { Fail "no picture at $path" }
  $stream = New-Object IO.MemoryStream (, [IO.File]::ReadAllBytes((Resolve-Path $path).Path))
  try { $img = [System.Drawing.Image]::FromStream($stream) } catch { Fail "$path isn't a picture this can read (PNG or JPEG)" }
  try {
    if ($img.PropertyIdList -contains 0x0112) {
      $flip = @{ 2 = 'RotateNoneFlipX'; 3 = 'Rotate180FlipNone'; 4 = 'Rotate180FlipX'; 5 = 'Rotate90FlipX'
                 6 = 'Rotate90FlipNone'; 7 = 'Rotate270FlipX'; 8 = 'Rotate270FlipNone' }[[int][BitConverter]::ToUInt16($img.GetPropertyItem(0x0112).Value, 0)]
      if ($flip) { $img.RotateFlip([System.Drawing.RotateFlipType]$flip) }
    }
    $w, $h = Fit $img.Width $img.Height
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'; $g.CompositingQuality = 'HighQuality'
    $g.DrawImage($img, 0, 0, $w, $h)
    $g.Dispose()
    $png = New-Object IO.MemoryStream
    $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    return @{ B64 = [Convert]::ToBase64String($png.ToArray()); W = $w; H = $h; From = "$($img.Width)x$($img.Height)"; Name = (Split-Path $path -Leaf) }
  } finally { $img.Dispose(); $stream.Dispose() }
}
$refs = @($In | ForEach-Object { Prepare $_ })
$shapes = @{ landscape = 1024, 768; square = 1024, 1024; portrait = 768, 1024 }
$size = if ($refs.Count -and -not $PSBoundParameters.ContainsKey('Shape')) { $refs[0].W, $refs[0].H } else { $shapes[$Shape] }
if (-not $Out) { $Out = Join-Path $PSScriptRoot ("out\{0}-{1:yyyyMMdd-HHmmss}-seed{2}.png" -f $name, (Get-Date), $Seed) }
$Out = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path (Split-Path $Out) | Out-Null

# sd-server answers only requests addressed to localhost or an IP address (its guard against DNS rebinding; its
# --cors-origins can allow a name), so a machine's name is looked up here and the request goes to its address.
$via = ''
$uri = [Uri]$Server
if ($uri.HostNameType -eq 'Dns' -and $uri.Host -ne 'localhost') {
  $ip = try { @([Net.Dns]::GetHostAddresses($uri.Host) | Where-Object { $_.AddressFamily -eq 'InterNetwork' })[0] } catch { $null }
  if (-not $ip) { Fail "can't find $($uri.Host) on the network (try its IP address in -Server)" }
  $via = " ($($uri.Host))"
  $Server = '{0}://{1}:{2}{3}' -f $uri.Scheme, $ip, $uri.Port, $uri.AbsolutePath.TrimEnd('/')
}

$headers = @{}
if (Test-Path $KeyFile) { $headers.Authorization = 'Bearer ' + (Get-Content $KeyFile -TotalCount 1).Trim() }
else { Write-Warning "no key file at $KeyFile, so the request carries no key (fine only if the server wants none)" }

# Invoke-RestMethod, with the server's own words when it refuses. The body goes as UTF-8 bytes.
function Call([string]$method, [string]$path, $body) {
  $call = @{ Method = $method; Uri = "$Server$path"; Headers = $headers; TimeoutSec = 30 }
  if ($null -ne $body) {
    $call.ContentType = 'application/json; charset=utf-8'
    $call.Body = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 6 -Compress))
  }
  try { return Invoke-RestMethod @call }
  catch {
    $res = $_.Exception.Response
    if (-not $res -and ($_.Exception.Status -eq 'Timeout' -or $_.Exception.Message -match 'timed out')) {
      Fail "the server at $Server took over 30 s to answer $method $path, so it may be stuck: restart it (stop-sd-cpp.ps1, then start-sd-cpp.ps1, on its machine)."
    }
    if (-not $res) { Fail "no sd-server answering at $Server ($($_.Exception.Message)). Start it with start-sd-cpp.ps1, or check -Server." }
    $code = [int]$res.StatusCode
    $said = $_.ErrorDetails.Message
    $err = try { $said | ConvertFrom-Json } catch { $null }
    if ($code -eq 401 -and $headers.Authorization) { Fail "the server refused the key in $KeyFile (401)" }
    if ($code -eq 401) { Fail "the server wants a key (401): put it in $KeyFile, or name its file with -KeyFile" }
    if ($err.code -eq 'invalid_model_config') { Fail "the server doesn't have $label ($($err.error))" }
    Fail "the server answered $code to $method $path$(if ($said) { ": $said" })"
  }
}

# A job's stage in words, as hearth's card says it (readJobProgress in server/drawing.ts).
function Stage($job) {
  $p = $job.progress
  if ($job.status -eq 'queued' -or $p.stage -eq 'queued') {
    if ($job.queue_position) { return "waiting behind $($job.queue_position) picture(s)" } else { return 'waiting' }
  }
  switch ($p.stage) {
    { $_ -in 'waiting', 'preparing', 'conditioning' } { return 'getting ready' }
    'loading' { return 'loading the model' }
    'vae_encode' { return 'reading the picture' }
    'sampling' { if ($p.unit -eq 'steps' -and $p.total) { return "step $($p.completed) of $($p.total)" } else { return 'getting ready' } }
    { $_ -in 'vae_decode', 'encoding' } { return 'finishing' }
    default { if ($p.stage) { return $p.stage } else { return $job.status } }
  }
}

$request = @{
  prompt          = $Prompt
  negative_prompt = ''
  width           = $size[0]
  height          = $size[1]
  seed            = $Seed
  batch_count     = 1
  output_format   = 'png'
  model           = $model
  lora            = @(@{ path = $Lora; multiplier = $LoraStrength })
}
if ($refs.Count) { $request.ref_images = @($refs | ForEach-Object { $_.B64 }) }
if ($Steps -gt 0) { $request.sample_params = @{ sample_steps = $Steps } }

"$label (x$LoraStrength) on $Server$via, $($size[0])x$($size[1]), seed $Seed$(if ($Steps -gt 0) { ", $Steps steps" })"
foreach ($r in $refs) { "  changing $($r.Name) ($($r.From)$(if ($r.From -ne "$($r.W)x$($r.H)") { ", sent as $($r.W)x$($r.H)" }))" }
"  $Prompt"
$clock = [Diagnostics.Stopwatch]::StartNew()
# The recipe and every file first: sd-server master-1154 refuses a request naming a file it lacks, then answers
# nothing more until it's restarted. (A file added since the server started needs POST /sdcpp/v1/models/refresh.)
if (-not (@((Call 'GET' '/sdcpp/v1/recipes' $null).recipes) | Where-Object { $_.id -eq $model.recipe })) {
  Fail "the server has no recipe $($model.recipe) (an older sd.cpp?)"
}
$have = @((Call 'GET' '/sdcpp/v1/model-files' $null).files | ForEach-Object { $_.id })
$missing = @($model.models.Values | Where-Object { $have -notcontains $_ })
if ($missing) { Fail "the server doesn't list $($missing -join ', ') (see this script's first lines; added since it started? POST /sdcpp/v1/models/refresh, or restart it)" }
$loras = @((Call 'GET' '/sdapi/v1/loras' $null) | ForEach-Object { $_.path })
if ($loras -notcontains $Lora) { Fail "the server doesn't list the LoRA $Lora (it has: $(if ($loras.Count) { $loras -join ', ' } else { 'none' })). Put it in models\loras (see this script's first lines)." }
$id = (Call 'POST' '/sdcpp/v1/img_gen' $request).id
if (-not $id) { Fail 'the server gave no job for the picture' }
$finished = $false
try {
  $said = ''
  while ($true) {
    $job = Call 'GET' "/sdcpp/v1/jobs/$id" $null
    if ($job.status -in 'completed', 'failed', 'cancelled') { $finished = $true; break }
    $now = Stage $job
    if ($now -ne $said) { '  {0,6:N1} s  {1}' -f $clock.Elapsed.TotalSeconds, $now; $said = $now }
    Start-Sleep -Milliseconds 500
  }
} finally {
  # Ctrl-C, or a failed poll: don't leave the job drawing on the server. A plain .NET request, as cmdlets can
  # refuse to run while PowerShell is stopping the script.
  if (-not $finished) {
    try {
      $cancel = [Net.WebRequest]::Create("$Server/sdcpp/v1/jobs/$id/cancel")
      $cancel.Method = 'POST'
      $cancel.ContentLength = 0
      $cancel.Timeout = 5000
      if ($headers.Authorization) { $cancel.Headers.Add('Authorization', $headers.Authorization) }
      $cancel.GetResponse().Close()
      [Console]::WriteLine("${name}: cancelled the job on the server")
    } catch { [Console]::WriteLine("${name}: couldn't cancel the job on the server ($($_.Exception.Message))") }
  }
}
if ($job.status -eq 'failed') { Fail "the server couldn't draw it: $(if ($job.error.message) { $job.error.message } else { 'no reason given' })" }
if ($job.status -eq 'cancelled') { Fail 'the job was cancelled on the server' }
$image = $job.result.images[0].b64_json
if (-not $image) { Fail 'the server sent no picture' }
[IO.File]::WriteAllBytes($Out, [Convert]::FromBase64String($image))
'  {0,6:N1} s  done: {1}' -f $clock.Elapsed.TotalSeconds, $Out
if ($Open) { Start-Process $Out }
