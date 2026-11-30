#!/usr/bin/env bash
# Sets up stable-diffusion.cpp's sd-server on Linux, the image server hearth draws pictures through. It asks where
# (default ~/src/other/sd.cpp). Safe to run again: each step checks first and does only what's missing or out of date.
#   ./setup-sd-cpp.sh                          asks where; then folders, sd.cpp, the scripts and a key
#   ./setup-sd-cpp.sh --models kroma,klein     the same, plus the models (about 24 GB; flux3 too; all: ~30 GB)
#   ./setup-sd-cpp.sh --dir ~/sd.cpp           no question: set up there
#   ./setup-sd-cpp.sh --backend cpu            vulkan (a new install's default, any GPU vendor), rocm or cpu
#   ./setup-sd-cpp.sh --build                  build from source even when the release's own build runs here
#   ./setup-sd-cpp.sh --release master-1154-3d0df00    a given release instead of the latest
#   ./setup-sd-cpp.sh --models all --verify    also check every model file's SHA-256 (slow: reads every byte)
#   ./setup-sd-cpp.sh --yes                    don't ask: the default folder (or --dir), even one holding other files
#
# 1. Folders: models/{diffusion_models,text_encoders,vae} (sd-server's --model-dir wants these), out, dl, releases.
# 2. sd.cpp, when the release or the backend differs from what bin points at. The release's Linux build is tried
#    first (checked against GitHub's SHA-256); it's built on a recent Ubuntu, and where it can't run (an older
#    glibc, as on Ubuntu 24.04) the same release is built from source (git, cmake, a C++ compiler and, for Vulkan,
#    libvulkan-dev, glslc and spirv-headers). Each build goes in releases/<tag>-<backend>, and bin is a symlink to the current
#    one; the one before is kept. A running server carries on with the old build until it's restarted.
# 3. serve.sh, the *-sd-cpp.sh scripts and the run-*-cli.sh scripts (klein, kroma, flux3) from this folder, when they differ
#    (the old copy is kept, dated).
# 4. api-key.txt: a new random key when there's none (readable by you only). It's never printed.
# 5. With --models, the model files from Hugging Face, each checked against its SHA-256 once downloaded. A file
#    already there with the right size is kept (one with the wrong size is reported, never replaced), one left in
#    models/ by an older flat layout is moved into its folder, and a download that stopped resumes where it was.
# Nothing here needs root; it says what to install when something is missing.
set -euo pipefail

repo=leejet/stable-diffusion.cpp
default_dir=$HOME/src/other/sd.cpp
here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
scripts=(serve.sh start-sd-cpp.sh stop-sd-cpp.sh logs-sd-cpp.sh status-sd-cpp.sh run-klein-cli.sh run-kroma-cli.sh run-flux3-cli.sh run-kroma-edit-cli.sh run-klein9b-cli.sh)

# The models, by set: where each goes under models/, its size and SHA-256 (Hugging Face's own), and its source.
# Kroma: Krea 2 turbo, a Krea 2 fine-tune (the Krea 2 Community License allows commercial use under a revenue cap and
# asks whoever deploys it to filter or review what's drawn), with Qwen3-VL-4B and the Wan 2.1 VAE (both Apache 2.0);
# sd-server's recipe krea2-turbo. klein: FLUX.2 klein 4B, Qwen3-4B and the FLUX.2 VAE (all Apache 2.0); flux2-klein-4b.
# flux3: FLUX.3 Image Klein (unsloth's Q8_0; the FLUX Kommunity License: commercial use of what's drawn under a revenue
# cap, with filters or a review of what's drawn), which draws and changes pictures, with Kroma's text encoder and
# klein's VAE (so beside those it adds 6.1 GB); flux3-klein. A file in two sets is downloaded once.
catalog=(
  'kroma|diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf|10519171712|b23a9beb218bd680787119277c1edb2f25c735a0d5d1b657ab41c63eb83e1409|https://huggingface.co/ZeroWw/krea2-kroma-q6k-cpu/resolve/main/kroma-v0.3.1-turbo-opd-Q6_K.gguf'
  'kroma|text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf|4280406144|054721f478bc5fa6beffb7f38eae575d45298f88cbb8d2f83ef675a727863eb1|https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q8_0.gguf'
  'kroma|vae/wan_2.1_vae.safetensors|253815318|2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b|https://huggingface.co/ZeroWw/krea2-kroma-q6k-cpu/resolve/main/wan_2.1_vae.safetensors'
  'klein|diffusion_models/flux-2-klein-4b-Q8_0.gguf|4300629440|0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28|https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/resolve/main/flux-2-klein-4b-Q8_0.gguf'
  'klein|text_encoders/Qwen3-4B-Q8_0.gguf|4280405792|eed555233267a33c7e8ee31682762cc7751b3f6d224039086e0e846f05fffa5d|https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q8_0.gguf'
  'klein|vae/flux2-vae.safetensors|336211292|868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3|https://huggingface.co/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors'
  'flux3|diffusion_models/flux-3-image-klein-Q8_0.gguf|6092755872|af562de40a975439a0f55340221bf48c951e2fc5ad0e11df0bdd73c8091eefcf|https://huggingface.co/unsloth/flux-3-image-klein-GGUF/resolve/main/flux-3-image-klein-Q8_0.gguf'
  'flux3|text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf|4280406144|054721f478bc5fa6beffb7f38eae575d45298f88cbb8d2f83ef675a727863eb1|https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q8_0.gguf'
  'flux3|vae/flux2-vae.safetensors|336211292|868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3|https://huggingface.co/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors'
)

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
gb() { awk -v b="$1" 'BEGIN { printf "%.2f", b / 1073741824 }'; }
usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "$0"; }

