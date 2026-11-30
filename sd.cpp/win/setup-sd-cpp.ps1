# Sets up stable-diffusion.cpp's sd-server on Windows, the image server hearth draws pictures through, in C:\sd
# (or -Root). Safe to run again: each step checks first and does only what's missing or out of date.
#   .\setup-sd-cpp.ps1                         folders, the latest sd.cpp build, the scripts, a key, a firewall rule
#   .\setup-sd-cpp.ps1 -Models kroma,klein     the same, plus the models (about 24 GB; flux3 too; all: ~30 GB)
#   .\setup-sd-cpp.ps1 -Backend cuda12,vulkan  these builds, side by side (cuda12, vulkan, rocm or cpu)
#   .\setup-sd-cpp.ps1 -Release master-1154-3d0df00    a given release instead of the latest
#   .\setup-sd-cpp.ps1 -Models all -Verify     also check every model file's SHA-256 (slow: reads every byte)
# Run it from this folder (a hearth checkout's sd.cpp\win) in an admin PowerShell, Windows PowerShell 5.1 or
# PowerShell 7. Where scripts are blocked: powershell -ExecutionPolicy Bypass -File .\setup-sd-cpp.ps1 ...
#
# 1. Folders: models\{diffusion_models,text_encoders,vae} (sd-server's --model-dir wants these), out, dl.
# 2. sd.cpp's Windows builds from GitHub, a folder each: bin-cuda12, bin-vulkan, bin-rocm, bin-cpu. A new install
#    gets CUDA when NVIDIA's driver is there, else Vulkan (any GPU vendor); -Backend adds others, and every run
#    brings each installed build to the same release (-Release, else the latest), so they never drift apart.
#    start-sd-cpp.ps1 runs one of them (CUDA if installed; -Backend for another). Downloads are checked against
#    GitHub's SHA-256, and a replaced build is kept as bin-<backend>.prev. A running sd-server or sd-cli holds its
#    build's files, so the script stops and asks for that first (stop-sd-cpp.ps1). The old layout's one build, in
#    bin, moves to bin-<its backend>. To remove a build, delete its folder.
# 3. serve.cmd, the *-sd-cpp.ps1 scripts and the run-*-cli.ps1 scripts (klein, kroma, flux3) from this folder, when
#    they differ (the old copy is kept, dated).
# 4. api-key.txt: a new random key when there's none. It's never printed: copy it into hearth's settings.
# 5. A firewall rule, sd-server: TCP 1234 in, on Private networks (an admin shell only).
# 6. With -Models, the model files from Hugging Face, each checked against its SHA-256 once downloaded. A file
#    already there with the right size is kept (one with the wrong size is reported, never replaced), and a
#    download that stopped resumes where it was.
param(
  [string]$Root = 'C:\sd',
  [string[]]$Backend = @(),
  [string]$Release = 'latest',
  [string[]]$Models = @(),
  [switch]$Verify
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Windows PowerShell's progress bar slows its web calls down a lot
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# The models, by set: where each goes under models\, its size and SHA-256 (Hugging Face's own), and its source.
# A file that changes upstream fails the check, and the error says so.
$catalog = [ordered]@{
  # Kroma (Krea 2 turbo, a Krea 2 fine-tune: the Krea 2 Community License allows commercial use under a revenue
  # cap and asks whoever deploys it to filter or review what's drawn), with Qwen3-VL-4B (Apache 2.0) as its text
  # encoder and the Wan 2.1 VAE (Apache 2.0). sd-server's recipe: krea2-turbo. serve.cmd starts on it.
  kroma = @(
    @{ File = 'diffusion_models\kroma-v0.3.1-turbo-opd-Q6_K.gguf'; Size = 10519171712
       Sha256 = 'b23a9beb218bd680787119277c1edb2f25c735a0d5d1b657ab41c63eb83e1409'
       Url = 'https://huggingface.co/ZeroWw/krea2-kroma-q6k-cpu/resolve/main/kroma-v0.3.1-turbo-opd-Q6_K.gguf' }
    @{ File = 'text_encoders\Qwen3VL-4B-Instruct-Q8_0.gguf'; Size = 4280406144
       Sha256 = '054721f478bc5fa6beffb7f38eae575d45298f88cbb8d2f83ef675a727863eb1'
       Url = 'https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q8_0.gguf' }
    @{ File = 'vae\wan_2.1_vae.safetensors'; Size = 253815318
       Sha256 = '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b'
       Url = 'https://huggingface.co/ZeroWw/krea2-kroma-q6k-cpu/resolve/main/wan_2.1_vae.safetensors' }
  )
  # FLUX.2 klein 4B (Apache 2.0), with Qwen3-4B (Apache 2.0) as its text encoder and the FLUX.2 VAE (Apache 2.0).
  # sd-server's recipe: flux2-klein-4b.
  klein = @(
    @{ File = 'diffusion_models\flux-2-klein-4b-Q8_0.gguf'; Size = 4300629440
       Sha256 = '0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28'
       Url = 'https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/resolve/main/flux-2-klein-4b-Q8_0.gguf' }
    @{ File = 'text_encoders\Qwen3-4B-Q8_0.gguf'; Size = 4280405792
       Sha256 = 'eed555233267a33c7e8ee31682762cc7751b3f6d224039086e0e846f05fffa5d'
       Url = 'https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q8_0.gguf' }
    @{ File = 'vae\flux2-vae.safetensors'; Size = 336211292
       Sha256 = '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3'
       Url = 'https://huggingface.co/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors' }
  )
  # FLUX.3 Image Klein (unsloth's Q8_0 GGUF; the FLUX Kommunity License: free, with commercial use of what's drawn
  # under a revenue cap, and filters or a review of what's drawn asked of whoever offers it). It draws and changes
  # pictures, and shares Kroma's text encoder and klein's VAE, so with those it adds only its 6.1 GB. sd-server's
  # recipe: flux3-klein.
  flux3 = @(
    @{ File = 'diffusion_models\flux-3-image-klein-Q8_0.gguf'; Size = 6092755872
       Sha256 = 'af562de40a975439a0f55340221bf48c951e2fc5ad0e11df0bdd73c8091eefcf'
       Url = 'https://huggingface.co/unsloth/flux-3-image-klein-GGUF/resolve/main/flux-3-image-klein-Q8_0.gguf' }
    @{ File = 'text_encoders\Qwen3VL-4B-Instruct-Q8_0.gguf'; Size = 4280406144
       Sha256 = '054721f478bc5fa6beffb7f38eae575d45298f88cbb8d2f83ef675a727863eb1'
       Url = 'https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q8_0.gguf' }
    @{ File = 'vae\flux2-vae.safetensors'; Size = 336211292
       Sha256 = '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3'
       Url = 'https://huggingface.co/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors' }
  )
}

function Say([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Same-Path([string]$A, [string]$B) {
  [IO.Path]::GetFullPath($A).TrimEnd('\') -eq [IO.Path]::GetFullPath($B).TrimEnd('\')
}

# Downloads to <Dest>.part (resuming one an earlier run left), checks the size and SHA-256, then renames it.
function Get-Download([string]$Url, [string]$Dest, [long]$Size, [string]$Sha256) {
  $part = "$Dest.part"
  $have = if (Test-Path $part) { (Get-Item $part).Length } else { 0 }
  if ($have -gt $Size) { Remove-Item -Force $part; $have = 0 }
  if ($have -lt $Size) {
    if ($have -gt 0) { Say ('  resuming at {0:N2} of {1:N2} GB' -f ($have / 1GB), ($Size / 1GB)) }
    # curl.exe ships with Windows 10 1803 and later. --continue-at - picks up from the .part's size.
    & curl.exe --location --fail --retry 5 --retry-delay 5 --continue-at - --progress-bar --output $part $Url
    if ($LASTEXITCODE -ne 0) { throw "download failed (curl exit $LASTEXITCODE): $Url. Run again to resume it." }
  }
  $got = (Get-Item $part).Length
  if ($got -ne $Size) { Remove-Item -Force $part; throw "$Url gave $got bytes, expected $Size (removed the partial file; run again)" }
  if ($Sha256) {
    Say '  checking its SHA-256...'
    $hash = (Get-FileHash -Algorithm SHA256 $part).Hash
    if ($hash -ne $Sha256) {
      Remove-Item -Force $part
      throw "SHA-256 mismatch for ${Url}: got $hash, expected $Sha256 (removed it). Has the file changed upstream?"
    }
  }
  Move-Item -Force $part $Dest
}

# The build in a folder: its backend (each build brings its own GPU library; the ROCm build links ggml in, so its
# HIP runtime gives it away) and commit, or $null when there's no sd-server.exe.
function Get-Build([string]$Dir) {
  if (-not (Test-Path "$Dir\sd-server.exe")) { return $null }
  $backend = 'cpu'
  if (Test-Path "$Dir\ggml-cuda.dll") { $backend = 'cuda12' }
  elseif (Test-Path "$Dir\ggml-vulkan.dll") { $backend = 'vulkan' }
  elseif (Get-ChildItem "$Dir\amdhip64*.dll" -ErrorAction SilentlyContinue) { $backend = 'rocm' }
  # sd-cli --version says "stable-diffusion.cpp version master-1154-3d0df00, commit 3d0df00"; release tags end in
  # the commit. (Windows PowerShell turns a native program's redirected stderr into errors, so not with 'Stop'.)
  $ErrorActionPreference = 'Continue'
  $version = if (Test-Path "$Dir\sd-cli.exe") { & "$Dir\sd-cli.exe" --version 2>&1 | Out-String } else { '' }
  $ErrorActionPreference = 'Stop'
  [pscustomobject]@{ Backend = $backend; Commit = $(if ($version -match 'commit ([0-9a-f]+)') { $Matches[1] } else { '' }) }
}

# Anything running from a build's folder holds its files; one with no readable path is counted as running from
# it, to be safe.
function Assert-NotRunning([string]$Dir) {
  $running = @(Get-CimInstance Win32_Process -Filter "Name = 'sd-server.exe' OR Name = 'sd-cli.exe'" |
    Where-Object { -not $_.ExecutablePath -or $_.ExecutablePath.StartsWith("$Dir\", [StringComparison]::OrdinalIgnoreCase) })
  if ($running) {
    throw "sd-server or sd-cli is running from $Dir (pid $(($running | ForEach-Object { $_.ProcessId }) -join ', ')). Stop it first ($Root\stop-sd-cpp.ps1), then run this again."
  }
}

$modelDir = Join-Path $Root 'models'
$dl = Join-Path $Root 'dl'
$keyFile = Join-Path $Root 'api-key.txt'

# -Models kroma,klein reaches the script as one string through powershell -File, so split on commas as well.
$sets = @($Models | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
if ($sets -contains 'all') { $sets = @($catalog.Keys) }
foreach ($s in $sets) { if (-not $catalog.Contains($s)) { throw "no model set '$s' (there are: $(@($catalog.Keys) -join ', '), all)" } }
$sets = @($sets | Select-Object -Unique)
# -Backend cuda12,vulkan arrives the same way. The order here is the order start-sd-cpp.ps1 prefers them in.
$backends = @('cuda12', 'vulkan', 'rocm', 'cpu')
$asked = @($Backend | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
foreach ($b in $asked) { if ($backends -notcontains $b) { throw "no backend '$b' (there are: $($backends -join ', '))" } }

Step "1. Folders in $Root"
$made = @()
foreach ($d in @($Root, $modelDir, "$modelDir\diffusion_models", "$modelDir\text_encoders", "$modelDir\vae", "$Root\out", $dl)) {
  if (-not (Test-Path $d)) { New-Item -ItemType Directory $d | Out-Null; $made += $d }
}
Say $(if ($made) { "  created $($made -join ', ')" } else { '  all there' })

Step '2. stable-diffusion.cpp'
# The old layout kept one build in bin: it moves to bin-<backend>, named by what's in it.
$legacy = Join-Path $Root 'bin'
$old = Get-Build $legacy
if ($old) {
  $to = Join-Path $Root "bin-$($old.Backend)"
  if (Test-Path $to) {
    Write-Warning "$legacy (the old layout) holds a $($old.Backend) build, and $to is there too: left alone. Delete $legacy when it's not needed."
  } else {
    Assert-NotRunning $legacy
    Move-Item $legacy $to
    Say "  moved $legacy (the old layout's one build) to $to"
  }
}
if (Test-Path (Join-Path $Root 'bin.prev')) { Say "  $Root\bin.prev is the old layout's previous build: delete it when it's not needed" }
$installed = @{}
foreach ($b in $backends) {
  $g = Get-Build (Join-Path $Root "bin-$b")
  if ($g) { $installed[$b] = $g; Say "  installed: $b, commit $(if ($g.Commit) { $g.Commit } else { 'unknown' })" }
}
# Every build installed stays and is kept on the same release, plus any -Backend asks for.
$want = @($backends | Where-Object { $asked -contains $_ -or $installed.ContainsKey($_) })
if (-not $want) {
  $want = @(if (Test-Path "$env:SystemRoot\System32\nvcuda.dll") { 'cuda12' } else { 'vulkan' })
  Say "  a new install: $($want[0])$(if ($want[0] -eq 'cuda12') { ", as NVIDIA's driver is here" } else { ', which works with any GPU vendor' }) (-Backend for others)"
}
$api = 'https://api.github.com/repos/leejet/stable-diffusion.cpp/releases/' + $(if ($Release -eq 'latest') { 'latest' } else { "tags/$Release" })
$rel = Invoke-RestMethod -Uri $api -Headers @{ 'User-Agent' = 'hearth-sd-cpp-setup' }
$tag = $rel.tag_name
$commit = ($tag -split '-')[-1]
Say "  wanted:    $tag, $($want -join ' and ')"

# What each build needs, worked out (and everything running checked) before anything is downloaded.
$todo = @()
foreach ($b in $want) {
  $h = $installed[$b]
  if ($h -and $h.Commit -and ($commit.StartsWith($h.Commit) -or $h.Commit.StartsWith($commit))) { Say "  ${b}: up to date"; continue }
  $pattern = @{ vulkan = 'vulkan'; cuda12 = 'cuda12'; rocm = 'rocm-[0-9.]+'; cpu = 'cpu' }[$b]
  $assets = @($rel.assets | Where-Object { $_.name -match "^sd-.+-bin-win-$pattern-x64\.zip$" } | Select-Object -First 1)
  if (-not $assets) { throw "release $tag has no Windows $b build. Its files: $(($rel.assets | ForEach-Object { $_.name }) -join ', ')" }
  if ($b -eq 'cuda12') {
    # The CUDA build needs NVIDIA's runtime and cuBLAS beside it (~560 MB, the same for every release).
    $runtime = @($rel.assets | Where-Object { $_.name -match '^cudart-.+-win-cu12-x64\.zip$' } | Select-Object -First 1)
    if ($runtime) { $assets += $runtime } else { Write-Warning "release $tag has no CUDA runtime zip: sd-server will need cudart64_12.dll and cuBLAS from a CUDA 12 install" }
  }
  $dir = Join-Path $Root "bin-$b"
  if (Test-Path $dir) { Assert-NotRunning $dir }
  $todo += [pscustomobject]@{ Backend = $b; Dir = $dir; Assets = $assets }
}
foreach ($t in $todo) {
  foreach ($a in $t.Assets) {
    $zip = Join-Path $dl $a.name
    $sha = if ($a.digest -match '^sha256:([0-9a-f]{64})$') { $Matches[1] } else { '' }
    if ((Test-Path $zip) -and (Get-Item $zip).Length -eq $a.size -and (-not $sha -or (Get-FileHash -Algorithm SHA256 $zip).Hash -eq $sha)) {
      Say "  $($a.name): downloaded already"
    } else {
      if (Test-Path $zip) { Remove-Item -Force $zip }
      Say ('  downloading {0} ({1:N0} MB)' -f $a.name, ($a.size / 1MB))
      Get-Download $a.browser_download_url $zip $a.size $sha
    }
  }
  # Unpack into a fresh folder, then swap it in, keeping the old build as bin-<backend>.prev.
  $stage = Join-Path $dl "bin-$commit-$($t.Backend)"
  if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
  New-Item -ItemType Directory $stage | Out-Null
  foreach ($a in $t.Assets) {
    $zip = Join-Path $dl $a.name
    if (Get-Command tar.exe -ErrorAction SilentlyContinue) {
      & tar.exe -xf $zip -C $stage
      if ($LASTEXITCODE -ne 0) { throw "couldn't unpack $zip (tar exit $LASTEXITCODE)" }
    } else {
      Expand-Archive -Path $zip -DestinationPath $stage -Force
    }
  }
  if (-not (Test-Path "$stage\sd-server.exe")) { throw "no sd-server.exe at the top of $($t.Assets[0].name): has the release's layout changed?" }
  $prev = "$($t.Dir).prev"
  if (Test-Path $t.Dir) {
    if (Test-Path $prev) { Remove-Item -Recurse -Force $prev }
    Move-Item $t.Dir $prev
  }
  Move-Item $stage $t.Dir
  Remove-Item -Force (Join-Path $dl $t.Assets[0].name)   # the build; the CUDA runtime's zip is kept for next time
  Say "  installed $tag ($($t.Backend)) in $($t.Dir)$(if (Test-Path $prev) { "; the previous build is in $prev" })"
}
if ($want -contains 'vulkan' -and -not (Test-Path "$env:SystemRoot\System32\vulkan-1.dll")) {
  Write-Warning 'no Vulkan runtime (vulkan-1.dll): install the GPU driver, which brings it, before starting the server'
}
if ($want -contains 'cuda12' -and -not (Test-Path "$env:SystemRoot\System32\nvcuda.dll")) {
  Write-Warning 'no NVIDIA driver (nvcuda.dll): install it before starting the server'
}

Step '3. Scripts'
if (Same-Path $PSScriptRoot $Root) {
  Say "  running from $Root itself: nothing to copy"
} else {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  foreach ($s in 'serve.cmd', 'start-sd-cpp.ps1', 'stop-sd-cpp.ps1', 'logs-sd-cpp.ps1', 'status-sd-cpp.ps1', 'run-klein-cli.ps1', 'run-kroma-cli.ps1', 'run-flux3-cli.ps1', 'run-kroma-edit-cli.ps1', 'run-klein9b-cli.ps1') {
    $src = Join-Path $PSScriptRoot $s
    $dst = Join-Path $Root $s
    if (-not (Test-Path $src)) { throw "$src is missing: run this from the sd.cpp\win folder of a hearth checkout" }
    if (-not (Test-Path $dst)) { Copy-Item $src $dst; Say "  ${s}: added" }
    elseif ((Get-FileHash $src).Hash -eq (Get-FileHash $dst).Hash) { Say "  ${s}: unchanged" }
    else { Copy-Item $dst "$dst.$stamp.bak"; Copy-Item -Force $src $dst; Say "  ${s}: updated (the old one is $s.$stamp.bak)" }
  }
}

Step '4. API key'
if (Test-Path $keyFile) {
  if (([string](Get-Content -Raw $keyFile)).Trim()) { Say "  $keyFile is there (kept)" }
  else { Write-Warning "$keyFile is empty. Delete it and run this again for a new key." }
} else {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  [IO.File]::WriteAllText($keyFile, (-join ($bytes | ForEach-Object { $_.ToString('x2') })))
  Say "  created $keyFile, a new random key (not shown here). hearth needs it: HEARTH_DRAWING_API_KEY, or the chart's drawing.apiKeySecret."
}

Step '5. Firewall'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (Get-NetFirewallRule -DisplayName 'sd-server' -ErrorAction SilentlyContinue) {
  Say '  rule sd-server is there (kept)'
} elseif ($isAdmin) {
  New-NetFirewallRule -DisplayName 'sd-server' -Direction Inbound -Protocol TCP -LocalPort 1234 -Action Allow -Profile Private | Out-Null
  Say '  added rule sd-server: TCP 1234 in, on Private networks (Windows must count this network as Private)'
} else {
  Write-Warning ("not an admin shell, so no firewall rule; other machines can't reach the server. As an admin: " +
    'New-NetFirewallRule -DisplayName sd-server -Direction Inbound -Protocol TCP -LocalPort 1234 -Action Allow -Profile Private')
}

Step '6. Models'
$problems = @()
if (-not $sets) {
  Say "  none asked for (-Models kroma, klein, flux3 or all)"
} else {
  $todo = @()
  # Sets share files (FLUX.3 uses Kroma's text encoder and klein's VAE): each file once.
  $seen = @{}
  foreach ($s in $sets) {
    foreach ($m in $catalog[$s]) {
      if ($seen.ContainsKey($m.File)) { continue }
      $seen[$m.File] = $true
      $dest = Join-Path $modelDir $m.File
      if (-not (Test-Path $dest)) { $todo += $m; continue }
      $length = (Get-Item $dest).Length
      if ($length -ne $m.Size) {
        $problems += "$($m.File) is $length bytes, not $($m.Size): left alone. Move it away and run this again to download it."
        continue
      }
      if ($Verify) {
        Say "  $($m.File): checking its SHA-256..."
        if ((Get-FileHash -Algorithm SHA256 $dest).Hash -ne $m.Sha256) {
          $problems += "$($m.File) has the right size but not the right SHA-256: left alone. Move it away and run this again."
          continue
        }
        Say "  $($m.File): there, SHA-256 matches"
      } else {
        Say "  $($m.File): there"
      }
    }
  }
  if ($todo) {
    $need = 0
    foreach ($m in $todo) {
      $part = (Join-Path $modelDir $m.File) + '.part'
      $need += $m.Size - $(if (Test-Path $part) { [Math]::Min((Get-Item $part).Length, $m.Size) } else { 0 })
    }
    $drive = Get-PSDrive -Name ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Root)).Substring(0, 1))
    if ($need + 1GB -gt $drive.Free) {
      throw ('the downloads need {0:N1} GB and drive {1}: has {2:N1} GB free' -f ($need / 1GB), $drive.Name, ($drive.Free / 1GB))
    }
    foreach ($m in $todo) {
      Say ('  {0}: downloading {1:N2} GB from {2}' -f $m.File, ($m.Size / 1GB), $m.Url)
      Get-Download $m.Url (Join-Path $modelDir $m.File) $m.Size $m.Sha256
      Say "  $($m.File): done, SHA-256 matches"
    }
  }
}

Step 'Done'
if (@($catalog['kroma'] | Where-Object { -not (Test-Path (Join-Path $modelDir $_.File)) })) {
  Write-Warning "serve.cmd starts sd-server on Kroma, and Kroma's files aren't all here: get them with -Models kroma, or change the start model in serve.cmd."
}
$builds = @($backends | Where-Object { Test-Path (Join-Path $Root "bin-$_\sd-server.exe") })
$others = @($builds | Select-Object -Skip 1)
Say "  start the server:  $Root\start-sd-cpp.ps1   (the $($builds[0]) build$(if ($others) { "; -Backend $($others -join ' or ') for another" }); then status-sd-cpp.ps1, logs-sd-cpp.ps1, stop-sd-cpp.ps1)"
Say "  draw a test picture: $Root\run-klein-cli.ps1, run-kroma-cli.ps1 or run-flux3-cli.ps1   (into $Root\out)"
Say "  hearth's settings: HEARTH_DRAWING_URL=http://<this machine>:1234, and the key in $keyFile"
if ($problems) { foreach ($p in $problems) { Write-Warning $p }; exit 2 }
exit 0
