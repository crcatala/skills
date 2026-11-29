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

# The commit is one docs-only commit (README, docs/, artwork) past the v1.5.0 tag.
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

# Folders whose files Lumina loads with import() or copies into a game
# (install-engine.mjs copies adapter folders recursively). Any file here that is
# not in the pinned commit, untracked or gitignored, fails verification. Other
# folders are left alone because upstream writes into them (qa/output/, tasks/).
CODE_DIRS=(adapters engine scripts recipes)

# verify_checkout DIR: return 0 if DIR is exactly the pinned commit. On failure,
# VERIFY_REASON says why, and VERIFY_STATE is "wrong_head" when the only problem
# is that HEAD is on another commit (an older pin that can be updated in place).
VERIFY_REASON=""
VERIFY_STATE=""
verify_checkout() {
    local dir="$1" head status extra
    VERIFY_REASON=""
    VERIFY_STATE=""
    if [ ! -d "$dir/.git" ]; then
        VERIFY_REASON="is not a git checkout"
        return 1
    fi
    if ! head="$(safe_git -C "$dir" rev-parse HEAD 2>/dev/null)"; then
        VERIFY_REASON="has no readable HEAD"
        return 1
    fi
    if ! status="$(safe_git -C "$dir" status --porcelain --untracked-files=no 2>/dev/null)" || [ -n "$status" ]; then
        VERIFY_REASON="has local modifications to tracked files"
        return 1
    fi
    if ! extra="$(safe_git -C "$dir" status --porcelain --untracked-files=all --ignored -- "${CODE_DIRS[@]}" 2>/dev/null)"; then
        VERIFY_REASON="could not be checked for extra files"
        return 1
    fi
    if [ -n "$extra" ]; then
        VERIFY_REASON="has files that are not in the pinned commit (first: ${extra:3}); these would be loaded or copied into games"
        VERIFY_REASON="${VERIFY_REASON%%$'\n'*}"
        return 1
    fi
    if [ -e "$dir/node_modules" ]; then
        VERIFY_REASON="contains node_modules/ (npm install must never run in this checkout)"
        return 1
    fi
    if [ "$head" != "$LUMINA_SFX_COMMIT" ]; then
        VERIFY_REASON="is at $head, expected $LUMINA_SFX_COMMIT"
        VERIFY_STATE="wrong_head"
        return 1
    fi
    for required in SKILL.md LICENSE catalog.json scripts/choose.mjs scripts/search.mjs scripts/remix.mjs scripts/install-sfx.mjs; do
        if [ ! -f "$dir/$required" ]; then
            VERIFY_REASON="is missing $required"
            return 1
        fi
    done
    return 0
}

# Only a checkout this script created (origin is LUMINA_SFX_REPO) may be moved
# to the pinned commit in place; anything else could be an unrelated repo.
updatable_in_place() {
    local origin
    [ "$VERIFY_STATE" = "wrong_head" ] || return 1
    origin="$(safe_git -C "$TARGET_DIR" config --get remote.origin.url 2>/dev/null || true)"
    [ "$origin" = "$LUMINA_SFX_REPO" ]
}

refuse_existing() {
    echo "game-sfx: error: $TARGET_DIR $VERIFY_REASON; refusing to use or overwrite it." >&2
    echo "game-sfx: remove $TARGET_DIR (or set LUMINA_SFX_DIR to a fresh path) and retry." >&2
    exit 1
}

report_host_specs
check_tools

if [ "$CHECK_ONLY" -eq 1 ]; then
    if verify_checkout "$TARGET_DIR"; then
        echo "game-sfx: pinned checkout verified at $TARGET_DIR ($LUMINA_SFX_VERSION @ $LUMINA_SFX_COMMIT)" >&2
    elif [ ! -e "$TARGET_DIR" ]; then
        echo "game-sfx: pinned checkout not yet installed at $TARGET_DIR (first run will clone $LUMINA_SFX_VERSION @ $LUMINA_SFX_COMMIT; needs network access)" >&2
    elif updatable_in_place; then
        echo "game-sfx: checkout at $TARGET_DIR $VERIFY_REASON (next run will update it to the pin; needs network access)" >&2
    else
        if [ "$VERIFY_STATE" = "wrong_head" ]; then
            VERIFY_REASON="$VERIFY_REASON and its origin is not $LUMINA_SFX_REPO"
        fi
        refuse_existing
    fi
    exit 0
fi

if verify_checkout "$TARGET_DIR"; then
    echo "game-sfx: verified $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) at $TARGET_DIR" >&2
    echo "$TARGET_DIR"
    exit 0
fi

if [ -e "$TARGET_DIR" ]; then
    if updatable_in_place; then
        echo "game-sfx: existing checkout at $TARGET_DIR $VERIFY_REASON; fetching pinned commit..." >&2
        safe_git -C "$TARGET_DIR" fetch --depth 1 origin "$LUMINA_SFX_COMMIT" >&2
        safe_git -C "$TARGET_DIR" checkout -q --detach FETCH_HEAD >&2
    else
        if [ "$VERIFY_STATE" = "wrong_head" ]; then
            VERIFY_REASON="$VERIFY_REASON and its origin is not $LUMINA_SFX_REPO"
        fi
        refuse_existing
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
        echo "game-sfx: error: fetched checkout failed pin verification: it $VERIFY_REASON." >&2
        exit 1
    fi

    # Another run may have installed the cache while this one was cloning.
    # Use that one if it verifies; the EXIT trap removes this run's copy.
    if [ -e "$TARGET_DIR" ]; then
        if verify_checkout "$TARGET_DIR"; then
            echo "game-sfx: another run installed $TARGET_DIR meanwhile; using it" >&2
            echo "game-sfx: ready $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) at $TARGET_DIR" >&2
            echo "$TARGET_DIR"
            exit 0
        fi
        refuse_existing
    fi

    mv "$stage_dir" "$TARGET_DIR"
    # If another run won the race in the moment before mv, mv nests this copy
    # inside the other one; remove it.
    nested="$TARGET_DIR/$(basename "$stage_dir")"
    if [ -e "$nested" ]; then
        rm -rf "$nested"
        echo "game-sfx: another run installed $TARGET_DIR meanwhile; using it" >&2
    fi
    trap - EXIT
fi

if ! verify_checkout "$TARGET_DIR"; then
    echo "game-sfx: error: checkout at $TARGET_DIR failed verification: it $VERIFY_REASON." >&2
    exit 1
fi

echo "game-sfx: ready $LUMINA_SFX_VERSION ($LUMINA_SFX_COMMIT) at $TARGET_DIR" >&2
echo "$TARGET_DIR"