dir='' backend='' release=latest models='' verify=0 build=0 yes=0
while [ $# -gt 0 ]; do
  case $1 in
    --dir|--backend|--release|--models)
      [ $# -ge 2 ] || die "$1 needs a value"
      case $1 in --dir) dir=$2 ;; --backend) backend=$2 ;; --release) release=$2 ;; --models) models=$2 ;; esac
      shift 2 ;;
    --verify) verify=1; shift ;;
    --build) build=1; shift ;;
    --yes|-y) yes=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option $1 (--help lists them)" ;;
  esac
done
case $backend in ''|vulkan|rocm|cpu) ;; *) die "--backend is vulkan, rocm or cpu, not $backend" ;; esac

for tool in curl unzip sha256sum python3; do
  command -v "$tool" >/dev/null || die "$tool is missing (sudo apt install $tool)"
done
[ "$(uname -m)" = x86_64 ] || die "sd.cpp's Linux builds are for x86_64; this is $(uname -m)"

# Which model sets.
sets=()
for s in ${models//,/ }; do
  case $s in
    all) sets=(kroma klein flux3) ;;
    kroma|klein|flux3) [[ " ${sets[*]-} " == *" $s "* ]] || sets+=("$s") ;;
    *) die "no model set '$s' (there are: kroma, klein, flux3, all)" ;;
  esac
done

# Where: asked, unless --dir or --yes says.
if [ -z "$dir" ]; then
  if [ $yes -eq 0 ] && [ -t 0 ]; then
    read -r -p "Set up sd.cpp where? [$default_dir] " dir
  fi
  dir=${dir:-$default_dir}
fi
dir=${dir/#\~/$HOME}
dir=$(realpath -m -- "$dir")
# A folder holding something this script doesn't make is used only when you say so.
others=()
if [ -d "$dir" ]; then
  while IFS= read -r -d '' entry; do
    case ${entry##*/} in
      models|out|dl|releases|bin|api-key.txt|sd-cpp.env|serve.sh|*-sd-cpp.sh|run-*-cli.sh|*.bak) ;;
      *) others+=("${entry##*/}") ;;
    esac
  done < <(find "$dir" -mindepth 1 -maxdepth 1 -print0)
