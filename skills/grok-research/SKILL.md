---
name: grok-research
description: "Deep research report synthesized from web and X (Twitter) sources with inline citations, by Grok through the Grok CLI (X Subscription usage) or the xAI API. The model plans searches, browses pages, follows up and cross-checks. Use for research questions that need a synthesized answer: multi-step investigation, comparisons, current events, real-time info, overall sentiment as part of a wider question, or travel planning. Not for reading a specific X post, profile or thread, or for listing raw posts."
compatibility: "Requires python3, network access, and either the Grok CLI (`grok`) signed in (`grok login`) or XAI_API_KEY (preferably both)."
---

# Grok Research

In the commands below, `{baseDir}` is the directory containing this `SKILL.md`.

Deep agentic research with Grok. Unlike search APIs that return links and
snippets, Grok acts as a researcher: it plans searches, reads pages, follows up,
cross-checks sources and returns a synthesized answer with inline citations.

## Backends

| Backend | Billing | Model |
|---|---|---|
| `cli`: the Grok CLI (`grok`) signed in to your account | The plan's weekly usage (X Subscription), not API credits | The CLI's default (Grok 4.7) |
| `api`: the xAI API with `XAI_API_KEY` | API credits, per token and per search | `grok-4.6` (or `--model grok-4.3`) |

`--backend auto` (the default) uses the CLI when it is signed in,
and the API when the CLI is not installed or is signed out. It also uses the
API, and says why on stderr, for what only the API can do: the `--x-*`
filters, `--tools web` (the CLI cannot turn off X search), and models the CLI
does not offer. When the CLI's state is unclear (`grok models` timed out or
said something unexpected), `auto` stops with exit 3 instead of moving the run
to API credits; retry, or pass `--backend api`. stderr names the backend on
every run, and the footer repeats it. `--backend cli` or `--backend api` forces one.

Check what is ready, and where a request with given options would go (free,
no model call):

```bash
python3 {baseDir}/search.py --check [--tools web] [--x-handles ...]
```

A per-model `api_key` or `env_key` in the Grok config (`~/.grok/config.toml`)
takes precedence over the account sign-in for that model, so runs with it
bill that key; `--check` points out such lines.

## Setup

Either or both:

