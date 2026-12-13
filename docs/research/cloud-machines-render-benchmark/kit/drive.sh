#!/usr/bin/env bash
# Render-farm benchmark (December 2026): 10 warm machines, then a cold 8-machine Landfall race.
#   OUT=/some/scratch/dir ./drive.sh        (OUT must be outside the repository; ~2 GB of frames)
# Starts real boat machines (about 9.5 machine-hours in all) and deletes them at the end, also on
# failure. Run `cloud.py preflight` first so the saved environment and limits are in place.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../.." && pwd)
C=$ROOT/skills/.experimental/cloud-machines/scripts/cloud.py
B=$HERE/remote
OUT=${OUT:?set OUT to a scratch folder outside the repository}
R=$OUT/results; F=$OUT/frames
mkdir -p "$R" "$F"
now() { date +%s.%N; }
since() { python3 -c "import sys; print(round(float(sys.argv[2]) - float(sys.argv[1]), 1))" "$1" "$(now)"; }
log() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$R/driver.log"; }
cleanup() { for t in bench bench-cold; do python3 "$C" cleanup --task "$t" --yes >>"$R/driver.log" 2>&1; done; log "cleanup done"; }
trap cleanup EXIT

# preflight's commands.new carries the saved environment, snapshot and network flags.
PRE=$(python3 "$C" preflight --machines 10 --hours 1.5) || { echo "$PRE"; exit 1; }
NEW=$(jq -r .commands.new <<<"$PRE")

fleet_up() {  # task count -> ids in $R/<task>-ids
  local task=$1 count=$2 t0
  t0=$(now)
  eval "${NEW//<task>/$task} --count $count" > "$R/$task-new.jsonl" 2>&1
  python3 "$C" machines --task "$task" --count "$count" --wait 300 > "$R/$task-machines.json" || { log "machines not ready"; return 1; }
  jq -r '.ids[]' "$R/$task-machines.json" > "$R/$task-ids"
  printf '%s\tstart %s machines\t%s\n' "$task" "$count" "$(since "$t0")" >> "$R/setup.tsv"
}

on_all() {  # task label command... : run on every machine in parallel, record the slowest
  local task=$1 label=$2; shift 2
  local t0 pids=() fails=0
  t0=$(now)
  while read -r id; do
    ( "$@" "$id" > "$R/$task-$label-$id.log" 2>&1 ) & pids+=($!)
  done < "$R/$task-ids"
  for p in "${pids[@]}"; do wait "$p" || fails=$((fails + 1)); done
  printf '%s\t%s\t%s\tfailures=%s\n' "$task" "$label" "$(since "$t0")" "$fails" >> "$R/setup.tsv"
  log "$task $label: $(since "$t0") s, $fails failures"
}
push_kit() { boat push "$1" "$B" --to work; }
setup() { local step=$1 id=$2; boat exec "$id" --cwd work --timeout 600 -- bash -lc "./setup-$step.sh"; }

run() {  # name task frames use template
  local name=$1 task=$2 frames=$3 use=$4 template=$5
  log "run $name"
  python3 "$C" frames --task "$task" --frames "$frames" --use "$use" --out "$F/$name" -- "$template" \
    > "$R/$name.json" 2> "$R/$name.log"
  log "$name: $(jq -r '"\(.status) in \(.seconds) s"' "$R/$name.json" 2>/dev/null)"
  du -sb "$F/$name" | cut -f1 > "$R/$name.bytes"
  case "$name" in *-10) ;; *) rm -rf "$F/$name" ;; esac  # keep only the 10-machine frames
}

# The 2026 runs used the default ranges (about 4 per machine); add --seconds-per-frame to `run`'s
# frames call to test the newer sizing.
LANDFALL='cd Landfall && python3 render.py --frames $(seq -s, {first} {last}) --out ../{out}/r && rm ../{out}/r/preview.ppm'
THREE720='node three/render.mjs {first} {last} {out} 720'
THREE1080='node three/render.mjs {first} {last} {out} 1080'
BLEND720='./blender-app/blender -b classroom/classroom.blend --python blender/bench.py -o "$PWD/{out}/f_####" -s {first} -e {last} -a -- 720 16 >/dev/null'
BLEND1080='./blender-app/blender -b classroom/classroom.blend --python blender/bench.py -o "$PWD/{out}/f_####" -s {first} -e {last} -a -- 1080 16 >/dev/null'

log "fleet: starting 10 machines"
fleet_up bench 10 || exit 1
on_all bench push push_kit
on_all bench setup-common setup common
on_all bench setup-landfall setup landfall
on_all bench setup-blender setup blender
on_all bench setup-three setup three

for n in 1 2 4 8 10; do run "landfall-720-$n" bench 0-359 "$n" "$LANDFALL"; done
for n in 1 4 8 10; do run "three-720-$n" bench 0-239 "$n" "$THREE720"; done
for n in 1 4 8 10; do run "three-1080-$n" bench 0-239 "$n" "$THREE1080"; done
for n in 4 8 10; do run "blender-720-$n" bench 1-48 "$n" "$BLEND720"; done
for n in 4 8 10; do run "blender-1080-$n" bench 1-48 "$n" "$BLEND1080"; done

log "fleet: deleting"
python3 "$C" cleanup --task bench --yes >> "$R/driver.log" 2>&1

# Cold race, like boat's blog post: from asking for machines to every verified frame back here.
log "cold: 8 fresh machines for Landfall"
t0=$(now)
fleet_up bench-cold 8 || exit 1
on_all bench-cold push push_kit
on_all bench-cold setup-landfall setup landfall
run landfall-720-cold8 bench-cold 0-359 8 "$LANDFALL"
printf 'bench-cold\tcold total (request to frames back)\t%s\n' "$(since "$t0")" >> "$R/setup.tsv"
log "cold total: $(since "$t0") s"
python3 "$HERE/analyze.py" "$R"
log "done"
