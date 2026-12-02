#!/usr/bin/env bash
# Changes a picture with Kroma and a Krea 2 edit LoRA (the General Edit V2 unless --lora names another) on the running
# sd-server (start-sd-cpp.sh), over its job API the way hearth does: the request names sd-server's Krea 2 edit recipe,
# Kroma's files, Qwen3-VL's vision projector and the LoRA, then the job is polled until the picture is done. For trying
# edits by hand: hearth doesn't use it (the LoRAs' licence is non-commercial, see below).
#   ./run-kroma-edit-cli.sh --in photo.jpg --prompt "Make it a snowy winter evening. Keep everything else the same."
#   ./run-kroma-edit-cli.sh --in photo.jpg --prompt "..." --seed 7 --lora-strength 0.8 --open
#   ./run-kroma-edit-cli.sh --in me.jpg --lora krea2_identity_edit_v2.safetensors \
#       --prompt "Full body, sitting cross-legged on a log by a campfire at night, firelight on the left of her face"
#   ./run-kroma-edit-cli.sh --in photo.jpg --prompt "..." --seed -1     a random seed (printed, and in the file name)
#   ./run-kroma-edit-cli.sh --server http://<machine>:1234 ...           another machine's sd-server (--key-file <file>)
# --in is the picture to change (anything ImageMagick reads: PNG, JPEG, ...; up to 10, though only one was tried). Each
# is turned upright by its orientation tag, shrunk to about one megapixel (each side a multiple of 16) and sent as PNG
# with its metadata stripped, so a photo's GPS never leaves this machine. The picture comes out the shape of the first
# one, unless --shape says landscape (1024x768), square (1024x1024) or portrait (768x1024). --steps changes the
# recipe's 8, --lora-strength the LoRA's 1.0 (0 to 2). --lora names the LoRA as GET /sdapi/v1/loras lists it (default
# krea2_general_edit_v2.safetensors). It goes to out/kroma-edit-<date>-<time>-seed<N>.png next to this
# script unless --out says otherwise, and the key comes from api-key.txt next to it. The same prompt, pictures, seed,
# shape, strength and model draw the same picture again. Ctrl-C cancels the job on the server. Needs curl, jq and
# ImageMagick; and on the server, Kroma's files (setup-sd-cpp.sh --models kroma) and two files the setup doesn't fetch:
#   models/text_encoders/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf   from https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF
#                                                            (Apache 2.0; then restart the server, or POST
#                                                            /sdcpp/v1/models/refresh, so it lists the file)
#   models/loras/krea2_general_edit_v2.safetensors             from https://huggingface.co/conradlocke/krea2-identity-edit
#                                                            (free for non-commercial use only, under its own licence
#                                                            and Krea 2's; listed as soon as it's there)
# The same repo has the Krea 2 Identity Edit V2, models/loras/krea2_identity_edit_v2.safetensors (same licence; its
# _r128 and _r64 files are smaller, near the same): one photo of a person in, that person in a new scene, pose, outfit
# or light out (--lora krea2_identity_edit_v2.safetensors). Its card's prompting advice: say how much of the person
# shows ("full body", "sitting cross-legged on a log"), describe the outfit concretely and what should be gone, and
# say where light lands. Use one of the two LoRAs at a time: they share a lineage, and both at full strength break it.
# The author suggests 8 steps at CFG 1 (the recipe's own) for both. Their ComfyUI nodes' ref_boost and reference
# placement have no equivalent in sd.cpp. run-flux3-cli.sh changes pictures with FLUX.3, with no LoRA.
set -euo pipefail

# The model: sd-server's recipe, the files' ids under models/, and the default LoRA's id under models/loras/.
name=kroma-edit
recipe=krea2-turbo-edit
files='{"diffusion_model": "diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf",
        "llm": "text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf",
        "llm_vision": "text_encoders/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
        "vae": "vae/wan_2.1_vae.safetensors"}'
lora=krea2_general_edit_v2.safetensors

# run-flux3-cli.sh's script, with the LoRA, and --in and --prompt required.
say() { printf '%s\n' "$*"; }
die() { printf '%s: %s\n' "$name" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "$0"; }

