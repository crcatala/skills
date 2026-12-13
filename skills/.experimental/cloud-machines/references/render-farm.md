# Render farm: a frame queue across machines

Render an animation, video or 3D scene by spreading its frames over several
boat machines and copying them back as they finish. It pays off when frames are
expensive: 48 frames of a Blender Cycles scene at 1080p took 43 minutes of
machine time, and came back in about 6.5 minutes on 10 machines.

`{baseDir}`, `<flags>` and `$WORK` mean the same as in [boat.md](boat.md).

## When to use it

Use it when all of these hold:

- The work is **many independent frames** (or tiles, or other items) and each
  one produces **files that must come back**.
- The renderer **runs on a CPU** under Linux x86-64 and can render a **range**
  of frames into a folder (`--from A --to B --out DIR`, or a small wrapper
  script that loops over one-frame calls). Blender (Cycles), compiled
  renderers and browser scenes (three.js) all work: see
  [Renderers](#renderers).
- Each frame depends only on its number (see [Renderers](#renderers) for games
  and browser scenes).

Don't use it for:

- **Jobs with no files to bring back** (tests, lint): use parallel `cloud.py
  run` from [boat.md](boat.md#one-job-commandsrun).
- **A GPU-only renderer** (CUDA, OptiX, Metal, Blender EEVEE): boat has no
  GPUs. Tell the user.
- **A big final render** (4K, high sample counts): it may need more machines
  than the limit, and one rented GPU can be faster and cheaper. GPUs elsewhere
  are outside this skill: give the user the numbers and let them choose. A
  common split is to iterate on boat at 720p and render the final once.

## How many machines

Billing is per second, so the count barely changes the cost. It trades wait
time against the limits (10 machines at once by default, 12 starts a minute on
the Standard plan) and against fixed costs that every range pays:

- **Copying a range back** takes about 3.3 s however small it is, and runs
  while the machine renders its next range (only the last copy adds to the
  wait). `boat exec` itself takes about 0.4 s.
- **Starting the renderer** for each range: about 1 s for headless Chromium,
  4–5 s for Blender to load a scene, more for heavy scenes.
- **This computer's download link** carries every frame: in testing, about
  15 MB/s in total however many machines sent. 446 MB of 720p frames took at
  least 30 s, so more than 4 machines did not help.

So the right count depends on **how expensive a frame is**, not on resolution.
Time a probe first (step 4), then:

| Seconds per frame on one machine | Behaviour | Machines |
|---|---|---|
| About 10 s or more (path tracing: Cycles, high samples) | Keeps improving, at about 70% efficiency | `frames × seconds_per_frame ÷ (0.7 × target_seconds)`, up to the limit |
| About 1 s or less (rasterized, browser, simple scenes) | Stops improving at about 8, sooner when frames are large | 4–8 |

Promise waits from the same 70%: 10 machines finish in about `frames ×
seconds_per_frame ÷ 7`, not `÷ 10`. Uneven machine speeds, the last partly
filled round of ranges and the fixed costs eat the rest (1080p Cycles: 2,588 s of
work, so 259 s on 10 machines in theory; it took 383 s).

Measured on boat's default 4-vCPU machines (one machine, then the best count):

| Scene | 720p per frame | 1080p per frame | Best wait |
|---|---|---|---|
| Blender Cycles, Classroom, 16 samples, denoised | 22 s | 54 s (47–110 s by machine) | 48 frames at 1080p: 383 s on 10 machines, 718 s on 4 |
| three.js in Chromium (software WebGL), Littlest Tokyo | 0.6 s | 1.0 s | 240 frames: 33 s (720p) and 47 s (1080p) on 8; 10 was no faster |
| A hand-tuned C++ renderer, 1.2 MB frames | 0.2 s | – | 360 frames: 31 s on 4; 8 and 10 were slower (download) |

Aim for about 15–30 s for a preview the user is waiting on, and minutes for a
final. Going over the limit takes preflight's `confirm` step, which shows the
user the estimate. More than 10 machines only helps heavy frames: say so when
asking. A user who renders heavy scenes often can raise their own limit with
`cloud.py config set --max-machines 16`, but only when they ask.

## Steps

**1. Preflight** with the count and a short time limit, since a render loop
rarely needs the default hours:

```bash
python3 {baseDir}/scripts/cloud.py preflight --machines 8 --hours 0.5
```

**2. Start the machines and wait for them.** Use `commands.new` with `--count`
(its flags already name and label the machines for `<task>`):

```bash
<commands.new> --count 8 > "$WORK/new.jsonl"
python3 {baseDir}/scripts/cloud.py machines --task <task> --count 8 > "$WORK/machines.json"
```

`machines` waits (up to 5 minutes; `--wait` changes that) until that many of
the task's machines are idle, then prints their `ids`. Startup varies: 10
machines were ready in 7 s once and 8 took 62 s another time. If it reports
`blocked`, use the machines that are up or delete the task's machines
(`cloud.py cleanup --task <task> --yes`).

**3. Push and set up every machine at once**, checking each exit code:

```bash
pids=()
for id in $(jq -r '.ids[]' "$WORK/machines.json"); do
  ( boat push "$id" . --to work &&
    boat exec "$id" --cwd work --timeout 600 -- bash -lc '<install and build>' ) \
    > "$WORK/setup-$id.log" 2>&1 & pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || echo "setup failed: $pid"; done
```

Download tools and assets from the machines (official release URLs, with a
sha256 check) rather than pushing them: every push uploads from this computer,
N times. Many machines downloading at once slow each other (a 39 MB file took
1 s on one machine and 18 s on ten). For a large scene, push and set up one
machine, then fork it ([boat.md](boat.md#pausing-and-forking-a-session)). A
slow install repeated across many renders is a case for a [project
snapshot](boat.md#project-snapshots).

**4. Probe one range** to check the output and time it:

```bash
python3 {baseDir}/scripts/cloud.py frames --task <task> --frames 0-4 --chunk 5 --use 1 \
  --out "$WORK/probe" -- './render --from {first} --to {last} --out {out}'
```

Look at a frame in `$WORK/probe/000000/` before rendering the rest. Take
`render_s ÷ 5` from the summary's `ranges` as seconds per frame (it includes
the start-up, so it errs high). Machines differ in speed by up to 1.8×, so
treat it as a rough figure. For heavy frames, probe 1–2 frames instead, so
the probe stays under `--timeout`. If it calls for far fewer machines, delete
the extras (`boat delete <id> --yes`); for more, ask the user and run
preflight again for the extra count.

**5. Render everything:**

```bash
python3 {baseDir}/scripts/cloud.py frames --task <task> --frames 360 --seconds-per-frame 0.6 \
  --out "$WORK/frames-1" -- './render --from {first} --to {last} --out {out}' \
  > "$WORK/frames-1.json" 2> "$WORK/frames-1.log"
```

- The command runs in `--cwd` (default `work`) with `bash -lc`. `{first}` and
  `{last}` are the inclusive frame range, and `{out}` is a fresh folder the
  command must write into (`{chunk}`, the range's padded first frame, is
  optional). Quote the command as one string.
- **Its exit code decides success.** Don't end it with a filter such as `|
  grep …`: a filter that matches nothing marks a good range as failed. Send
  output you don't need to `> /dev/null`.
- **Always pass `--seconds-per-frame`** from the probe. It sizes ranges to
  about 20 s of work, with at least 2 per machine. Without it there are about
  4 per machine whatever a frame costs: cheap frames waste time on fixed
  costs, and heavy ones can run past `--timeout` (6 frames at 100 s is a
  10-minute range). `--chunk` sets the size outright instead. `--use N` uses
  only N of the task's machines.
- Each finished range is copied back to `<out>/<first frame>/` while that
  machine renders its next one. A failed range is retried once (`--attempts`),
  on another machine while one is free. A machine whose last two ranges
  failed (render, copy or empty output) is dropped. Logs go to `<out>-logs/`.
- `--out` must be a new or empty folder, so frames from an earlier run can't
  mix in. Run one `frames` at a time per task: two runs on the same machines
  share the remote `--remote-out` folder.
- Each range has `--timeout` seconds (600 at most, `0` for none). Keep ranges
  well under that.
- It prints a JSON summary, with `render_s`, `copy_s` and `back_at` for each
  range, and exits 0 only if every range came back. Run it in the background
  if it may outlast your shell's time limit.

**6. Check and assemble.** Count the frames (`find "$WORK/frames-1" -type f |
wc -l`), look at a few, and compare one with a local render when pixels must
match. Compare decoded pixels (`ffmpeg -i f.png -f md5 -`), not file hashes:
Blender writes the render date into PNG metadata, and Cycles on the CPU can
differ by one level in a few pixels between runs. Name frame files by their
zero-padded absolute frame number so they sort across folders. Then encode
locally:

```bash
ffmpeg -framerate 24 -pattern_type glob -i "$WORK/frames-1/*/*.png" -c:v libx264 -pix_fmt yuv420p "$WORK/movie.mp4"
```

Write frames compressed (PNG, or raw frames through zstd): copying back is part
of the wait.

**7. Iterate on warm machines.** Rerunning on machines that are already set up
skips startup and setup (about 1–2 minutes). Push the change, rebuild if
needed, and run `frames` again with a new `--out`. `boat push` does not delete
removed files remotely. The machines end at the time limit from preflight. If
the user steps away, delete them rather than paying for idle time.

**8. Clean up** when done: `python3 {baseDir}/scripts/cloud.py cleanup --task
<task> --yes`, then `cloud.py status`, as in SKILL.md.

## Renderers

**Blender (Cycles on the CPU).** Download the official Linux tarball from
download.blender.org and check its sha256. The plain image needs `libxi6
libxxf86vm1 libxfixes3 libxrender1 libgl1 libegl1 libxkbcommon0 libsm6 libice6`
first (about 40–60 s with apt). Put the render settings in the `.blend`, or in a
`--python` script that runs before `-a`:

```bash
./blender/blender -b scene.blend --python settings.py -o "$PWD/{out}/f_####" -s {first} -e {last} -a > /dev/null
```

Every range reloads the scene (4–5 s for a 70 MB scene), so give each range
several frames when frames are short. EEVEE and Workbench need a GPU.
Baku (a warm, agent-driven headless Blender) rendered at the same speed in
testing and spent about 15 s warming up on every `render.sequence` call, so
it brings nothing to the farm itself. Use it when an agent is building or
editing the scene.

**Browser scenes (three.js, WebGL).** Expose a function that draws frame N
from N alone (animation time is `N ÷ fps`, randomness seeded), then drive
headless Chromium with Playwright: start one browser per range, call the
function for each frame and screenshot the canvas (create the renderer with
`preserveDrawingBuffer: true`). Chromium falls back to software WebGL
(SwiftShader) on boat; launch it with `--use-angle=swiftshader
--enable-unsafe-swiftshader`. Serve the page over a local HTTP server, since
modules don't load from `file://`. Avoid WebGPU headless. The image's Node is
on `PATH` under `bash -lc`. Install the browser with `npx playwright
install-deps chromium` (sudo) and `npx playwright install chromium` (25–50 s).

**Games.** Frames must not depend on earlier frames being played. Record a
replay (inputs, random seed, fixed physics step) and let each range fast-forward
to its first frame, or save the state at range boundaries. Give each machine
long contiguous ranges so it fast-forwards less. Live play is not a render
farm job.
