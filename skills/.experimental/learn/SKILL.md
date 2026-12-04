---
name: learn
description: "Learn a general topic or a codebase as a game-style skill tree. Maps the topic into nodes with prerequisites, teaches each node with plain, explanation-first answers at the user's pace, marks a node done on the user's word with an optional boss-fight check for a star, and keeps progress in a local tree.json plus an HTML map that can be reopened and resumed later."
compatibility: "python3 3.8+ (standard library only). Writes to ~/learning/ or LEARN_HOME. No network access of its own."
disable-model-invocation: true
---

# Learn

Turn a topic into a skill tree, then teach it one node at a time. The user leads: you
explain, they say when they've got it, and quizzes happen only when they ask for a
boss fight. Progress lives in a JSON file and an HTML map they can open any time.

In the commands below, `{baseDir}` is the directory containing this SKILL.md.

## Requirements

`python3 --version` must print 3.8 or newer. If it doesn't, say Python 3 is needed and stop.

## Where trees live

Each topic gets one folder: `~/learning/<slug>/` holding `tree.json` (the state) and
`tree.html` (the map, rewritten by the script after every change). `LEARN_HOME`
overrides `~/learning`. The slug is lowercase words joined by `-`: `postgres-internals`,
or for a codebase `<repo>-<area>` such as `myapp-auth`. Never write tree files inside a
codebase being learned. `python3 {baseDir}/scripts/tree.py path <slug>` prints the path.

## Start

Read what the user typed after `/learn`:

- **Nothing, or "list":** run `tree.py list`. Offer to resume one or start a new topic.
- **A topic that matches an existing slug:** go to Resume.
- **A new topic:** go to Map. It is a **codebase** topic when they name a repo, a path,
  "this repo" or a part of the current project; otherwise it is a **general** topic.

## Map a new topic

1. **Goal.** Read why they want it from the conversation (using it, changing it,
   reviewing, debugging, curiosity). If that isn't clear, ask one short question. The
   goal decides which nodes exist and how deep they go.
2. **Ground it.**
   - Codebase: read before you map. README, layout, entry points, then the modules
     for the area asked about. Record `git rev-parse HEAD`. Nodes are real concepts in
     this code, and `refs` are real paths (`src/auth/session.ts:40`).
   - General: map from what you know. For niche or fast-moving topics, check sources
     first and put them in `refs`.
3. **Build the tree.** 8–20 nodes (fewer for a narrow topic), 2–5 levels deep, grouped
   into 2–5 branches. One node is one idea that takes about 5–15 minutes to teach.
   `requires` lists only direct, real prerequisites: don't hang everything off the
   root. Include the foundations; the user can mark the ones they know. File format:
   [references/tree-format.md](references/tree-format.md).
4. **Save and draw.** Write `tree.json`, run `tree.py render`, show the text map it
   prints and give the absolute path to `tree.html`.
5. **Placement.** Ask which nodes they already know. They can name them, say "place me"
   (you ask 2–3 quick questions, one at a time, and mark from the answers), or skip.
   Mark known nodes `understood` with the note `known at start`.
6. **First pick.** Recommend one available node in one line with the reason. They can
   pick a different one, including any node in another branch.

## Teach a node

Run `tree.py set <tree> <id> learning`, then teach explanation-first:

- **Decide what they should leave with:** two or three things for this node, chosen by
  their goal. Skip what they already know.
