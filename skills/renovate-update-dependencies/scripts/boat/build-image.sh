#!/usr/bin/env bash
# Builds (or rebuilds) the `renovate-base` boat saved snapshot and verifies it.
# See references/remote-execution.md (Setup). Run it signed in with the API key
# the skill uses, so the image is saved where that key can see it.
#
#   1. create a builder sandbox (--no-env, so the template carries no owner secrets)
#   2. upload + run provision-image.sh in it
#   3. save it as a saved snapshot (same name again replaces it)
#   4. delete the builder (always, via trap)
#   5. start a fresh --no-env --no-snapshots sandbox from the image, run
#      rud-base-check, time it, delete it
#
# Usage: scripts/boat/build-image.sh [snapshot-name]
# Env: BUILDER_TYPE=large  OUT_DIR=…  VERIFY_ONLY=1 (skip build, only step 5)
#      ENVIRONMENT=renovate (the boat environment the skill uses; an API key
#      limited to it sees only snapshots taken there; ENVIRONMENT= for none)
set -uo pipefail

NAME="${1:-renovate-base}"
BUILDER_TYPE="${BUILDER_TYPE:-large}"
ENVIRONMENT="${ENVIRONMENT-renovate}"
# Start in the environment, open inbound to this host only (scp runs over SSH).
PLACE=()
[ -n "$ENVIRONMENT" ] && PLACE=(--environment "$ENVIRONMENT" --allow-from me)
HERE="$(cd "$(dirname "$0")" && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${OUT_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/rud-boat-base/$STAMP}"
export BOAT_NO_UPDATE=1
mkdir -p "$OUT_DIR" && chmod 700 "$OUT_DIR"
LOG="$OUT_DIR/build.log"
BUILDER=""
VERIFIER=""

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$LOG" >&2; }
elapsed() { awk -v a="$1" -v b="$(date +%s.%N)" 'BEGIN{printf "%.1f", b-a}'; }

# Decode `boat exec` JSON Lines into plain output; exit with the command's code.
decode() {
  node -e '
    let code = 1;
    const rl = require("readline").createInterface({ input: process.stdin });
    rl.on("line", (l) => {
      let o; try { o = JSON.parse(l); } catch { process.stdout.write(l + "\n"); return; }
      if (o.type === "stdout") process.stdout.write(o.data);
      else if (o.type === "stderr") process.stderr.write(o.data);
      else if (o.type === "exit") code = o.exitCode ?? 1;
      else if (o.event === "error") { process.stderr.write(JSON.stringify(o) + "\n"); }
    });
    rl.on("close", () => process.exit(code));'
}
rx() { local id="$1"; shift; boat exec "$id" --timeout 0 --json -- bash -lc "$1" | decode; }

# A check run passes only with exit 0, no failed check, the browser check, and
# at least MIN_CHECKS passing ones (empty or cut-off output must not pass).
MIN_CHECKS="${MIN_CHECKS:-15}"
checks_pass() { # checks_pass <rc> <jsonl file>
  [ "$1" -eq 0 ] || return 1
  ! grep -q '"ok":false' "$2" || return 1
  grep -q '"tool":"browser","ok":true' "$2" || return 1
  [ "$(grep -c '"ok":true' "$2")" -ge "$MIN_CHECKS" ]
}

new_sandbox() { # new_sandbox <outfile> <boat new args...>; prints id
  local out="$1"; shift
  boat new --json "$@" > "$out" 2>>"$LOG"
  node -e '
    for (const l of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
      try { const o = JSON.parse(l); if (o.id) { console.log(o.id); process.exit(0); } } catch {}
    }
    process.exit(1);' "$out"
}

delete_sandbox() {
  [ -n "$1" ] || return 0
  boat delete "$1" --yes --json >>"$LOG" 2>&1
  if boat list --all --json 2>/dev/null | grep -q "$1"; then
    log "WARNING: $1 still listed after delete; check 'boat list --all'"
  else
    log "deleted $1"
  fi
}

cleanup() {
  local rc=$?
  delete_sandbox "$BUILDER"
  delete_sandbox "$VERIFIER"
  log "logs: $OUT_DIR"
  exit $rc
}
trap cleanup EXIT
trap 'exit 130' INT TERM

