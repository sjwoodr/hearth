#!/usr/bin/env bash
# Draws a picture with Chroma1-HD (lodestones' 8.9B fine-tune of FLUX.1 schnell, Apache 2.0) on the running sd-server
# (start-sd-cpp.sh), over its job API the way hearth does: the request names sd-server's chroma recipe and Chroma's
# files, then the job is polled until it's done. For trying it by hand: hearth doesn't use it.
#   ./run-chroma-cli.sh                                   the prompt below, seed 42, 1024x768
#   ./run-chroma-cli.sh --prompt "..." --seed 7 --shape portrait --open
#   ./run-chroma-cli.sh --prompt "..." --steps 40         the card's 40 steps instead of the recipe's 20
#   ./run-chroma-cli.sh --prompt "..." --negative "..."   what to steer away from ('' for nothing)
#   ./run-chroma-cli.sh --server http://<machine>:1234    another machine's sd-server (its key: --key-file <file>)
# Chroma isn't distilled: each step runs the prompt and the negative prompt (CFG), so it's slower per step than
# Kroma or FLUX.3. --cfg changes the recipe's 3, --steps its 20. The negative prompt is the card's own unless
# --negative says otherwise. --shape is landscape (1024x768), square (1024x1024) or portrait (768x1024). The picture
# goes to out/chroma-<date>-<time>-seed<N>.png next to this script unless --out says otherwise, and the key comes from
# api-key.txt next to it. The same prompt, negative, seed, shape, steps, CFG and model draw the same picture again.
# Ctrl-C cancels the job on the server. Needs curl and jq, and on the server these files, which the setup doesn't
# fetch (then restart the server, or POST /sdcpp/v1/models/refresh, so it lists them):
#   models/diffusion_models/Chroma1-HD-Q6_K.gguf (7.65 GB, SHA-256 53d3619d...), a quantization of
#     https://huggingface.co/lodestones/Chroma1-HD from https://huggingface.co/silveroxides/Chroma1-HD-GGUF
#   models/text_encoders/t5xxl_fp8_e4m3fn.safetensors (4.89 GB) from
#     https://huggingface.co/comfyanonymous/flux_text_encoders (Chroma's card names t5xxl_fp16.safetensors, 9.79 GB;
#     this is the same encoder in 8 bits)
#   models/vae/flux-ae.safetensors, FLUX.1's VAE (335 MB): ae.safetensors from https://huggingface.co/lodestones/Chroma
# Chroma's card: "has not been aligned with a specific safety filter" and may draw explicit content. Only adults, and
# never a real person's likeness.
set -euo pipefail

# The model: sd-server's recipe and the files' ids under models/ (see the first lines for where they come from).
name=chroma
label='Chroma1-HD'
recipe=chroma
files='{"diffusion_model": "diffusion_models/Chroma1-HD-Q6_K.gguf",
        "t5xxl": "text_encoders/t5xxl_fp8_e4m3fn.safetensors",
        "vae": "vae/flux-ae.safetensors"}'
# Chroma1-HD's card, with its diffusers example (40 steps, CFG 3).
negative='low quality, ugly, unfinished, out of focus, deformed, disfigure, blurry, smudged, restricted palette, flat colors'

say() { printf '%s\n' "$*"; }
die() { printf '%s: %s\n' "$name" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "$0"; }

here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
prompt='Draw a picture of a football player flexing above an opponent who is lying face down on the football field, in a large stadium setting with a full crowd.'
seed=42 shape=landscape steps=0 cfg='' out='' server=http://127.0.0.1:1234 key_file=$here/api-key.txt open=0
while [ $# -gt 0 ]; do
  case $1 in
    --prompt|--seed|--shape|--steps|--cfg|--negative|--out|--server|--key-file)
      [ $# -ge 2 ] || die "$1 needs a value"
      case $1 in
        --prompt) prompt=$2 ;; --seed) seed=$2 ;; --shape) shape=$2 ;; --steps) steps=$2 ;; --cfg) cfg=$2 ;;
        --negative) negative=$2 ;; --out) out=$2 ;; --server) server=$2 ;; --key-file) key_file=$2 ;;
      esac
      shift 2 ;;
    --open) open=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option $1 (--help lists them)" ;;
  esac
done
case $shape in
  landscape) width=1024 height=768 ;;
  square) width=1024 height=1024 ;;
  portrait) width=768 height=1024 ;;
  *) die "--shape is landscape, square or portrait, not $shape" ;;