here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
prompt='' seed=42 shape=landscape steps=0 strength=1.0 out='' server=http://127.0.0.1:1234 key_file=$here/api-key.txt open=0
ins=() shaped=0
while [ $# -gt 0 ]; do
  case $1 in
    --prompt|--seed|--shape|--steps|--lora|--lora-strength|--out|--server|--key-file|--in)
      [ $# -ge 2 ] || die "$1 needs a value"
      case $1 in
        --prompt) prompt=$2 ;; --seed) seed=$2 ;; --shape) shape=$2 shaped=1 ;; --steps) steps=$2 ;;
        --lora) lora=$2 ;;
        --lora-strength) strength=$2 ;; --out) out=$2 ;; --server) server=$2 ;; --key-file) key_file=$2 ;;
        --in) ins+=("$2") ;;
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
[[ $strength =~ ^([01](\.[0-9]{1,3})?|2(\.0{1,3})?)$ ]] || die "--lora-strength is a number from 0 to 2, not $strength"
[ -n "${lora//[[:space:]]/}" ] || die '--lora needs a LoRA file name (as GET /sdapi/v1/loras lists it)'
label="Kroma + the LoRA $lora"
if [[ $seed == -* ]]; then seed=$(( $(od -An -N4 -tu4 /dev/urandom) & 0x7FFFFFFF )); else seed=$((10#$seed)); fi
steps=$((10#$steps))
for tool in curl jq; do command -v "$tool" >/dev/null || die "needs $tool (sudo apt install $tool)"; done
[ ${#ins[@]} -gt 0 ] || die 'give the picture to change with --in (Kroma draws from a prompt alone with run-kroma-cli.sh)'
[ ${#ins[@]} -le 10 ] || die "at most 10 pictures, not ${#ins[@]}"
[ -n "${prompt//[[:space:]]/}" ] || die 'say what to change with --prompt'
if command -v magick >/dev/null; then im=(magick)
elif command -v convert >/dev/null; then im=(convert)
else die 'needs ImageMagick (sudo apt install imagemagick)'
fi
for f in "${ins[@]}"; do [ -r "$f" ] || die "no picture at $f"; done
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
      elif $p.stage == "vae_encode" then "reading the picture"
      elif $p.stage == "sampling" then
        (if $p.unit == "steps" and ($p.total // 0) > 0 then "step \($p.completed) of \($p.total)" else "getting ready" end)
      elif ($p.stage | IN("vae_decode", "encoding")) then "finishing"
      else ($p.stage // .status) end)]
  | @tsv'
at() { local ms=$(( $(date +%s%3N) - start )); printf '  %4d.%d s  %s\n' $((ms / 1000)) $((ms % 1000 / 100)) "$1"; }

# The pictures to change: upright, about one megapixel at their own shape (a multiple of 16 a side, never larger), PNG
# without metadata. The first one's size is the picture's, unless --shape said otherwise.
changing=()
for i in "${!ins[@]}"; do
  f=${ins[$i]}
  read -r w h < <("${im[@]}" "${f}[0]" -auto-orient -format '%w %h\n' info: 2>/dev/null) || die "$f isn't a picture ImageMagick can read"
  read -r fw fh < <(awk -v w="$w" -v h="$h" 'BEGIN { s = sqrt(1048576 / (w * h)); if (s > 1) s = 1
    fw = int(w * s / 16) * 16; fh = int(h * s / 16) * 16; print (fw < 256 ? 256 : fw), (fh < 256 ? 256 : fh) }')
  "${im[@]}" "${f}[0]" -auto-orient -strip -resize "${fw}x${fh}!" "png:$tmp/in$i.png" || die "couldn't read $f"
  base64 -w0 "$tmp/in$i.png" >"$tmp/in$i.b64"
  sent=''
  [ "${w}x$h" = "${fw}x$fh" ] || sent=", sent as ${fw}x$fh"
  changing+=("  changing $(basename -- "$f") (${w}x$h$sent)")
  if [ "$i" -eq 0 ] && [ $shaped -eq 0 ]; then width=$fw height=$fh; fi
done
for i in "${!ins[@]}"; do jq -R -s . "$tmp/in$i.b64"; done | jq -s . >"$tmp/refs.json"

jq -n --arg prompt "$prompt" --argjson width "$width" --argjson height "$height" --argjson seed "$seed" \
  --argjson steps "$steps" --arg recipe "$recipe" --argjson models "$files" --slurpfile refs "$tmp/refs.json" \
  --arg lora "$lora" --argjson strength "$strength" '
  {prompt: $prompt, negative_prompt: "", width: $width, height: $height, seed: $seed, batch_count: 1,
   output_format: "png", model: {recipe: $recipe, models: $models}, ref_images: $refs[0],
   lora: [{path: $lora, multiplier: $strength}]}
  + (if $steps > 0 then {sample_params: {sample_steps: $steps}} else {} end)' >"$tmp/request"

with_steps=''
[ "$steps" -eq 0 ] || with_steps=", $steps steps"
say "$label (x$strength) on $server$via, ${width}x$height, seed $seed$with_steps"
for line in "${changing[@]}"; do say "$line"; done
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
call GET /sdapi/v1/loras
jq -e --arg lora "$lora" 'any(.[]?; .path? == $lora)' "$tmp/body" >/dev/null ||
  die "the server doesn't list the LoRA $lora (it has: $(jq -r '[.[]?.path?] | if length > 0 then join(", ") else "none" end' "$tmp/body")). Put it in models/loras (see this script's first lines)."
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
