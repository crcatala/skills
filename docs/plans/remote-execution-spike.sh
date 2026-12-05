#!/usr/bin/env bash
# Phase 0 spike for docs/plans/remote-execution-boat.md.
#
# Runs one Renovate PR's heavy steps in a throwaway boat.dev sandbox while the
# code checkout stays on this host, and times each step:
#   clone PR head locally -> create sandbox -> upload tracked files ->
#   strict install -> checks -> dev server -> headless browser screenshot ->
#   pull proof back -> delete sandbox (always, via trap).
#
# Usage:
#   docs/plans/remote-execution-spike.sh <owner/repo> <pr-number>
#
# Optional environment overrides (defaults suit an npm + Vite repo):
#   BOAT_TYPE=default            small | default | large
#   TTL_SECONDS=2700             auto-stop; with --no-snapshots a stop erases the sandbox
#   INBOUND=default              default | me (inbound boat-only + this host keeps SSH/scp;
#                                needs a key with network.write, which the ci preset lacks)
#   INSTALL_CMD='npm ci --ignore-scripts'
#   CHECK_CMDS='npm run typecheck;npm test;npx vite build'   (';'-separated, each timed, failures recorded)
#   PRE_DEV_CMD='[ -f scripts/ensure-dev-vars.mjs ] && node scripts/ensure-dev-vars.mjs || true'
#   DEV_CMD='npx vite --host 127.0.0.1 --port 5173 --strictPort'
#   DEV_PORT=5173  DEV_PATH=/
#   OUT_DIR=<results dir>        default: ${XDG_STATE_HOME:-~/.local/state}/rud-boat-spike/<timestamp>
#   KEEP_SANDBOX=1               skip the delete (debugging only; remember `boat delete <id> --yes`)
#
# Requires: boat CLI signed in (`boat status --check`), gh (authenticated), git, node.
set -uo pipefail

REPO="${1:?usage: $0 <owner/repo> <pr-number>}"
PR="${2:?usage: $0 <owner/repo> <pr-number>}"
BOAT_TYPE="${BOAT_TYPE:-default}"
TTL_SECONDS="${TTL_SECONDS:-2700}"
INBOUND="${INBOUND:-default}"
INSTALL_CMD="${INSTALL_CMD:-npm ci --ignore-scripts}"
CHECK_CMDS="${CHECK_CMDS:-npm run typecheck;npm test;npx vite build}"
PRE_DEV_CMD="${PRE_DEV_CMD:-[ -f scripts/ensure-dev-vars.mjs ] && node scripts/ensure-dev-vars.mjs || true}"
DEV_CMD="${DEV_CMD:-npx vite --host 127.0.0.1 --port 5173 --strictPort}"
DEV_PORT="${DEV_PORT:-5173}"
DEV_PATH="${DEV_PATH:-/}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${OUT_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/rud-boat-spike/$STAMP}"
export BOAT_NO_UPDATE=1

mkdir -p "$OUT_DIR/proof" && chmod 700 "$OUT_DIR"
LOG="$OUT_DIR/spike.log"
TIMINGS="$OUT_DIR/timings.tsv"
printf 'step\tseconds\texit\n' > "$TIMINGS"
SANDBOX_ID=""
CREATED_AT=""

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$LOG" >&2; }

# step <name> <command...>: run, time, record exit; never aborts the spike.
step() {
  local name="$1"; shift
  local start end rc
  start=$(date +%s.%N)
  log "== $name"
  "$@" >>"$LOG" 2>&1; rc=$?
  end=$(date +%s.%N)
  local secs; secs=$(awk -v a="$start" -v b="$end" 'BEGIN{printf "%.1f", b-a}')
  printf '%s\t%s\t%s\n' "$name" "$secs" "$rc" >> "$TIMINGS"
  log "   $name -> exit $rc (${secs}s)"
  return $rc
}

# rx <command string>: run in the sandbox repo dir, no time limit, real exit code.
rx() { boat exec "$SANDBOX_ID" --timeout 0 -- bash -lc "cd ~/repo && $1"; }

cleanup() {
  local rc=$?
  if [ -n "$SANDBOX_ID" ]; then
    if [ "${KEEP_SANDBOX:-}" = "1" ]; then
      log "KEEP_SANDBOX=1: sandbox $SANDBOX_ID left running (auto-stop in <= ${TTL_SECONDS}s erases it)"
    else
      step delete boat delete "$SANDBOX_ID" --yes --json || true
      if boat list --all --json 2>/dev/null | grep -q "$SANDBOX_ID"; then
        log "WARNING: $SANDBOX_ID still listed after delete; check 'boat list --all'"
      else
        log "sandbox $SANDBOX_ID deleted and no longer listed"
      fi
    fi
  fi
  [ -n "${WORK:-}" ] && rm -rf "$WORK"
  log "results: $OUT_DIR (timings.tsv, spike.log, proof/)"
  awk -F'\t' '{printf "%-18s %8s %5s\n", $1, $2, $3}' "$TIMINGS" >&2
  exit $rc
}
trap cleanup EXIT
trap 'exit 130' INT TERM

for bin in boat gh git node awk; do
  command -v "$bin" >/dev/null || { log "missing required command: $bin"; exit 2; }
done
boat status --check >/dev/null 2>&1 || { log "boat CLI is not signed in (run: boat login)"; exit 2; }