- **Grok CLI 1.x** (preferred): `curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`
  (if the second command says `unexpected argument`, run `grok update --stable`),
  then sign in once per machine with `grok login --device-auth` (SSH or no
  browser) or `grok` (with a browser). 2.x can refuse X search; see
  [Grok CLI version](#grok-cli-version-use-1x).
- **xAI API**: get a key at https://console.x.ai/ and `export XAI_API_KEY=...`.
  The first API run installs `xai-sdk` 1.19.0 or newer if needed
  (`pip install --upgrade 'xai-sdk>=1.19.0'`).

If neither is ready, the script exits 3 with what to do. Report that to the
user; do not install or sign in for them. The script installs its Python
packages (`pydantic`, and `xai-sdk` for the API) with pip on first use.

CLI runs print nothing until they finish, usually in 1-3 minutes and at most
an hour. Give the command a timeout of at least 10 minutes.

### Grok CLI version: use 1.x

Grok CLI 2.x (the "unified" build, which signs in through cursor.com) refuses X
search for some accounts, even ones with a paid plan and a linked X account:
"X search is not available for this account". The CLI still says it is signed
in. With `--tools x` the run then exits 3; otherwise a warning says the answer
covers the web only, so do not report it as covering X. Give the user these
steps, or offer `--backend api` (API credits):

1. `grok update --legacy-stable` (if it says `unexpected argument`: `grok update --stable`)
2. `grok --version` should now start with `1.`
3. `grok login --device-auth`; the browser should show Grok/xAI, not Cursor

- Signing in again on 2.x does not help, and a cursor.com sign-in is normal there.
- Do not suggest unifying or linking accounts to fix this: unifying is permanent.
- `grok update --channel unified` goes back to 2.x
  ([docs](https://docs.grok.com/build/whats-new)).
- 1.x is xAI's legacy build, so this is a workaround. 2.x has shown December 31,
  2026 as the end of 1.x support, and xAI staff have said that will be extended.
  If 1.x stops working, use `--backend api`, or try 2.x again.

## Usage

```bash
python3 {baseDir}/search.py "your research query"
```

### Options

| Option | Description |
|--------|-------------|
| `--backend auto\|cli\|api` | Which backend runs the research (default `auto`, see above) |
| `--check` | Show which backends are ready and which `auto` picks, then exit |
| `--check --check-tools` | Also ask the Grok CLI which tools it has under the research flags (one short run); fails on any unexpected tool |
| `--tools web` | Web search only (no X/Twitter; API backend) |
| `--tools x` | X search only (no web) |
| `--tools both` | Both web + X search (default) |
| `--model MODEL` | Model (default: the CLI's default, or `grok-4.6` on the API; `grok-4.3` is API-only and cheaper) |
| `--reasoning-effort low\|medium\|high\|xhigh` | Reasoning effort (default: `high`; `xhigh` requires Grok 4.6 or newer) |
| `--no-reasoning` | Deprecated compatibility flag; maps to `--reasoning-effort low` because current Grok models cannot disable reasoning |
| `--max-turns N` | Optional agentic-search cap (fewer turns = faster/cheaper); omit it for the default |
| `--profile general\|factual\|comparison\|news\|social\|literature` | Research policy; `general` verifies the premise and is the sensible default for most tasks |
| `--format prose\|claims` | Output normal prose or a strict claims-and-evidence JSON object |
| `--system "prompt"` | Additional system guidance appended to the selected profile |
| `--x-handles a,b` | Only search X posts by these accounts (`@` optional; API backend) |
| `--x-exclude-handles a,b` | Leave out X posts by these accounts (not with `--x-handles`; API backend) |
| `--x-from YYYY-MM-DD` / `--x-to YYYY-MM-DD` | Limit X posts to a date range (whole UTC days, both included; API backend) |
| `--x-media` | Let the model look at images and videos in X posts (more tokens; API backend) |
| `--expand-x` | After the answer, fetch the text of cited X posts from FixTweet |
| `--expand-x-limit N` | Most cited X posts `--expand-x` fetches (default 10) |
| `--verbose` | Show tool calls on stderr; reasoning totals remain in the footer |
| `--json` | Output structured JSON (backend, content, citations, usage, tool_calls) |

### Examples

```bash
# Deep research question
python3 {baseDir}/search.py "What are the latest developments in WebAssembly?"

# Web-only (skip X/Twitter)
python3 {baseDir}/search.py "Python 3.13 new features" --tools web

# Social sentiment (X/Twitter focused)
python3 {baseDir}/search.py "What are developers saying about Bun runtime?" --tools x

# Travel planning
python3 {baseDir}/search.py "10-day Japan trip April 2026, cherry blossoms, budget tips"

# Comparison research
python3 {baseDir}/search.py "Compare Zed vs Cursor vs VS Code for AI coding 2026"

# Current events / news
python3 {baseDir}/search.py "biggest news stories this week"

# What specific accounts said in a date range, with the text of each cited post (API backend)
python3 {baseDir}/search.py "What has this project announced about its next release?" --tools x --x-handles project_account,maintainer_account --x-from 2026-11-01 --expand-x

# Use a comparison policy (the default general policy fits most research tasks)
python3 {baseDir}/search.py "best terminal emulators 2026" --profile comparison --system "Focus on Linux."

# Emit auditable claims with source-by-source supporting evidence
python3 {baseDir}/search.py "Is Deno 3 released?" --profile factual --format claims

# Quick, bounded factual lookup
python3 {baseDir}/search.py "who won the Super Bowl?" --max-turns 3

# Lower reasoning effort for faster research
python3 {baseDir}/search.py "summarize latest AI model releases" --reasoning-effort low --max-turns 3

# Structured JSON output (for piping/processing)
python3 {baseDir}/search.py "Anthropic Claude latest updates" --json
```

### Output

The default `general` profile first verifies the premise of the request. It reports unsupported or negative findings with search scope and uncertainty rather than treating missing results as proof of nonexistence.

**Turn guidance:** omit `--max-turns` for normal, comparative, or claims-and-evidence research—the model can use the depth it needs. Use `2-3` only for a simple, known-answer lookup. For premise verification or `--format claims`, use at least `6` if you need a cap; `8-12` is safer for comparisons or disputed/negative findings.

The default prose format gives a synthesized answer with `[[1]](url)` style inline citations, followed by metadata. The API backend streams it; the CLI backend prints it when the run ends. `--format claims` returns a JSON object with precise claims, confidence, source-by-source support, and limitations. Malformed claims output is rejected, including empty claims arrays, missing evidence, invalid confidence/source types, empty fields, and non-HTTP(S) source URLs. On the CLI, claims from a run without a completed search are rejected too, and so is a run that stops without writing an answer after its last tool call (exit 1).

```
[Synthesized answer with inline citations...]

---
Backend: Grok CLI (account sign-in; counts against the plan's weekly usage, not API credits)
Model: grok-4.7-build | Profile: general | Reasoning effort: high | Time: 65.5s
Tokens — prompt: 211970, completion: 4366, reasoning: 2274, cached: 116992
Usage at API prices: $0.44 (counted against the plan's weekly usage)
Tools used: {'web_search': 7, 'x_keyword_search': 5, 'web_fetch': 2}
Citations (13):
  https://example.com/source1
  ...
```

The API backend's footer names `xAI API` and its tool counts
(`SERVER_SIDE_TOOL_WEB_SEARCH` and so on); it has no usage line. CLI citations
are the links in the answer (and the evidence URLs in claims); API citations
are every source the search tools returned.

`--json` has the same top-level keys on both backends, plus `backend`. They differ in detail:

| Field | CLI | API |
|---|---|---|
| `tool_usage` keys | Tool names: `web_search`, `web_fetch`, `x_keyword_search`, ... (`x_search` on Grok CLI 2.x) | `SERVER_SIDE_TOOL_WEB_SEARCH`, `SERVER_SIDE_TOOL_X_SEARCH`, ... |
| `tool_calls[].arguments` | An object (query, url, mode, ...), plus `status` | A JSON string |
| Extra keys | `cost_usd_equivalent`, `session_id`, `narration` (text written before tool calls) | none |

### How the CLI backend is run

The Grok CLI is a coding agent, so research runs are confined: headless (`-p`)
in a fresh temporary directory, with `--always-approve`; every built-in tool
except web search, page fetching and the four X tools removed
(`--disallowed-tools`: files, shell, MCP access, subagents, workflows, media
generation); subagents, memory and plan mode off; and the CLI's loading of
Claude Code and Cursor instructions, rules, hooks, MCP servers and skills
turned off. Grok runs without `XAI_API_KEY`, because the CLI prefers that key
over the account sign-in and would bill the API instead.

Grok CLI 2.x runs on its agent host, with other tool names. There, workflows
(its `Execute` code cells), goals and agent messaging are also turned off
(`GROK_WORKFLOWS=0`, `GROK_GOAL=0`, `GROK_ACTIVE_AGENT_MESSAGES=0`; meant for
2.x), and the denylist also names that route's tools
(`Shell`, `StrReplace`, `CallMcpTool`, `Execute`, `SwitchMode` and others; see
`DAEMON_DENYLIST` in `grok_cli.py`). X search there is
one `XSearch` tool that returns a summary with post links, in place of the four
X tools. A voice-call reply tool (`SendToCall`) cannot be removed and does
nothing outside a voice call.

The denylist is the only way to confine the CLI (its `--tools` allowlist does
not accept the search tool names), so a newer CLI could add a tool it misses.
Run `--check --check-tools` after updating the CLI. If the CLI warns that it
could not remove a denylist name, the result is withheld, with two expected
exceptions picked by `grok --version`: on 1.x, the 2.x names ("names no tool");
on 2.x, the four 1.x names grok 2.0.15 says have "no equivalent on this route".
When the version cannot be read, neither is tolerated.

What remains: Grok reads web pages and X posts it did not choose, and could be
steered into further searches or fetches by them; it has no file, shell, MCP or
subagent tools to act on anything else. The CLI's own hooks (`~/.grok/hooks`)
cannot be turned off per run and still fire; they are commands the user
configured, and Grok has no tool to add one.

### X posts

X results arrive as Grok's synthesis plus `x.com/.../status/<id>` citations, not
the posts themselves. `--expand-x` reads each cited post from the public FixTweet
API (`api.fxtwitter.com`, no key) and prints its text, metrics and media links
after the citations (`x_posts` in `--json`). The text is the post as shown on
X: `t.co` links are expanded and trailing media links are left out. Quote from
that text, not from the synthesis. FixTweet is an unofficial service with no SLA: a post it
cannot fetch is listed with the error, and the run still succeeds.

The `--x-*` filters apply to X search only, need `--tools x` or `both`, and run
on the API backend.

### Pricing

CLI backend: counted against the plan's weekly usage (`/usage` inside an
interactive `grok` session shows it). The footer's "Usage at API prices" is
what the run would have cost on the API.

API backend:

- **Grok 4.6 tokens**: $2.00/1M input, $0.50/1M cached input, $6.00/1M output
- **Grok 4.3 tokens**: $1.25/1M input, $0.20/1M cached input, $2.50/1M output
- **Web Search**: $0.005 per tool call
- **X Search**: $0.005 per tool call

See [xAI's pricing page](https://docs.x.ai/developers/pricing) for current rates.