boat status --check >/dev/null 2>&1 || { log "boat CLI is not signed in"; exit 2; }

if [ "${VERIFY_ONLY:-}" != "1" ]; then
  # --- 1-2. Builder ------------------------------------------------------------
  t=$(date +%s.%N)
  BUILDER="$(new_sandbox "$OUT_DIR/builder.jsonl" --type "$BUILDER_TYPE" --name "rud-base-builder-$STAMP" --no-env "${PLACE[@]}" --ttl 5400)" \
    || { log "builder create failed:"; cat "$OUT_DIR/builder.jsonl" >&2; exit 1; }
  log "builder $BUILDER ($BUILDER_TYPE) ready in $(elapsed "$t")s"

  boat scp "$HERE/provision-image.sh" "$BUILDER:provision.sh" >>"$LOG" 2>&1 || exit 1
  t=$(date +%s.%N)
  log "provisioning (output in $LOG)…"
  rx "$BUILDER" 'bash ~/provision.sh && rm ~/provision.sh' >>"$LOG" 2>&1
  rc=$?
  log "provision exit $rc in $(elapsed "$t")s"
  [ $rc -eq 0 ] && grep -q PROVISION_OK "$LOG" || { log "provision failed; tail:"; tail -40 "$LOG" >&2; exit 1; }

  rx "$BUILDER" 'rud-base-check' > "$OUT_DIR/builder-check.jsonl" 2>>"$LOG"
  rc=$?
  log "builder check (exit $rc): $(grep -c '"ok":true' "$OUT_DIR/builder-check.jsonl") ok, $(grep -c '"ok":false' "$OUT_DIR/builder-check.jsonl") failed"
  checks_pass "$rc" "$OUT_DIR/builder-check.jsonl" || { cat "$OUT_DIR/builder-check.jsonl" >&2; log "not saving an image whose checks did not all pass"; exit 1; }

  # --- 3. Save -----------------------------------------------------------------
  t=$(date +%s.%N)
  boat snapshot "$BUILDER" "$NAME" --json > "$OUT_DIR/snapshot.json" 2>>"$LOG" \
    || { log "snapshot save failed:"; cat "$OUT_DIR/snapshot.json" >&2; tail -5 "$LOG" >&2; exit 1; }
  for _ in $(seq 1 120); do
    status="$(boat snapshots --json 2>/dev/null | node -e '
      const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const s = (o.named || []).find((x) => x.name === process.argv[1]);
      console.log(s ? (s.status || s.state || "unknown") : "missing");' "$NAME")"
    [ "$status" = "ready" ] && break
    case "$status" in failed|error) log "snapshot $NAME status $status"; exit 1 ;; esac
    sleep 5
  done
  log "snapshot $NAME status=$status after $(elapsed "$t")s"
  [ "$status" = "ready" ] || exit 1
  boat snapshots --json > "$OUT_DIR/snapshots.json" 2>>"$LOG"

  # --- 4. Builder no longer needed ---------------------------------------------
  delete_sandbox "$BUILDER"; BUILDER=""
fi

# --- 5. Verify a fresh sandbox from the image ----------------------------------
t=$(date +%s.%N)
VERIFIER="$(new_sandbox "$OUT_DIR/verifier.jsonl" --from "$NAME" --type default --name "rud-base-verify-$STAMP" --no-env --no-snapshots "${PLACE[@]}" --ttl 1800)" \
  || { log "verify create failed:"; cat "$OUT_DIR/verifier.jsonl" >&2; exit 1; }
log "verifier $VERIFIER from $NAME ready in $(elapsed "$t")s"
t=$(date +%s.%N)
rx "$VERIFIER" 'cat ~/.rud-base.json; rud-base-check' > "$OUT_DIR/verify-check.jsonl" 2>>"$LOG"
rc=$?
log "verify check ($(elapsed "$t")s, exit $rc): $(grep -c '"ok":true' "$OUT_DIR/verify-check.jsonl") ok, $(grep -c '"ok":false' "$OUT_DIR/verify-check.jsonl") failed"
cat "$OUT_DIR/verify-check.jsonl" >&2
checks_pass "$rc" "$OUT_DIR/verify-check.jsonl"
