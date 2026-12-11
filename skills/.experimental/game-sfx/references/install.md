# Installation, pinning, and audit notes

## Host and tool requirements

| Requirement | Needed for | Check |
|---|---|---|
| `git` | fetching and verifying the pinned `LuminaBench/lumina-sfx` checkout | `git --version` |
| `Node.js >= 22.12` (`>= 22.20` recommended) | running Lumina SFX TypeScript scripts directly via native type stripping | `node -v` |
| `bash` | running `scripts/ensure_lumina_sfx.sh` | `bash --version` |
| ~250 MB free disk space | pinned studio checkout (~130 MB working tree + git pack) and temp WAV renders | `df -h` |
| `ffmpeg` + `ffprobe` (optional) | `--format ogg\|opus` export and `score-edit.mjs` video picture-scoring (not needed for WAV or TypeScript recipe export) | `ffmpeg -version && ffprobe -version` |

Everything runs offline on CPU—no GPU or cloud API key is needed.

If `git` or `node` is missing or too old, the skill reports the issue and stops. It never installs system packages on its own. Manual install links:
- Node.js 22+: <https://nodejs.org/> (or your version manager, e.g. `nvm` / `fnm` / `mise` / Homebrew `brew install node@22`)
- Git: <https://git-scm.com/downloads>
- FFmpeg (optional): <https://ffmpeg.org/download.html> (`brew install ffmpeg` on macOS, `sudo apt install ffmpeg` on Debian/Ubuntu)

## Pinned Lumina SFX checkout

`scripts/ensure_lumina_sfx.sh` fetches `https://github.com/LuminaBench/lumina-sfx.git` into `${LUMINA_SFX_DIR:-${XDG_CACHE_HOME:-~/.cache}/game-sfx/lumina-sfx}` at an exact reviewed commit:

- **Version:** `v1.5.0` plus one docs-only commit (README, `docs/`, artwork; no code changes)
- **Commit SHA:** `9ee63012e36b4d67a025a1a135750f980c511512`

Why a commit-pinned git checkout with **no `npm install`** (and not `npx skills add LuminaBench/lumina-sfx -g`):

- `package.json` in `lumina-sfx` has **zero runtime dependencies** (only devDependencies for TypeScript checking and the Vite demo). Running the studio scripts directly with Node 22+ skips `npm install` completely, eliminating npm lifecycle/postinstall risk.
- Pinning the full 40-character commit SHA prevents silent upstream drift or compromised tags. Every git command runs with `core.hooksPath=/dev/null` and `core.fsmonitor=false`.
- `ensure_lumina_sfx.sh` fails closed if tracked files in the cached checkout have been modified, if `adapters/`, `engine/`, `scripts/` or `recipes/` contain any file not in the pinned commit (untracked or gitignored; Lumina loads these with `import()` and copies adapter folders into games), or if `node_modules/` exists. Other folders are not checked, because Lumina writes there (`qa/output/`, `tasks/`).
- A cache on another commit is moved to the pin in place only if its `origin` is `LUMINA_SFX_REPO`, as for caches this script cloned. Any other directory at `LUMINA_SFX_DIR` is refused, so a wrong path cannot change an unrelated repo.
- The first run needs network access to fetch the pinned commit; everything after that runs offline.

## Static audit summary (`9ee63012e36b4d67a025a1a135750f980c511512`)

Static inspection of the pinned snapshot (3,607 git objects) found no telemetry, network exfiltration, obfuscated payloads, or prompt-injection text:
- **Composition:** 2,882 recipes in `recipes/` (2,589 backed by 443 embedded CC0-1.0 Base64 PCM16 recordings in `recipes/_recordings/`; 293 pure procedural DSP). All 443 `_recordings/*.ts` and 2,882 `recipes/*.ts` were checked for unexpected imports, `eval`, `new Function`, `fetch`, `child_process`, `fs`, and `process` access—zero findings.
- **Network:** No outbound calls in CLI scripts. `fetch()` appears only in client-side browser loaders (`engine/live-listening.ts`, `adapters/web-threejs/audio-helper.js`) for user-supplied local asset URLs. Local HTTP servers exist only in `qa/3d-bridge.mjs` and `qa/browser-listening.mjs` (`127.0.0.1`/`localhost`).
- **Subprocesses:** `child_process` (`execFile`/`spawn`/`spawnSync`, argument arrays only—no shell interpolation) is used only to re-invoke `node --experimental-strip-types`, run local `ffmpeg`/`ffprobe`, and execute local QA tests.
- **Note on executable recipes:** Lumina recipes are TypeScript modules loaded by Node (`import()`). Keeping the checkout pinned and unmodified ensures only reviewed code runs.

## Licensing (upstream `LICENSE`)

This skill does not bundle or relicense any Lumina SFX software or sound library files. Upstream uses a split license:
- **MIT:** `engine/`, `scripts/`, `adapters/`, `SKILL.md`, and docs. Include the MIT notice if you ship Lumina runtime or adapter code inside a game. `install-sfx.mjs` does not copy it, so copy `LICENSE` yourself.
- **Apache-2.0:** Measured SADIE II H3 headphone impulse responses in `engine/hrtf/` (University of York). Include `engine/hrtf/LICENSE.txt` and `engine/hrtf/NOTICE.md` if you bundle the HRTF table.
- **Lumina Open Game Audio License 1.0:** `recipes/`, `sources/`, and `catalog.json`. Royalty-free for personal and commercial games, apps, videos, and demos with no audio attribution required. Prohibits redistributing the recipe bank or rendered collection as a competing SFX pack, sample library, training dataset, or Agent Skill.

## Upgrading the pin

1. Inspect the upstream diff from `9ee63012e36b4d67a025a1a135750f980c511512` to the candidate commit (check `package.json`, `scripts/`, `engine/`, `adapters/`, `SKILL.md`, and `recipes/` for new dependencies, network/exec calls, or license changes).
2. Update `LUMINA_SFX_VERSION` and `LUMINA_SFX_COMMIT` in `scripts/ensure_lumina_sfx.sh`, plus the matching version and commit in `SKILL.md` and this file.
3. Run `python3 -m unittest discover -s . -p 'test_*.py'` inside the skill directory and verify end-to-end rendering on a test cue.