# --- 1. Local checkout of the PR head (what the skill's worktree would hold) --
WORK="$(mktemp -d)"
HEAD_REF="$(gh pr view "$PR" -R "$REPO" --json headRefName -q .headRefName)" || exit 2
step clone gh repo clone "$REPO" "$WORK/repo" -- --depth 1 --branch "$HEAD_REF" --single-branch || exit 1
HEAD_SHA="$(git -C "$WORK/repo" rev-parse HEAD)"
log "PR $REPO#$PR head $HEAD_REF @ $HEAD_SHA"

# --- 2. Minimal payload: tracked files only (no .git, node_modules, .env*) ---
step archive bash -c "git -C '$WORK/repo' archive --format=tar HEAD | gzip -1 > '$WORK/src.tgz'"
log "payload: $(du -h "$WORK/src.tgz" | cut -f1) compressed, $(git -C "$WORK/repo" ls-files | wc -l) files"

# --- 3. Create the sandbox -----------------------------------------------------
NAME="rud-spike-$(echo "$REPO" | tr '/' '-')-$PR-$STAMP"
NEW_ARGS=(new --json --type "$BOAT_TYPE" --name "$NAME" --no-env --no-snapshots --ttl "$TTL_SECONDS")
[ "$INBOUND" = "me" ] && NEW_ARGS+=(--allow-from me)
CREATED_AT=$(date +%s)
step create bash -c "boat ${NEW_ARGS[*]} > '$OUT_DIR/new.jsonl'"
SANDBOX_ID="$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  for (const l of lines) { try { const o = JSON.parse(l); if (o.id) { console.log(o.id); break; } } catch {} }
' "$OUT_DIR/new.jsonl")"
[ -n "$SANDBOX_ID" ] || { log "no sandbox id in boat new output:"; cat "$OUT_DIR/new.jsonl" >&2; exit 1; }
grep -q '"ready"' "$OUT_DIR/new.jsonl" || log "WARNING: no ready event seen; later steps may fail"
log "sandbox $SANDBOX_ID ($BOAT_TYPE)"

# --- 4. Round-trip latency of a no-op exec ------------------------------------
for i in 1 2 3 4 5; do step "exec-noop-$i" boat exec "$SANDBOX_ID" -- true; done

# --- 5. Upload + unpack + mark the synced base --------------------------------
step upload boat scp "$WORK/src.tgz" "$SANDBOX_ID:/home/user/src.tgz" || exit 1
step unpack boat exec "$SANDBOX_ID" --timeout 0 -- bash -lc \
  'mkdir -p ~/repo && tar -xzf ~/src.tgz -C ~/repo && rm ~/src.tgz && cd ~/repo && git init -q && git add -A && git -c user.name=spike -c user.email=spike@localhost commit -qm synced-base' || exit 1
step toolchain rx 'echo node $(node -v) npm $(npm -v); nproc; free -h | head -2; df -h ~ | tail -1; command -v google-chrome chromium chromium-browser || true'

# --- 6. Install + checks -------------------------------------------------------
step install rx "$INSTALL_CMD"
IFS=';' read -r -a CHECKS <<< "$CHECK_CMDS"
n=0; for c in "${CHECKS[@]}"; do n=$((n+1)); step "check-$n" rx "$c"; done
step lockfile-drift rx 'git status --porcelain | head -20'

# --- 7. Dev server (detached) + readiness -------------------------------------
step pre-dev rx "$PRE_DEV_CMD"
boat exec "$SANDBOX_ID" --detach -- bash -lc "cd ~/repo && $DEV_CMD" > "$OUT_DIR/dev.json" 2>>"$LOG"
DEV_PID="$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).processId||"")}catch{}' "$OUT_DIR/dev.json")"
log "dev server process $DEV_PID"
step dev-ready boat exec "$SANDBOX_ID" --timeout 0 -- bash -lc \
  "for i in \$(seq 1 90); do curl -sf -o /dev/null http://127.0.0.1:$DEV_PORT$DEV_PATH && exit 0; sleep 1; done; exit 1"

# --- 8. Headless browser in the sandbox ---------------------------------------
URL="http://127.0.0.1:$DEV_PORT$DEV_PATH"
step browser-install rx 'command -v agent-browser >/dev/null || npm i -g agent-browser@0.38.1 >/dev/null'
CHROME='$(command -v google-chrome || command -v chromium || command -v chromium-browser)'
if step browser-open rx "AGENT_BROWSER_EXECUTABLE_PATH=$CHROME agent-browser open '$URL' && agent-browser wait 3000"; then
  step browser-shot rx 'agent-browser screenshot ~/proof-home.png'
  rx 'agent-browser console; echo ---errors---; agent-browser errors' > "$OUT_DIR/proof/console.txt" 2>&1
  rx 'agent-browser close --all' >/dev/null 2>&1
else
  log "agent-browser failed; falling back to plain headless Chrome"
  step browser-shot rx "$CHROME --headless=new --no-sandbox --disable-gpu --window-size=1280,800 --virtual-time-budget=5000 --screenshot=\$HOME/proof-home.png '$URL'"
fi
step pull boat scp "$SANDBOX_ID:/home/user/proof-home.png" "$OUT_DIR/proof/home.png"

# --- 9. Sync-back check: what changed in the sandbox? --------------------------
rx 'git add -N . && git diff --stat' > "$OUT_DIR/remote-diff-stat.txt" 2>&1

[ -n "$DEV_PID" ] && boat exec "$SANDBOX_ID" --kill "$DEV_PID" >>"$LOG" 2>&1
RUN_SECONDS=$(( $(date +%s) - CREATED_AT ))
log "sandbox lifetime ~${RUN_SECONDS}s; est. cost at \$0.036/h (default): \$$(awk -v s="$RUN_SECONDS" 'BEGIN{printf "%.4f", s*0.036/3600}')"
