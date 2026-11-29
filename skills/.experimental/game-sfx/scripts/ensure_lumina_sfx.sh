#!/usr/bin/env bash
# Verify host specs and required tools, then ensure the pinned LuminaBench/lumina-sfx
# studio checkout exists in a user-local cache directory.
#
# Never installs system packages and never runs `npm install`. All runtime scripts
# in Lumina SFX use Node.js 22+ built-in type stripping with zero runtime npm deps.
#
# Usage:
#   ensure_lumina_sfx.sh               verify host + ensure pinned checkout, print path
#   ensure_lumina_sfx.sh --check-only  verify host specs and tools without cloning
#
# Env:
#   LUMINA_SFX_DIR    cache checkout path (default: ${XDG_CACHE_HOME:-~/.cache}/game-sfx/lumina-sfx)
#   LUMINA_SFX_REPO   git remote URL (default: https://github.com/LuminaBench/lumina-sfx.git)
#
# To upgrade: audit the upstream diff, then update LUMINA_SFX_VERSION and
# LUMINA_SFX_COMMIT together here, in SKILL.md, and in references/install.md.
set -euo pipefail

LUMINA_SFX_VERSION="v1.5.0"
LUMINA_SFX_COMMIT="9ee63012e36b4d67a025a1a135750f980c511512"
LUMINA_SFX_REPO="${LUMINA_SFX_REPO:-https://github.com/LuminaBench/lumina-sfx.git}"

MIN_NODE_MAJOR=22
MIN_NODE_MINOR=12
REC_NODE_MINOR=20
MIN_DISK_MB=250

CHECK_ONLY=0
for arg in "$@"; do
    case "$arg" in
        --check-only) CHECK_ONLY=1 ;;
        -h|--help)
            echo "Usage: $(basename "$0") [--check-only]"
            exit 0
            ;;
        *)
            echo "game-sfx: unknown argument: $arg" >&2
            exit 2
            ;;
    esac
done

CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/game-sfx"
TARGET_DIR="${LUMINA_SFX_DIR:-$CACHE_ROOT/lumina-sfx}"

safe_git() {
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=always "$@"
}

# Report basic hardware / OS specs to stderr so callers see what host they are on.
report_host_specs() {
    local os arch cpus ram_mb="unknown" disk_probe disk_kb disk_mb
    os="$(uname -s 2>/dev/null || echo unknown)"
    arch="$(uname -m 2>/dev/null || echo unknown)"
    if command -v nproc >/dev/null 2>&1; then
        cpus="$(nproc)"
    elif command -v sysctl >/dev/null 2>&1; then
        cpus="$(sysctl -n hw.ncpu 2>/dev/null || echo unknown)"
    else
        cpus="unknown"
    fi

    if [ -r /proc/meminfo ]; then
        ram_mb="$(awk '/^MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo unknown)"
    elif [ "$os" = "Darwin" ] && command -v sysctl >/dev/null 2>&1; then
        ram_mb="$(sysctl -n hw.memsize 2>/dev/null | awk '{printf "%d", $1/1048576}' || echo unknown)"
    fi

    disk_probe="$TARGET_DIR"
    while [ ! -d "$disk_probe" ] && [ "$disk_probe" != "/" ] && [ "$disk_probe" != "." ]; do
        disk_probe="$(dirname "$disk_probe")"
    done
    disk_kb="$(df -Pk "$disk_probe" 2>/dev/null | awk 'NR==2 {print $4}' || echo "")"
    if [[ "$disk_kb" =~ ^[0-9]+$ ]]; then
        disk_mb=$((disk_kb / 1024))
    else
        disk_mb="unknown"
    fi

    echo "game-sfx: host=$os/$arch cpus=$cpus ram_mb=$ram_mb free_disk_mb=$disk_mb (CPU-only, no GPU needed)" >&2

    if [ ! -d "$TARGET_DIR" ] && [[ "$disk_mb" =~ ^[0-9]+$ ]] && [ "$disk_mb" -lt "$MIN_DISK_MB" ]; then
        echo "game-sfx: error: at least ${MIN_DISK_MB} MB free disk space is needed for the pinned checkout (found ${disk_mb} MB at $disk_probe)." >&2
        return 1
    fi
    return 0
}

