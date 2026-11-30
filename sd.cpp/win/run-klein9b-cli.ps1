# Draws a picture with FLUX.2 klein 9B on the running sd-server (start-sd-cpp.ps1), over its job API the way hearth
# does: the request names sd-server's flux2-klein-9b recipe and the files, then the job is polled until it's done.
#   .\run-klein9b-cli.ps1                                 the prompt below, seed 42, 1024x768
#   .\run-klein9b-cli.ps1 -Prompt "..." -Seed 7 -Shape portrait -Open
#   .\run-klein9b-cli.ps1 -Prompt "..." -Lora my-lora.safetensors -LoraStrength 0.8      with a LoRA (below)
#   .\run-klein9b-cli.ps1 -Server http://<machine>:1234   another machine's sd-server (its key: -KeyFile)
# It draws from a prompt only (no -In). The picture goes to out\klein9b-<date>-<time>-seed<N>.png next to this script,
# unless -Out says otherwise. The same prompt, seed, shape, LoRA and model draw the same picture again. Ctrl-C cancels
# the job on the server. The server switches to klein 9B for it (a load the first time), and keeps it until the idle
# unload.
# -Lora NAME adds a LoRA from the server's models\loras, NAME as GET /sdapi/v1/loras lists it (my-lora.safetensors),
# at -LoraStrength (0 to 2, default 1). It must be made for FLUX.2 klein 9B or klein Base 9B: one for klein 4B,
# FLUX.3 or FLUX.1 won't fit. Put a LoRA's trigger words, if its card names any, in the prompt. The server lists a
# LoRA as soon as it's in the folder, and the script checks it's there before sending anything (it names the ones
# the server has if not).
# Needs on the server, which the setup doesn't fetch (then restart it, or POST /sdcpp/v1/models/refresh):
#   models\diffusion_models\flux-2-klein-9b-Q6_K.gguf (7.87 GB, SHA-256 6405d601...) from
#     https://huggingface.co/unsloth/FLUX.2-klein-9B-GGUF
#   models\text_encoders\Qwen3-8B-Q8_0.gguf (8.71 GB, SHA-256 0cfbf745...) from
#     https://huggingface.co/unsloth/Qwen3-8B-GGUF
#   models\vae\flux2-vae.safetensors, klein 4B's FLUX.2 VAE (setup-sd-cpp.ps1 -Models klein)
# FLUX.2 klein 9B is under BFL's FLUX Non-Commercial License (the 4B is Apache 2.0): for trying it by hand, and
# hearth doesn't use it.
param(
  [string]$Prompt = 'Draw a picture of a football player flexing above an opponent who is lying face down on the football field, in a large stadium setting with a full crowd.',
  [long]$Seed = 42,                    # below 0: a random one
  [ValidateSet('landscape', 'square', 'portrait')][string]$Shape = 'landscape',
  [int]$Steps = 0,                     # 0: the recipe's own (klein 9B: 4)
  [string]$Out = '',
  [string]$Server = 'http://127.0.0.1:1234',
  [string]$KeyFile = (Join-Path $PSScriptRoot 'api-key.txt'),
  [switch]$Open,
  [string]$Lora = '',                  # a LoRA in the server's models\loras, as it lists it (above)
  [ValidateRange(0.0, 2.0)][double]$LoraStrength = 1.0
)

# The model: sd-server's recipe and the files' ids under models\ (see the first lines for where they come from).
$name = 'klein9b'
$label = 'FLUX.2 klein 9B'
$model = @{
  recipe = 'flux2-klein-9b'
  models = @{
    diffusion_model = 'diffusion_models/flux-2-klein-9b-Q6_K.gguf'
    llm             = 'text_encoders/Qwen3-8B-Q8_0.gguf'
    vae             = 'vae/flux2-vae.safetensors'
  }
}

$ErrorActionPreference = 'Stop'
$Server = $Server.TrimEnd('/')
$size = @{ landscape = 1024, 768; square = 1024, 1024; portrait = 768, 1024 }[$Shape]
if ($Seed -lt 0) { $Seed = Get-Random -Minimum 0 -Maximum 2147483647 }
if (-not $Out) { $Out = Join-Path $PSScriptRoot ("out\{0}-{1:yyyyMMdd-HHmmss}-seed{2}.png" -f $name, (Get-Date), $Seed) }
$Out = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path (Split-Path $Out) | Out-Null

function Fail([string]$why) { Write-Host "${name}: $why" -ForegroundColor Red; exit 1 }
if ($PSBoundParameters.ContainsKey('LoraStrength') -and -not $Lora) { Fail '-LoraStrength needs -Lora' }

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

# Invoke-RestMethod, with the server's own words when it refuses. The body goes as UTF-8 bytes: an early test
# in Windows PowerShell 5.1 hung on img_gen, and as bytes it works.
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
    if ($err.code -eq 'invalid_model_config') { Fail "the server doesn't have $label ($($err.error)). See this script's first lines." }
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
}
if ($Steps -gt 0) { $request.sample_params = @{ sample_steps = $Steps } }
if ($Lora) { $request.lora = @(@{ path = $Lora; multiplier = $LoraStrength }) }

"$label on $Server$via, $($size[0])x$($size[1]), seed $Seed$(if ($Steps -gt 0) { ", $Steps steps" })$(if ($Lora) { ", LoRA $Lora x$LoraStrength" })"
"  $Prompt"
$clock = [Diagnostics.Stopwatch]::StartNew()
# The recipe and every file first, as hearth checks them: sd-server master-1154 refuses a request naming a file it
# lacks, then answers nothing more until it's restarted.
if (-not (@((Call 'GET' '/sdcpp/v1/recipes' $null).recipes) | Where-Object { $_.id -eq $model.recipe })) {
  Fail "the server has no recipe $($model.recipe) (an older sd.cpp? setup-sd-cpp.ps1 updates it)"
}
$have = @((Call 'GET' '/sdcpp/v1/model-files' $null).files | ForEach-Object { $_.id })
$missing = @($model.models.Values | Where-Object { $have -notcontains $_ })
if ($missing) { Fail "the server doesn't list $($missing -join ', ') (see this script's first lines; added since it started? POST /sdcpp/v1/models/refresh, or restart it)" }
if ($Lora) {
  $loras = @((Call 'GET' '/sdapi/v1/loras' $null) | ForEach-Object { $_.path })
  if ($loras -notcontains $Lora) { Fail "the server doesn't list the LoRA $Lora (it has: $(if ($loras.Count) { $loras -join ', ' } else { 'none' })). Put it in models\loras on the server." }
}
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