fi
if [ ${#others[@]} -gt 0 ]; then
  say "$dir already holds other files: ${others[*]:0:8}$([ ${#others[@]} -gt 8 ] && echo ' ...')"
  if [ $yes -eq 0 ]; then
    [ -t 0 ] || die "not setting up in $dir without --yes"
    read -r -p "Set up sd.cpp there anyway? Nothing in it is deleted. [y/N] " ok
    [[ $ok == [yY]* ]] || die "stopped; nothing changed"
  fi
fi
[ -e "$dir/bin" ] && [ ! -L "$dir/bin" ] && die "$dir/bin is a folder, not this script's symlink: move it away first"

# Downloads to <dest>.part (resuming one an earlier run left), checks the size and SHA-256, then renames it.
download() {
  local url=$1 dest=$2 size=$3 sha=$4 part have
  part=$dest.part
  have=$(stat -c %s "$part" 2>/dev/null || echo 0)
  if [ "$have" -gt "$size" ]; then rm -f "$part"; have=0; fi
  if [ "$have" -lt "$size" ]; then
    [ "$have" -gt 0 ] && say "  resuming at $(gb "$have") of $(gb "$size") GB"
    curl --location --fail --retry 5 --retry-delay 5 --continue-at - --progress-bar --output "$part" "$url" ||
      die "download failed: $url. Run again to resume it."
  fi
  have=$(stat -c %s "$part")
  if [ "$have" -ne "$size" ]; then rm -f "$part"; die "$url gave $have bytes, expected $size (removed the partial file; run again)"; fi
  if [ -n "$sha" ]; then
    say '  checking its SHA-256...'
    local got
    got=$(sha256sum "$part" | cut -d' ' -f1)
    if [ "$got" != "$sha" ]; then rm -f "$part"; die "SHA-256 mismatch for $url: got $got, expected $sha (removed it). Has the file changed upstream?"; fi
  fi
  mv -f "$part" "$dest"
}

# Builds a release from source into $1 (a new folder): only the submodules sd-cli and sd-server need, no web UI.
build_from_source() {
  local into=$1 src=$dir/dl/src-$tag missing=() flags=() sha_full
  command -v git >/dev/null || missing+=(git)
  command -v cmake >/dev/null || missing+=(cmake)
  command -v c++ >/dev/null || missing+=(build-essential)
  case $want in
    vulkan)
      pkg-config --exists vulkan 2>/dev/null || [ -f /usr/include/vulkan/vulkan.h ] || missing+=(libvulkan-dev)
      command -v glslc >/dev/null || missing+=(glslc)
      # ggml's Vulkan backend finds SPIRV-Headers through CMake (a Vulkan SDK in $VULKAN_SDK has it too).
      [ -n "${VULKAN_SDK:-}" ] || pkg-config --exists SPIRV-Headers 2>/dev/null ||
        [ -f /usr/share/cmake/SPIRV-Headers/SPIRV-HeadersConfig.cmake ] || [ -f /usr/lib/cmake/SPIRV-Headers/SPIRV-HeadersConfig.cmake ] ||
        missing+=(spirv-headers)
      flags+=(-DSD_VULKAN=ON) ;;
    rocm)
      command -v hipconfig >/dev/null || die "the ROCm build needs ROCm installed (hipconfig not found)"
      flags+=(-DSD_HIPBLAS=ON) ;;
  esac
  [ ${#missing[@]} -eq 0 ] || die "building sd.cpp here needs: sudo apt install ${missing[*]}"
  sha_full=$(curl --fail --silent --location -H 'User-Agent: hearth-sd-cpp-setup' "https://api.github.com/repos/$repo/commits/$tag" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])') || die "couldn't look up $tag's commit"
  if [ "$(git -C "$src" rev-parse HEAD 2>/dev/null)" != "$sha_full" ]; then
    rm -rf "$src"
    say "  getting the source of $tag"
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "https://github.com/$repo.git" "$src"
    git -C "$src" submodule --quiet update --init --depth 1 ggml thirdparty/libwebp thirdparty/libwebm
  fi
  local gen=() log=$dir/dl/build-$tag-$want.log
  command -v ninja >/dev/null && gen=(-G Ninja)
  say "  building it ($want, $(nproc) threads; a few minutes). Log: $log"
  if ! { cmake -S "$src" -B "$src/build-$want" "${gen[@]}" -DCMAKE_BUILD_TYPE=Release -DSD_SERVER_BUILD_FRONTEND=OFF "${flags[@]}" &&
         cmake --build "$src/build-$want" --config Release -j "$(nproc)" --target sd-cli sd-server; } >"$log" 2>&1; then
    tail -n 30 "$log" >&2
    die "the build failed; the whole log is in $log"
  fi
  mkdir -p "$into"
  cp "$src/build-$want/bin/sd-cli" "$src/build-$want/bin/sd-server" "$into/"
  echo "built from source: $tag ($sha_full), $want" >"$into/BUILD-INFO"
}

step "1. Folders in $dir"
made=()
for d in "$dir" "$dir/models" "$dir/models/diffusion_models" "$dir/models/text_encoders" "$dir/models/vae" "$dir/out" "$dir/dl" "$dir/releases"; do
  if [ ! -d "$d" ]; then mkdir -p "$d"; made+=("${d#"$dir"/}"); fi
done
if [ ${#made[@]} -gt 0 ]; then say "  created ${made[*]}"; else say '  all there'; fi

step '2. stable-diffusion.cpp'
have_name='' runs=0
if [ -L "$dir/bin" ]; then
  have_name=$(basename "$(readlink "$dir/bin")")
  if "$dir/bin/sd-cli" --version >/dev/null 2>&1; then runs=1; say "  installed: $have_name"
  else say "  installed: $have_name, but it doesn't run here"; fi
fi
api=https://api.github.com/repos/$repo/releases/$([ "$release" = latest ] && echo latest || echo "tags/$release")
json=$(curl --fail --silent --show-error --location -H 'User-Agent: hearth-sd-cpp-setup' "$api") || die "couldn't read $api"
tag=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])' <<<"$json")
installed_backend=''
[ -z "$have_name" ] || installed_backend=${have_name##*-}
want=${backend:-${installed_backend:-vulkan}}
name=$tag-$want
say "  wanted:    $name"
if [ $runs -eq 1 ] && [ "$have_name" = "$name" ]; then
  say '  up to date'
else
  case $want in
    vulkan) pattern='^sd-.+-bin-Linux-.+-x86_64-vulkan\.zip$' ;;
    rocm) pattern='^sd-.+-bin-Linux-.+-x86_64-rocm-[0-9.]+\.zip$' ;;
    cpu) pattern='^sd-.+-bin-Linux-.+-x86_64\.zip$' ;;
  esac
  new=$dir/releases/$name.new
  rm -rf "$new"
  if [ $build -eq 0 ]; then
    # name, size, sha256 (if GitHub gave one) and URL of the release's Linux build for this backend.
    read -r asset size digest url < <(python3 -c '
import json, re, sys
rel = json.load(sys.stdin)
for a in rel["assets"]:
    if re.match(sys.argv[1], a["name"]):
        d = a.get("digest") or ""
        print(a["name"], a["size"], d[7:] if d.startswith("sha256:") else "-", a["browser_download_url"])
        break' "$pattern" <<<"$json") || true
    if [ -z "${asset:-}" ]; then
      say "  $tag has no Linux $want build to download"
    else
      zip=$dir/dl/$asset
      if [ -f "$zip" ] && [ "$(stat -c %s "$zip")" -eq "$size" ] && { [ "$digest" = - ] || [ "$(sha256sum "$zip" | cut -d' ' -f1)" = "$digest" ]; }; then
        say "  $asset: downloaded already"
      else
        rm -f "$zip"
        say "  downloading $asset ($((size / 1048576)) MB)"
        download "$url" "$zip" "$size" "$([ "$digest" = - ] || echo "$digest")"
      fi
      mkdir -p "$new"
      unzip -q -o "$zip" -d "$new"
      chmod +x "$new/sd-cli" "$new/sd-server" 2>/dev/null || true
      if why=$("$new/sd-cli" --version 2>&1); then
        echo "the release's own build: $asset" >"$new/BUILD-INFO"
        rm -f "$zip"
      else
        say "  the release's build doesn't run here: $(head -n 1 <<<"$why" | sed 's/ (required by.*//; s/^.*: //')"
        rm -rf "$new" "$zip"
      fi
    fi
  fi
  if [ ! -d "$new" ]; then
    build_from_source "$new"
    "$new/sd-cli" --version >/dev/null 2>&1 || die "the build doesn't run: $("$new/sd-cli" --version 2>&1 | head -n 1)"
    rm -rf "$dir/dl/src-$tag"
  fi
  # In place of the folder by that name (a half-finished earlier run's), then bin points at it. The build bin
  # pointed at before stays; older ones go.
  previous=$have_name
  rm -rf "${dir:?}/releases/$name"
  mv "$new" "$dir/releases/$name"
  ln -sfn "releases/$name" "$dir/bin"
  for r in "$dir"/releases/*; do
    b=$(basename "$r")
    [ "$b" = "$name" ] || [ "$b" = "$previous" ] || rm -rf "$r"
  done
  say "  installed $name ($(cut -d: -f1 "$dir/bin/BUILD-INFO")) in $dir/releases; bin points at it$([ -n "$previous" ] && echo "; the previous build is still in releases/$previous")"
  if pgrep -f "^$dir/(bin|releases/[^ ]+)/sd-server" >/dev/null || systemctl --user is-active --quiet sd-cpp 2>/dev/null; then
    warn "an sd-server from here is running the old build: restart it ($dir/stop-sd-cpp.sh, then start-sd-cpp.sh) to use the new one"
  fi
fi
if [ "$want" = vulkan ] && ! ldconfig -p 2>/dev/null | grep 'libvulkan\.so\.1 ' >/dev/null; then
  warn 'no Vulkan loader (libvulkan.so.1): sudo apt install libvulkan1 mesa-vulkan-drivers (or your GPU vendor'"'"'s driver)'
fi

step '3. Scripts'
if [ "$here" = "$dir" ]; then
  say "  running from $dir itself: nothing to copy"
else
  stamp=$(date +%Y%m%d-%H%M%S)
  for s in "${scripts[@]}"; do
    [ -f "$here/$s" ] || die "$here/$s is missing: run this from the sd.cpp/linux folder of a hearth checkout"
    if [ ! -e "$dir/$s" ]; then cp "$here/$s" "$dir/$s"; say "  $s: added"
    elif cmp -s "$here/$s" "$dir/$s"; then say "  $s: unchanged"
    else cp "$dir/$s" "$dir/$s.$stamp.bak"; cp "$here/$s" "$dir/$s"; say "  $s: updated (the old one is $s.$stamp.bak)"
    fi
    chmod +x "$dir/$s"
  done
fi

step '4. API key'
key=$dir/api-key.txt
if [ -e "$key" ]; then
  if [ -n "$(tr -d '[:space:]' <"$key")" ]; then say "  $key is there (kept)"
  else warn "$key is empty. Delete it and run this again for a new key."; fi
else
  (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$key")
  say "  created $key, a new random key (not shown here). hearth needs it: HEARTH_DRAWING_API_KEY, or the chart's drawing.apiKeySecret."
fi

step '5. Models'
problems=()
if [ ${#sets[@]} -eq 0 ]; then
  say '  none asked for (--models kroma, klein, flux3 or all)'
else
  todo=() need=0 seen=' '
  for entry in "${catalog[@]}"; do
    IFS='|' read -r set file size sha url <<<"$entry"
    [[ " ${sets[*]} " == *" $set "* ]] || continue
    # Sets share files (FLUX.3 uses Kroma's text encoder and klein's VAE): each file once.
    [[ $seen == *" $file "* ]] && continue
    seen+="$file "
    dest=$dir/models/$file
    # An older flat layout kept the files straight in models/: move one with the right size into its folder.
    flat=$dir/models/$(basename "$file")
    if [ ! -e "$dest" ] && [ -f "$flat" ] && [ "$(stat -c %s "$flat")" -eq "$size" ]; then
      mv "$flat" "$dest"
      say "  $file: moved in from models/ (an older layout)"
    fi
    if [ ! -e "$dest" ]; then
      todo+=("$entry")
      part=$(stat -c %s "$dest.part" 2>/dev/null || echo 0)
      need=$((need + size - (part < size ? part : size)))
      continue
    fi
    length=$(stat -c %s "$dest")
    if [ "$length" -ne "$size" ]; then
      problems+=("$file is $length bytes, not $size: left alone. Move it away and run this again to download it.")
      continue
    fi
    if [ $verify -eq 1 ]; then
      say "  $file: checking its SHA-256..."
      if [ "$(sha256sum "$dest" | cut -d' ' -f1)" != "$sha" ]; then
        problems+=("$file has the right size but not the right SHA-256: left alone. Move it away and run this again.")
        continue
      fi
      say "  $file: there, SHA-256 matches"
    else
      say "  $file: there"
    fi
  done
  if [ ${#todo[@]} -gt 0 ]; then
    free=$(df -B1 --output=avail "$dir/models" | tail -n 1)
    [ $((need + 1073741824)) -le "$free" ] || die "the downloads need $(gb "$need") GB and $dir has $(gb "$free") GB free"
    for entry in "${todo[@]}"; do
      IFS='|' read -r set file size sha url <<<"$entry"
      say "  $file: downloading $(gb "$size") GB from $url"
      download "$url" "$dir/models/$file" "$size" "$sha"
      say "  $file: done, SHA-256 matches"
    done
  fi
fi

step 'Done'
say "  start the server:  $dir/start-sd-cpp.sh   (then status-sd-cpp.sh, logs-sd-cpp.sh, stop-sd-cpp.sh)"
say "  draw a test picture: $dir/run-klein-cli.sh, run-kroma-cli.sh or run-flux3-cli.sh   (into $dir/out)"
say "  hearth's settings: HEARTH_DRAWING_URL=http://<this machine>:1234, and the key in $key"
say '  a firewall, if this machine runs one, must let hearth reach TCP port 1234 (this script never changes it)'
if [ ${#problems[@]} -gt 0 ]; then
  for p in "${problems[@]}"; do warn "$p"; done
  exit 2
fi
