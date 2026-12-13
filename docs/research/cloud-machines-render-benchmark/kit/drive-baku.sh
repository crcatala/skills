#!/usr/bin/env bash
# Stock Blender 5.3.1 against Baku 0.6.0 on the same 4 machines: 1080p Classroom, 24 frames,
# 2 per range. The December 2026 run went stock first; BAKU_FIRST=1 reverses the order, which is
# the open question (machines speed up and slow down over a session).
#   OUT=/some/scratch/dir [BAKU_FIRST=1] ./drive-baku.sh
# Starts 4 boat machines for about 25 minutes and deletes them at the end, also on failure.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
C=$ROOT/skills/.experimental/cloud-machines/scripts/cloud.py
B=$HERE/remote
OUT=${OUT:?set OUT to a scratch folder outside the repository}
R=$OUT/results-baku; F=$OUT/frames-baku; T=baku-ab
mkdir -p "$R" "$F"
log() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$R/driver.log"; }
trap 'python3 "$C" cleanup --task $T --yes >> "$R/driver.log" 2>&1; log "cleanup done"' EXIT
on_all() {  # step label: run on every machine in parallel
  local pids=() f=0
  for id in $IDS; do ( boat exec "$id" --cwd work --timeout 600 -- bash -lc "$1" > "$R/$2-$id.log" 2>&1 ) & pids+=($!); done
  for p in "${pids[@]}"; do wait "$p" || f=$((f+1)); done; log "$2: $f failures"
}

PRE=$(python3 "$C" preflight --machines 4 --hours 1) || { echo "$PRE"; exit 1; }
NEW=$(jq -r .commands.new <<<"$PRE")
log "starting 4 machines"
eval "${NEW//<task>/$T} --count 4" > "$R/new.jsonl" 2>&1
python3 "$C" machines --task $T --count 4 --wait 300 > "$R/machines.json" || { log "machines not ready"; exit 1; }
IDS=$(jq -r '.ids[]' "$R/machines.json")
for id in $IDS; do boat push "$id" "$B" --to work > /dev/null 2>&1 & done; wait
on_all './setup-common.sh' common
on_all './setup-blender53.sh' blender53
on_all './setup-baku.sh' baku

stock() {
  log "run stock-5.3"
  python3 "$C" frames --task $T --frames 1-24 --chunk 2 --out "$F/stock53" -- \
    './blender53/blender -b classroom/classroom-1080.blend -o "$PWD/{out}/f_####" -s {first} -e {last} -a > /dev/null' \
    > "$R/stock53.json" 2> "$R/stock53.log"
  log "stock-5.3: $(jq -r '"\(.status) in \(.seconds) s"' "$R/stock53.json")"
}
baku() {
  # Sessions shut down after 600 s idle, so open them right before the run.
  on_all 'ba --session bench session.open --path $HOME/work/classroom/classroom-1080.blend' open
  log "run baku"
  python3 "$C" frames --task $T --frames 1-24 --chunk 2 --out "$F/baku" -- \
    'ba --session bench render.sequence --out_dir "$PWD/{out}" --frame_start {first} --frame_end {last} --device CPU' \
    > "$R/baku.json" 2> "$R/baku.log"
  log "baku: $(jq -r '"\(.status) in \(.seconds) s"' "$R/baku.json")"
}
if [ "${BAKU_FIRST:-0}" = 1 ]; then baku; stock; else stock; baku; fi
for r in stock53 baku; do
  echo "== $r (render_s per range, by machine)"
  jq -r '.ranges[] | "\(.machine)\t\(.render_s)"' "$R/$r.json" | sort | awk -F'\t' '{m[$1]=m[$1]" "$2; s[$1]+=$2} END{for(k in m) printf "%s sum %.0f:%s\n", k, s[k], m[k]}'
done | tee -a "$R/driver.log"
log "done"
