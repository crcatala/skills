# Research: render farms on boat.dev (December 2026)

Benchmarks behind the [`cloud-machines`](../../../skills/.experimental/cloud-machines/SKILL.md)
skill's render-farm recipe ([references/render-farm.md](../../../skills/.experimental/cloud-machines/references/render-farm.md)).
Kept outside the skill directory so agents using the skill don't load it. The
recipe holds only the conclusions an agent needs. These are the numbers, the
method and the open questions.

- [results.csv](results.csv): every timed run.
- [kit/](kit/): the scripts that ran, to repeat the measurements
  ([Reproducing](#reproducing)).

## Why

boat.dev's post ["You shouldn't rent a GPU to render this movie"](https://boat.dev/blog/cpu-vs-gpu-rendering)
(12 December 2026) reported that 8 boat CPU machines returned all 360 frames of
a 720p animation in 14.2 s, faster and cheaper than a rented RTX 4090 or 5090,
because GPU rentals spend most of their time on setup and transfer. We wanted to
know how the skill's generic `cloud.py frames` queue does on boat with ordinary
renderers, how many machines help at 720p and 1080p, and whether the skill's
default limit of 10 machines should rise to 16.

## Setup

- **Machines:** boat's default size: 4 vCPUs (AMD EPYC, AVX-512), 7 GB RAM,
  Ubuntu 24.04, plain image (no snapshot), in an environment with "safe for
  third parties" on. boat CLI 1.0.151. Standard plan limits: 12 starts a
  minute, 60 an hour, 200 a day.
- **Controller:** this repository's `cloud.py frames` (dynamic queue, each
  range copied back with `boat scp` while the machine renders the next),
  running on a Linux desktop. Ranges were the default then: about 4 per
  machine.
- **Wall time** is from handing out the first range to the last frame being
  back on the controller. Machines were already up and set up, except in the
  cold race.

| Renderer | Version and source | Scene |
|---|---|---|
| Blender Cycles (CPU) | 4.5.17 LTS, download.blender.org tarball | Classroom (Blender demo files, 70 MB), 16 samples, OIDN denoising, a 0.6 m camera truck over 48 frames ([bench.py](kit/remote/blender/bench.py)) |
| three.js in headless Chromium | three 0.187.0, Playwright 1.66.0, Node 24 from the image | The three.js "animation / keyframes" example, Littlest Tokyo (Glen Fox, CC-BY 4.0), driven by frame number ([index.html](kit/remote/three/index.html)) |
| Landfall | boat's own scene and C++ renderer from the post's `landfall.zip`, `v13/cpu` worker | 360 frames, 720p, 4 samples, every frame checked against reference hashes |
| Baku | 0.6.0 (bundles Blender 5.3), against stock Blender 5.3.1 | Classroom prepared at 1080p with the same settings |

## Results

### Seconds per frame on one machine

| Scene | 720p | 1080p |
|---|---|---|
| Blender Cycles, Classroom | 22.5 s | 54 s (47–110 s on different machines) |
| three.js, Littlest Tokyo (SwiftShader WebGL) | 0.61 s | 1.03 s |
| Landfall | 0.20 s (renderer alone: 0.14 s) | – |

### Wall time by machine count

| Run | 1 | 2 | 4 | 8 | 10 |
|---|---|---|---|---|---|
| Blender 720p, 48 frames | (18 min est.) | | 293 s | 184 s | 169 s |
| Blender 1080p, 48 frames | (43 min est.) | | 718 s | 422 s | 383 s |
| three.js 720p, 240 frames | 153 s | | 53 s | 33 s | 34 s |
| three.js 1080p, 240 frames | 254 s | | 74 s | 48 s | 47 s |
| Landfall 720p, 360 frames (446 MB) | 85 s | 58 s | 31 s | 37 s | 33 s |

One-machine Blender figures are the summed range times of the 4-machine run.

### Fixed costs

| Cost | Measured |
|---|---|
| `boat exec … true` | 0.40–0.47 s |
| `boat scp -r` of 1 KB | 3.2–3.5 s |
| Copy-back throughput to the controller | about 10 MB/s per stream, about 15 MB/s in total however many streams |
| Renderer start for each range | Chromium plus scene 0.4–0.5 s; Landfall `render.py` recompiles its reader, about 2.5 s; Blender loads Classroom in 4–5 s |
| 10 machines from `boat new --count` to idle | 6.7 s (a later batch of 8 took 62 s) |
| Push the 9 KB kit to 10 machines | 3.5 s |
| apt X11/GL libraries | 37 s on one machine, 63 s on ten at once |
| Landfall download and unpack | 1 s on one machine, 17.6 s on ten |
| Blender 4.5 tarball plus Classroom | 15 s on one, 42 s on ten |
| Playwright Chromium (`install-deps` and `install`) | 25 s on one, 50 s on ten |

### Cold race, as in boat's post

8 fresh machines for Landfall, from `boat new` to the last verified frame on
the controller: **148.8 s** (startup 62 s, push 3 s, setup 4 s, render and copy
79 s). The post reports 14.2 s with its own controller, which streams frames
through a custom compressed transport rather than one `boat scp` per range. On
warm machines the same 8-machine run took 36.6 s.

## Findings

1. **Machine count is about seconds per frame, not resolution.** Heavy frames
   (Cycles, 20–110 s) kept improving up to 10 machines, at about 70%
   efficiency (1080p: 2,588 s of work, so 259 s on 10 in theory; it took
   383 s, and 718 s on 4). Light frames
   (under about 1 s) stopped improving at about 8 machines, and Landfall at 4.
   So raising the default limit to 16 helps only heavy renders. We kept 10 and
   documented when to ask for more.
2. **Every range pays fixed costs**: about 3.3 s per `boat scp`, 0.4 s per
   `boat exec` and the renderer's start-up. With about 4 ranges per machine,
   light frames at 10 machines made 6-frame ranges, and the summed range time
   grew 1.8× (three.js 720p: 147 → 263 s; Landfall: 73 → 182 s). This led to
   `--seconds-per-frame`, which sizes ranges to about 20 s of work with at least
   2 per machine.
3. **The controller's download link caps light renders.** Landfall's 446 MB
   arrived at about 15 MB/s in total, so 8 and 10 machines were slower than 4,
   with single copies taking up to 25 s (59 s in the cold race).
4. **Machines differ a lot.** The same 2-frame Blender range took 43 s on one
   machine and 63 s on another in one run, and 1080p frames ranged from 47 s to
   110 s across sessions. The slowest machine sets the finish, which is why the
   queue keeps at least 2 ranges per machine. Comparisons need the same
   machines in the same run.
5. **Software WebGL works.** Chromium on boat runs WebGL through SwiftShader
   (`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))`), renders
   Littlest Tokyo correctly, and gives byte-identical frames when re-rendered.
6. **Blender's PNGs differ between runs** because of date metadata, and Cycles
   on the CPU differs by one level in a few pixels (PSNR 76 dB). Compare decoded
   pixels.
7. **A filter at the end of a render command breaks it.** `… | grep "^Time:"`
   failed every range under Blender 5.3, which prints that line differently,
   so the queue counted good renders as failures. The recipe now says to send
   unwanted output to `/dev/null` instead.

## Baku

[Baku](https://anoma.ly/baku) ([anomalyco/baku](https://github.com/anomalyco/baku),
GPL-3.0) is a headless Blender for agents: a warm daemon per named session,
driven by the `ba` CLI or an MCP server, with scene edits written in
Psychoscript (bpy-style JavaScript, no Python), rollback and snapshots. 0.6.0
bundles Blender 5.3 as a library.

**On boat:** the installer verifies an ed25519 signature on its checksums,
needs `zstd`, OpenSSL 3 and the usual X11/GL libraries, and took 18 s
(335 MB). No GPU, so sessions report `gpu: NONE` and Cycles runs on the CPU in
the session process. A session opened in one `boat exec` survives for the next
(the daemon is not tied to the exec), and shuts down after 600 s idle. A farm
range is `ba --session NAME render.sequence --out_dir DIR --frame_start A
--frame_end B --device CPU`. The output includes `steady_frame_ms`,
`warmup_ms` and per-frame brightness and blank-frame flags.

| Same machine, 1080p Classroom, 16 samples | Per frame | Fixed cost per call |
|---|---|---|
| Stock Blender 4.5.17 | about 85 s | scene load 4–5 s, first frame 1–2 s slower |
| Stock Blender 5.3.1 | about 88 s (from timestamps; its log filter failed) | similar |
| Baku 0.6.0, warm session | 86 s steady | 14.5 s `warmup_ms` on every `render.sequence` call |

On the same 4 machines, 24 frames at 2 per range: stock 5.3.1 took 646 s, then
Baku took 522 s. Range times were 155–223 s for stock and 160–184 s for Baku.
One machine was unchanged (496 s and 489 s summed), and the other three
were about 20% faster in the second run. Stock ran first, so the gain may come
from the machines speeding up, not from Baku. Frames were identical (PSNR
89 dB).

**Conclusion:** Baku renders Cycles at stock speed and adds a larger per-call
warm-up than stock Blender's scene load, so it is not a reason to change the
farm recipe. One-frame ranges would be worse with it. Its value is the
agent-facing editing loop. The recipe says this in two sentences.

## What changed in the skill

- `cloud.py frames`: `--use N`, per-range `render_s`, `copy_s` and `back_at`
  in the summary, and `--seconds-per-frame` range sizing (findings 2 and 4).
- After an independent review of the PR: every range settles even when a
  thread hits an unexpected error (it used to hang the run, or report `done`
  with ranges missing); a failed range goes to another machine while one is
  free; copy failures count toward dropping a machine; `--out` must be new;
  the arguments are checked more strictly.
- `references/render-farm.md`: the guessed resolution table was replaced by
  the measured one and the "seconds per frame" rule. It also gained the fixed
  costs, the filter pitfall, pixel comparison, and setup notes for Blender,
  browser scenes and games.
- The default limit stays at 10 machines.

## Open questions

- **Baku ordering:** rerun `kit/drive-baku.sh` with `BAKU_FIRST=1` to see
  whether the 19% follows the order or Baku.
- **`--seconds-per-frame` in practice:** rerun three.js at 8–10 machines with it
  (expected: 12-frame ranges, closer to the summed time of the 1-machine run).
- **16 machines for heavy frames:** Blender at 1080p might drop from 383 s to
  roughly 4 minutes, if the 70% efficiency measured at 10 machines
  holds. That needs the user's confirmation (over the limit) and 16 starts
  within the per-minute allowance.
- **A cheaper copy path:** `boat scp` costs about 3.3 s per call. Batching
  ranges into one copy, or streaming a tar over another channel, could cut
  the tail and help light frames. boat's post used its own transport.
- **Setup cost:** a project snapshot with Blender or Chromium installed would
  skip 40–60 s of setup per batch. It is worth measuring for repeated renders.

## Reproducing

Needs the `boat` CLI signed in and `cloud.py preflight` returning `ready`. Both
drivers take their boat flags from preflight and delete their machines on
exit.

```bash
OUT=$(mktemp -d) docs/research/cloud-machines-render-benchmark/kit/drive.sh        # ~60 min, ~9.5 machine-hours
OUT=$(mktemp -d) docs/research/cloud-machines-render-benchmark/kit/drive-baku.sh   # ~25 min, 4 machines
```

`kit/remote/` is what gets pushed to each machine: setup scripts that download
pinned releases (sha256-checked) and the Blender and three.js render scripts.
`kit/analyze.py RESULTS_DIR` prints the table in [results.csv](results.csv), and
`kit/showlog.py` reads a range's log from `<out>-logs/`. The Landfall pin is
`landfall.zip` as published with the post. Its renderer runs prebuilt binaries
from boat, so run it only on cloud machines.