esac
[[ $seed =~ ^-?[0-9]{1,15}$ ]] || die "--seed is a whole number, not $seed"
[[ $steps =~ ^[0-9]{1,3}$ ]] || die "--steps is a whole number, not $steps"
[ -z "$cfg" ] || [[ $cfg =~ ^[0-9]{1,2}(\.[0-9]{1,2})?$ ]] || die "--cfg is a number like 3 or 4.5, not $cfg"
if [[ $seed == -* ]]; then seed=$(( $(od -An -N4 -tu4 /dev/urandom) & 0x7FFFFFFF )); else seed=$((10#$seed)); fi
steps=$((10#$steps))
for tool in curl jq; do command -v "$tool" >/dev/null || die "needs $tool (sudo apt install $tool)"; done
server=${server%/}
# sd-server answers only requests addressed to localhost or an IP address (its guard against DNS rebinding; its
# --cors-origins can allow a name), so a machine's name is looked up here and the request goes to its address.
via=''
if [[ $server =~ ^(https?://)([^/:]+)(:[0-9]+)?(/.*)?$ ]]; then
  scheme=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} port=${BASH_REMATCH[3]} rest=${BASH_REMATCH[4]}
  if [ "$host" != localhost ] && ! [[ $host =~ ^[0-9.]+$ ]]; then
    ip=$(getent ahostsv4 "$host" 2>/dev/null | awk 'NR == 1 { print $1 }') || true
    [ -n "$ip" ] || die "can't find $host on the network (try its IP address in --server)"
    server=$scheme$ip$port$rest via=" ($host)"
  fi
fi
[ -n "$out" ] || out=$here/out/$name-$(date +%Y%m%d-%H%M%S)-seed$seed.png
out=$(realpath -m -- "${out/#\~/$HOME}")
mkdir -p -- "$(dirname -- "$out")"

# The key goes to curl in a file only this user can read, so it never shows in the process list.
tmp=$(mktemp -d)
auth=()
if [ -f "$key_file" ]; then
  printf 'Authorization: Bearer %s\n' "$(head -n 1 -- "$key_file" | tr -d '[:space:]')" >"$tmp/auth"
  auth=(-H "@$tmp/auth")
else
  say "WARNING: no key file at $key_file, so the request carries no key (fine only if the server wants none)" >&2
fi

# Leaving before the picture is done (Ctrl-C, a failed poll): don't leave the job drawing on the server.
job='' finished=0
cleanup() {
  if [ -n "$job" ] && [ $finished -eq 0 ]; then
    if curl -sS -o /dev/null --max-time 5 -X POST "${auth[@]}" "$server/sdcpp/v1/jobs/$job/cancel" 2>/dev/null
    then say "$name: cancelled the job on the server" >&2
    else say "$name: couldn't cancel the job on the server" >&2
    fi
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# call METHOD PATH [JSON_FILE]: the answer in $tmp/body and its status in $code, or the server's own words when it
# refuses.
call() {
  local args=(-sS --connect-timeout 10 --max-time 30 -o "$tmp/body" -w '%{http_code}' -X "$1" "${auth[@]}") rc=0
  [ $# -lt 3 ] || args+=(-H 'Content-Type: application/json' --data-binary "@$3")
  code=$(curl "${args[@]}" "$server$2" 2>"$tmp/err") || rc=$?
  [ $rc -lt 128 ] || exit 130   # curl killed by Ctrl-C
  [ $rc -ne 28 ] || die "the server at $server took over 30 s to answer $1 $2, so it may be stuck: restart it (stop-sd-cpp.sh, then start-sd-cpp.sh, on its machine)."
  [ $rc -eq 0 ] || die "no sd-server answering at $server ($(sed 's/^curl: ([0-9]*) //' "$tmp/err")). Start it with start-sd-cpp.sh, or check --server."
  case $code in 2??) return 0 ;; esac
  if [ "$code" = 401 ]; then
    [ ${#auth[@]} -eq 0 ] || die "the server refused the key in $key_file (401)"
    die "the server wants a key (401): put it in $key_file, or name its file with --key-file"
  fi
  if [ "$(jq -r '.code // empty' "$tmp/body" 2>/dev/null)" = invalid_model_config ]; then
    die "the server doesn't have $label ($(jq -r '.error // "no detail"' "$tmp/body")). See this script's first lines."
  fi
  die "the server answered $code to $1 $2: $(head -c 300 "$tmp/body")"
}

# A job's status, a tab, and its stage in words, as hearth's card says it (readJobProgress in server/drawing.ts).
# shellcheck disable=SC2016  # $p and friends are jq's, not the shell's
progress='(.progress // {}) as $p
  | [.status, (if .status == "queued" or $p.stage == "queued" then
        (if (.queue_position // 0) > 0 then "waiting behind \(.queue_position) picture(s)" else "waiting" end)
      elif ($p.stage | IN("waiting", "preparing", "conditioning")) then "getting ready"
      elif $p.stage == "loading" then "loading the model"
      elif $p.stage == "sampling" then
        (if $p.unit == "steps" and ($p.total // 0) > 0 then "step \($p.completed) of \($p.total)" else "getting ready" end)
      elif ($p.stage | IN("vae_decode", "encoding")) then "finishing"
      else ($p.stage // .status) end)]
  | @tsv'
at() { local ms=$(( $(date +%s%3N) - start )); printf '  %4d.%d s  %s\n' $((ms / 1000)) $((ms % 1000 / 100)) "$1"; }

jq -n --arg prompt "$prompt" --arg negative "$negative" --argjson width "$width" --argjson height "$height" \
  --argjson seed "$seed" --argjson steps "$steps" --arg cfg "$cfg" --arg recipe "$recipe" --argjson models "$files" '
  {prompt: $prompt, negative_prompt: $negative, width: $width, height: $height, seed: $seed, batch_count: 1,
   output_format: "png", model: {recipe: $recipe, models: $models}}
  + ({} + (if $steps > 0 then {sample_steps: $steps} else {} end)
        + (if $cfg != "" then {guidance: {txt_cfg: ($cfg | tonumber)}} else {} end)
     | if . == {} then {} else {sample_params: .} end)' >"$tmp/request"

with_steps=''
[ "$steps" -eq 0 ] || with_steps=", $steps steps"
[ -z "$cfg" ] || with_steps="$with_steps, CFG $cfg"
say "$label on $server$via, ${width}x$height, seed $seed$with_steps"
if [ -n "$negative" ]; then say "  not: $negative"; fi
say "  $prompt"
start=$(date +%s%3N)
# The recipe and every file first, as hearth checks them: sd-server master-1154 refuses a request naming a file it
# lacks, then answers nothing more until it's restarted.
call GET /sdcpp/v1/recipes
jq -e --arg recipe "$recipe" 'any(.recipes[]?; .id == $recipe)' "$tmp/body" >/dev/null ||
  die "the server has no recipe $recipe (an older sd.cpp? setup-sd-cpp.sh updates it)"
call GET /sdcpp/v1/model-files
missing=$(jq -r --argjson want "$files" '[.files[]?.id] as $have | [$want[] | select(IN($have[]) | not)] | join(", ")' "$tmp/body")
[ -z "$missing" ] || die "the server doesn't list $missing (see this script's first lines; added since it started? POST /sdcpp/v1/models/refresh, or restart it)"
call POST /sdcpp/v1/img_gen "$tmp/request"
job=$(jq -r '.id // empty' "$tmp/body")
[ -n "$job" ] || die 'the server gave no job for the picture'
said=''
while :; do
  call GET "/sdcpp/v1/jobs/$job"
  IFS=$'\t' read -r status now < <(jq -r "$progress" "$tmp/body")
  case $status in completed|failed|cancelled) finished=1; break ;; esac
  if [ "$now" != "$said" ]; then at "$now"; said=$now; fi
  sleep 0.5
done
case $status in
  failed) die "the server couldn't draw it: $(jq -r '.error.message // "no reason given"' "$tmp/body")" ;;
  cancelled) die 'the job was cancelled on the server' ;;
esac
jq -r '.result.images[0].b64_json // empty' "$tmp/body" >"$tmp/picture"
[ -s "$tmp/picture" ] || die 'the server sent no picture'
base64 -d "$tmp/picture" >"$out"
at "done: $out"
if [ $open -eq 1 ]; then
  if command -v xdg-open >/dev/null; then (xdg-open "$out" >/dev/null 2>&1 &)
  else say "$name: no xdg-open here to open it with" >&2
  fi
fi