- **Smallest complete answer first.** Name the thing, give its common name, and say
  what it is in general terms in one to three sentences. Then tie it to their case ("in
  this repo, X does ..."). Then stop.
- **Add one layer per reply when they ask:** how it works (the concrete mechanism),
  why it is built that way (the problem it solves and the trade-off), then edge cases.
- **Show, don't only tell.** Open the code, run it, show the diff or the output. For
  anything with three or more moving parts, draw a short series of diagrams where each
  one redraws the last and adds one part, not one diagram with everything. Use Mermaid
  or ASCII for flows. For spatial ideas, use an image tool or a small HTML demo if the
  session has one.
- **Pick the format by the content:**

  | Content | Format |
  |---|---|
  | Code behavior | Real code, run it, predict-then-run when they want to try |
  | Architecture, flows | A diagram built up step by step |
  | Spatial or visual ideas | An image or a small interactive demo |
  | Facts, commands, vocabulary | A short list or table they can come back to |
  | Trade-offs, judgment | A concrete scenario with the choice and its reason |

- **Codebase:** read the code before you explain it and cite `path:line`. When the
  reason for a design isn't in the code, the history or the docs, say how sure you are
  and what you based it on.
- **General:** say when you're unsure. Check a source for facts that change.
- **No quizzes while teaching.** Don't ask them to say it back. Skip pacing lines ("this
  is the tricky part", "pause here") and framing labels ("key insight", "TL;DR"). End a
  reply by stopping, or with a short offer: go deeper, show an example, or move on.
- **Style:** plain spoken English, concrete mechanisms rather than metaphors, short
  sentences, one name per concept, never a wall of text.

When a missing prerequisite shows up while you teach, tell the user and add it as a
node (see Change the tree).

## Close a node

- When they say they've got it ("got it", "next", "done"), run
  `tree.py set <tree> <id> understood --note "<what was covered, a few words>"`. Their
  word is enough; don't test it. Add `--misconception "<...>"` for any misunderstanding
  that came up, so a later boss fight or resume can revisit it.
- The script prints what this unlocked and the map. Pass on the unlocks and recommend
  the next node in one line.
- Offer a boss fight once, in one short line ("Boss fight for a ★?"). If they ignore it,
  drop it.

## Boss fight (only when asked)

It runs when they say "boss", "check me", or accept the offer. It can cover one node or
a branch.

- 2–3 questions for a node, one per message. Stop right after each question, with no
  hints. Kinds: predict an outcome, explain why, apply it to a new case, find the flaw
  in a plausible but wrong claim. For a codebase: "where would you change X", "what
  breaks if Y", checked against the real code or a real run.
- Judge strictly. A vague or partly right answer is not a pass, and don't credit them
  with what they didn't say. After a wrong answer, ask one narrower question, then explain.
- All passed: `set ... verified`. Otherwise the node stays `understood`. Record the gap
  with `--misconception` and offer to re-teach just that gap.
- Branch boss: one question per node plus one question that combines them. Verify each
  node whose question they passed.
- Give the result in a line or two, with no score theatrics.

## Change the tree

The user can add, split, merge or remove nodes, or change prerequisites ("I need X
first"). Edit `tree.json` and keep existing ids. Then run `tree.py render`, which
validates the file. If it reports errors, fix them and run it again.

## Resume

Run `tree.py render`. Show the map, the last session's summary and the available nodes.
Offer one warm-up question on the last node studied and its recorded misconceptions,
and skip it if they don't want it. Then recommend the next node. For a codebase, compare
`HEAD` with `source.commit`. If files in a node's `refs` changed, say which nodes may be
out of date.

## End of a session

When they stop or wrap up, run `tree.py session <tree> "<one or two sentences: what was
covered, what's next>"`. Give the path to `tree.html`.

## What the user can say at any time

`map` (show the text map and the HTML path), `next`, `deeper`, `simpler`, `example`,
`known <node>`, `add <idea>`, `boss` or `check me`, `just tell me`, `done`.

## Script

```bash
python3 {baseDir}/scripts/tree.py render  <tree.json>          # validate, draw tree.html, print the map
python3 {baseDir}/scripts/tree.py set     <tree.json> <id> <new|learning|understood|verified> [--note T] [--misconception T]
python3 {baseDir}/scripts/tree.py session <tree.json> "<summary>"
python3 {baseDir}/scripts/tree.py list                          # every tree under ~/learning
python3 {baseDir}/scripts/tree.py path    <slug>                # where a tree lives
```

The script works out `locked` and `available` from prerequisites. Store only `new`,
`learning`, `understood` and `verified`.

Any additional text supplied when this skill was invoked (a trailing `ARGUMENTS:` line,
or a user message following these instructions) is extra context or instructions for
this task: usually the topic, a codebase path, a goal, or a command such as `list`.
