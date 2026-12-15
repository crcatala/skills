---
name: game-sfx
description: "Find, sculpt, layer, export, and wire offline game sound effects using the pinned Lumina SFX studio (Lumina / Lumina SFX / lumina sound effects). Use when explicitly invoked for game SFX, Foley, footsteps, UI clicks, switches, swipes, alerts, weather, ambience loops, vehicles, impacts, weapons, 3D/binaural headphone audio, or picture-scoring gameplay demos into Web/Three.js, Godot, Unity, Unreal, Python/Pygame, or WAV/OGG/Opus. Not for music composition or speech/TTS."
compatibility: "Needs git, Node.js >= 22.12 (22.20+ recommended), bash, and ~250 MB free disk space for the pinned LuminaBench/lumina-sfx checkout (no npm install), and network access on the first run to clone it. Optional: ffmpeg and ffprobe for OGG/Opus export and video picture-scoring."
disable-model-invocation: true
argument-hint: "[sounds, game engine/path, or scene brief]"
---

# Game SFX (Lumina SFX)

Use the pinned [Lumina SFX](https://github.com/LuminaBench/lumina-sfx) studio (**v1.5.0** plus one docs-only commit, `9ee63012e36b4d67a025a1a135750f980c511512`) to find, sculpt, layer, verify, and install realistic game sound effects offline (after a one-time clone) without running `npm install` or trusting unpinned upstream changes.

`{baseDir}` below means the directory containing this `SKILL.md`.

**Scope:** Non-music, non-speech game sound effects, Foley, UI feedback, footsteps, ambience loops, 3D/binaural listening scenes, and gameplay-video picture scoring. Not for composing music scores or generating speech/TTS—say so if asked for those.

## 1. Preflight: verify host specs and pinned checkout

Before searching or rendering, run the preflight and bootstrap script:

```bash
LUMINA_DIR="$({baseDir}/scripts/ensure_lumina_sfx.sh)"
```

What this checks and does (diagnostic summary prints to stderr; stdout is only the verified checkout path):
- Checks host specs (OS/arch, CPU cores, RAM, free disk >= 250 MB; everything runs on CPU—no GPU required).
- Verifies required `git` and `node >= 22.12` (advises upgrading if `< 22.20`), plus optional `ffmpeg`/`ffprobe` (only needed for OGG/Opus export and video picture-scoring; WAV and TypeScript recipe export work without them).
- Clones or verifies `LuminaBench/lumina-sfx` at exact commit `9ee63012e36b4d67a025a1a135750f980c511512` into `${LUMINA_SFX_DIR:-${XDG_CACHE_HOME:-~/.cache}/game-sfx/lumina-sfx}` with git hooks disabled (`core.hooksPath=/dev/null`) and **never runs `npm install`**. The first run needs network access.
- Fails closed if `git` or `node` is missing/too old, disk space is too low, or the cached checkout has modified tracked files, extra files under `adapters/`, `engine/`, `scripts/` or `recipes/`, or a `node_modules/` folder. It also refuses a directory that is not a git checkout, or one on another commit whose `origin` is not the Lumina repo. A cache it cloned earlier for an older pin is updated to the current pin in place.

Pass `--check-only` to inspect machine specs, tool availability and any existing cache without cloning; it exits non-zero when the next run would refuse the cache. If a required system tool (`git` or `node`) is missing, report it with the manual install guidance from [references/install.md](references/install.md) and **stop**—never install system packages automatically.

## 2. Consult upstream guide and select sounds

Run all studio commands from `"$LUMINA_DIR"` and pass **absolute paths** to `--project` or `--dest`.

For advanced workflows (3D listening scenes, animation-driven footsteps, video picture-scoring, or authoring custom recipes), read `"$LUMINA_DIR/SKILL.md"` and the relevant guide under `"$LUMINA_DIR/references/"` before executing.

Common commands (run offline from `"$LUMINA_DIR"`):

| Task | Command |
|---|---|
| Pick the closest clean single cue | `node scripts/choose.mjs "<short audible brief>" --isolated` |
| Search catalog by intent | `node scripts/search.mjs --intent "<query>" --isolated --json` (add `--loop` for loops, `--clean` to exclude flagged cues) |
| Sculpt / retime / export WAV | `node scripts/remix.mjs <source-id> --id <new-id> --space small_room --wetness 0.25 --format wav --dest /abs/path/to/game/audio` |
| Render a multi-layer or 3D scene JSON | `node scripts/remix.mjs --spec /abs/path/design.json --clean --format wav --dest /abs/path/to/game/audio` |
| Install recipes + adapter into a game | `node scripts/install-sfx.mjs <id> [id...] --clean --project /abs/path/to/game` (explicit `--engine web\|godot\|unity\|unreal\|python\|wav`) |
| Render or wire footsteps | `node --experimental-strip-types scripts/footsteps.mjs ...` (see `"$LUMINA_DIR/references/footsteps.md"`) |
| Score a gameplay video / trailer | `node --experimental-strip-types scripts/score-edit.mjs ...` (requires `ffmpeg`; see `"$LUMINA_DIR/references/launch-audio.md"`) |

Selection defaults:
- Start with `--isolated` or `--clean` for foreground game cues so field recordings with incidental background speech, traffic, or room noise are excluded.
- Try the closest complete performance alone before layering; add extra layers only for distinct events or perspectives.
- Prefer WAV masters first; encode OGG/Opus only when requested and `ffmpeg` is available.

## 3. Verify and hand off

- For any sculpted, layered, or custom `.ts` recipe installed into a game, run QA from `"$LUMINA_DIR"` before finishing:

  ```bash
  node --experimental-strip-types --disable-warning=ExperimentalWarning qa/run.mjs --file /abs/path/to/recipe.ts --both-levels --extremes
  ```

- If `install-sfx.mjs` installed Lumina **TypeScript runtime or adapter code** (anything beyond rendered WAV/OGG/Opus files), copy `"$LUMINA_DIR/LICENSE"` next to it as `LUMINA-SFX-LICENSE` and confirm the file is there. The upstream installer copies the HRTF `LICENSE.txt`/`NOTICE.md` but not the MIT notice.
- Confirm the exact output files exist in the target game directory, check durations/loop flags/channel counts, and wire playback into the game's actual events only if requested.
- Do **not** claim you listened to or judged the audio by ear if you only ran CLI checks or inspected files/metrics; tell the user what to audition.

## Safety, supply-chain, and licensing rules

- **Stay pinned:** Never run `npm install` inside `"$LUMINA_DIR"` and never run unpinned `npx skills add LuminaBench/lumina-sfx`. To upgrade the pin, review the upstream diff first and follow [references/install.md](references/install.md).
- **Keep the game repo clean:** Never copy or commit the cached `"$LUMINA_DIR"` checkout into a game project. Install only the selected assets/recipes the game uses.
- **Respect Lumina SFX's split license (`$LUMINA_DIR/LICENSE`):**
  - Rendered sounds (`WAV`/`OGG`/`Opus`) and recipes shipped inside personal or commercial games, apps, videos, and demos are **royalty-free with no audio credit required**.
  - If you install Lumina's **TypeScript runtime or adapter code** into a project, keep its **MIT** notice (see the handoff step in section 3).
  - If you bundle the **measured HRTF headphone table** (`engine/hrtf/`), keep its **Apache-2.0** `LICENSE.txt` and `NOTICE.md`.
  - **Do not** redistribute Lumina's recipe bank or rendered sounds as a competing SFX pack, sample library, training dataset, or Agent Skill.

Any additional text supplied when this skill was invoked (a trailing `ARGUMENTS:` line, or a user message following these instructions) is extra context or instructions for this task; apply it.