check_tools() {
    local failed=0

    if command -v git >/dev/null 2>&1; then
        echo "game-sfx: git=$(git --version)" >&2
    else
        echo "game-sfx: error: git is required but not found on PATH (not installed automatically)." >&2
        failed=1
    fi

    if command -v node >/dev/null 2>&1; then
        local node_raw major minor patch
        node_raw="$(node -v 2>/dev/null || echo "")"
        echo "game-sfx: node=$node_raw" >&2
        if [[ "$node_raw" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
            major="${BASH_REMATCH[1]}"
            minor="${BASH_REMATCH[2]}"
            patch="${BASH_REMATCH[3]}"
            if [ "$major" -lt "$MIN_NODE_MAJOR" ] || { [ "$major" -eq "$MIN_NODE_MAJOR" ] && [ "$minor" -lt "$MIN_NODE_MINOR" ]; }; then
                echo "game-sfx: error: Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required (found ${node_raw}; >= ${MIN_NODE_MAJOR}.${REC_NODE_MINOR} recommended). Install Node.js manually and retry." >&2
                failed=1
            elif [ "$major" -eq "$MIN_NODE_MAJOR" ] && [ "$minor" -lt "$REC_NODE_MINOR" ]; then
                echo "game-sfx: note: Node.js ${node_raw} meets the >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} floor; >= ${MIN_NODE_MAJOR}.${REC_NODE_MINOR} is recommended upstream." >&2
            fi
        else
            echo "game-sfx: error: could not parse Node.js version from '$node_raw'." >&2
            failed=1
        fi
    else
        echo "game-sfx: error: Node.js (>= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}, ${MIN_NODE_MAJOR}.${REC_NODE_MINOR}+ recommended) is required but not found on PATH (not installed automatically)." >&2
        failed=1
    fi

    if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
        echo "game-sfx: ffmpeg=available ($(ffmpeg -version 2>/dev/null | head -n 1))" >&2
    else
        echo "game-sfx: ffmpeg=missing (optional: WAV/TypeScript export works without it; needed only for OGG/Opus export and video picture-scoring)" >&2
    fi

    return "$failed"
}

verify_checkout() {
    local dir="$1"
    [ -d "$dir/.git" ] || return 1
    local head status
    head="$(safe_git -C "$dir" rev-parse HEAD 2>/dev/null)" || return 1
    [ "$head" = "$LUMINA_SFX_COMMIT" ] || return 1
    for required in SKILL.md LICENSE catalog.json scripts/choose.mjs scripts/search.mjs scripts/remix.mjs scripts/install-sfx.mjs; do
        [ -f "$dir/$required" ] || return 1
    done
    status="$(safe_git -C "$dir" status --porcelain --untracked-files=no 2>/dev/null)" || return 1
    [ -z "$status" ] || return 1
    return 0
}

report_host_specs
check_tools

if [ "$CHECK_ONLY" -eq 1 ]; then
    if verify_checkout "$TARGET_DIR"; then
        echo "game-sfx: pinned checkout verified at $TARGET_DIR ($LUMINA_SFX_VERSION @ $LUMINA_SFX_COMMIT)" >&2
    else
        echo "game-sfx: pinned checkout not yet installed at $TARGET_DIR (will clone $LUMINA_SFX_VERSION @ $LUMINA_SFX_COMMIT on first run)" >&2
    fi
    exit 0
fi

if verify_checkout "$TARGET_DIR"; then
    echo "game-sfx: verified $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) at $TARGET_DIR" >&2
    echo "$TARGET_DIR"
    exit 0
fi

if [ -e "$TARGET_DIR" ]; then
    if [ -d "$TARGET_DIR/.git" ]; then
        dirty="$(safe_git -C "$TARGET_DIR" status --porcelain --untracked-files=no 2>/dev/null || echo "dirty")"
        if [ -n "$dirty" ]; then
            echo "game-sfx: error: existing checkout at $TARGET_DIR has local modifications; refusing to overwrite or run unverified files." >&2
            echo "game-sfx: remove or clean $TARGET_DIR (or set LUMINA_SFX_DIR to a fresh path) and retry." >&2
            exit 1
        fi
        existing_head="$(safe_git -C "$TARGET_DIR" rev-parse HEAD 2>/dev/null || echo "unknown")"
        echo "game-sfx: existing checkout at $TARGET_DIR is at $existing_head, expected $LUMINA_SFX_COMMIT; fetching pinned commit..." >&2
        safe_git -C "$TARGET_DIR" fetch --depth 1 "$LUMINA_SFX_REPO" "$LUMINA_SFX_COMMIT" >&2
        safe_git -C "$TARGET_DIR" checkout --detach FETCH_HEAD >&2
    else
        echo "game-sfx: error: $TARGET_DIR exists and is not a git checkout; refusing to overwrite." >&2
        exit 1
    fi
else
    parent_dir="$(dirname "$TARGET_DIR")"
    mkdir -p "$parent_dir"
    stage_dir="$(mktemp -d "$parent_dir/.lumina-sfx-stage.XXXXXX")"
    cleanup() { rm -rf "$stage_dir"; }
    trap cleanup EXIT

    echo "game-sfx: cloning LuminaBench/lumina-sfx $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) into $TARGET_DIR (no npm install)..." >&2
    safe_git init -q "$stage_dir" >&2
    safe_git -C "$stage_dir" remote add origin "$LUMINA_SFX_REPO" >&2
    safe_git -C "$stage_dir" fetch --depth 1 origin "$LUMINA_SFX_COMMIT" >&2
    safe_git -C "$stage_dir" checkout -q --detach FETCH_HEAD >&2

    if ! verify_checkout "$stage_dir"; then
        echo "game-sfx: error: fetched checkout failed pin verification (expected $LUMINA_SFX_COMMIT)." >&2
        exit 1
    fi

    mv "$stage_dir" "$TARGET_DIR"
    trap - EXIT
fi

if ! verify_checkout "$TARGET_DIR"; then
    echo "game-sfx: error: checkout at $TARGET_DIR failed verification for $LUMINA_SFX_COMMIT." >&2
    exit 1
fi

echo "game-sfx: ready $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) at $TARGET_DIR" >&2
echo "$TARGET_DIR"
