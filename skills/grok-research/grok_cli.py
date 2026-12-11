"""Grok CLI backend for grok-research.

Runs xAI's `grok` command headless on the user's account sign-in (`grok login`),
so usage counts against their plan's weekly limit instead of API credits. Standard
library only. The same confinement as the x-search skill (copied, not shared,
so each skill installs on its own), plus the web tools that research needs.
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

# Grok CLI 2.x (the unified build) runs `grok -p` on its agent host (the
# "daemon route"), whose tools have other names. The 1.x names in DENYLIST already
# remove most of its tools; these name them directly as well, and remove its
# code cells and goals in case the variables in FEATURE_ENV are ignored, and its
# mode switch. A 1.x CLI does not know them and warns that they name no tool;
# that warning is tolerated for these names on 1.x only.
DAEMON_DENYLIST = [
    "Shell", "Await", "StrReplace", "Delete", "ReadLints",                   # shell, files
    "CallMcpTool", "GetMcpTools", "FetchMcpResource", "ListMcpResources",    # MCP servers
    "Execute", "UpdateGoal", "SwitchMode", "CreatePlan", "AskQuestion",      # code cells, goals, modes
    "GenerateImage", "GenerateVideo", "SendFeedback",
]
# The 1.x names that grok 2.0.15 warns have "no equivalent on this route". Any
# other name in such a warning may mean a tool that is no longer removed.
DAEMON_NO_EQUIVALENT = {"get_command_or_subagent_output", "monitor", "workflow", "enter_plan_mode"}

# Every built-in Grok CLI tool except the research tools, as listed by grok
# 1.0.96, plus DAEMON_DENYLIST. The CLI's --tools allowlist does not accept the
# server-side search tool names, so a denylist is the only way to confine it; a
# newer CLI could add a tool this misses, which `search.py --check-tools` detects.
DENYLIST = [
    "write", "search_replace", "read_file", "list_dir", "grep",              # files
    "run_terminal_cmd", "run_terminal_command", "kill_command_or_subagent",  # shell
    "get_command_or_subagent_output", "monitor", "task", "workflow",         # processes, subagents
    "search_tool", "use_tool",                                               # MCP servers
    "image_gen", "image_edit", "image_to_video", "reference_to_video",       # media generation
    "todo_write", "enter_plan_mode", "exit_plan_mode", "ask_user_question", "send_feedback",
    "update_goal",
    *DAEMON_DENYLIST,
]
FEATURE_FLAGS = ["--no-subagents", "--no-memory", "--no-plan"]
WEB_TOOLS = {"web_search", "web_fetch", "open_page", "open_page_with_find"}
X_TOOLS = {"x_keyword_search", "x_semantic_search", "x_user_search", "x_thread_fetch"}
# Names a research tool call can carry in the event stream (an X search whose
# update never arrived keeps its variant name, x_search).
RESEARCH_CALLS = WEB_TOOLS | X_TOOLS | {"x_search"}
# The research tools on the 2.x daemon route, as reported_tools() spells them
# (WebSearch, WebFetch, XSearch). XSearch is one tool that returns a summary
# with post links, in place of the four X tools.
DAEMON_WEB_TOOLS = {"web_search", "web_fetch"}
DAEMON_X_TOOLS = {"x_search"}
# A voice-call reply tool the 2.x agent host offers behind a server flag. It
# cannot be denied and does nothing outside a voice call.
INERT_TOOLS = {"send_to_call"}

# status() kinds. auto falls back to the API only for MISSING and SIGNED_OUT;
# an UNKNOWN state is an error, so a network blip never moves a run to API credits.
MISSING, SIGNED_OUT, UNKNOWN = "missing", "signed_out", "unknown"

# Keep the user's Claude Code and Cursor instructions, rules, hooks, MCP
# servers and skills out of research runs.
COMPAT_ENV = {
    f"GROK_{harness}_{kind}_ENABLED": "0"
    for harness in ("CLAUDE", "CURSOR")
    for kind in ("SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS")
}

# Turn off the 2.x daemon route's code cells (Execute), goals and agent
# messaging. Meant for 2.x; searches on 1.0.106 work with them set.
FEATURE_ENV = {"GROK_WORKFLOWS": "0", "GROK_GOAL": "0", "GROK_ACTIVE_AGENT_MESSAGES": "0"}

UNKNOWN_TOOL_RE = re.compile(r"names? no tool")
NO_EQUIVALENT_RE = re.compile(r"no equivalent on this route")
VERSION_RE = re.compile(r"^\s*grok\s+v?(\d+)\.", re.I)
NOT_SIGNED_IN_RE = re.compile(r"not authenticated|not signed in|not logged in", re.I)
CHECK_TIMEOUT = 60
RUN_TIMEOUT = 3600

INSTALL_HINT = ("install the 1.x (legacy) CLI with `curl -fsSL https://x.ai/cli/install.sh | bash && "
                "grok update --legacy-stable` (then open a new shell)")
LOGIN_HINT = "sign it in once per machine with `grok login --device-auth` (SSH or no browser) or `grok` (with a browser)"
# Grok CLI 2.x refuses X search for some accounts: the XSearch call fails with
# this text while the account is signed in and the run itself succeeds.
X_REFUSED_RE = re.compile(r"X search is not available for this account", re.I)
X_REFUSED_HINT = (
    "Grok CLI 2.x refused X search for this account. Signing in again on 2.x does not help. Go back to 1.x "
    "(`grok update --legacy-stable`, check that `grok --version` starts with 1, then `grok login --device-auth`), "
    "or use --backend api (API credits)"
)

TOOLS_PROMPT = "Do not call any tool. List the exact name of every tool available to you, one per line, nothing else."

CITATION_RULE = (
    "Cite every source inline as a numbered markdown link, for example [[1]](https://example.com/page). "
    "Use your web search and page fetch tools for the web and your X search tools for X. "
    "Research with the tools before answering; never answer from memory alone."
)


def find_grok(env=None):
    env = os.environ if env is None else env
    explicit = env.get("GROK_CLI")
    if explicit:
        return explicit if os.access(explicit, os.X_OK) else None
    found = shutil.which("grok", path=env.get("PATH"))
    if found:
        return found
    fallback = Path.home() / ".local" / "bin" / "grok"  # the installer's default location
    return str(fallback) if os.access(fallback, os.X_OK) else None


def cli_env(env=None):
    """The environment for grok: no XAI_API_KEY, compat scanners and daemon features off.

    When XAI_API_KEY is set, the CLI uses it (API billing) even after
    `grok login`, so it is removed.
    """
    env = dict(os.environ if env is None else env)
    env.pop("XAI_API_KEY", None)
    env.update(COMPAT_ENV)
    env.update(FEATURE_ENV)
    return env


def status(grok, *, run=subprocess.run, env=None):
    """(problem, models, kind): problem and kind are None when the CLI is signed in to an account."""
    if not grok:
        return f"Grok CLI (`grok`) not found; {INSTALL_HINT}, or set GROK_CLI to its path", [], MISSING
    try:
        result = run([grok, "models"], env=cli_env(env), stdin=subprocess.DEVNULL, capture_output=True,
                     text=True, timeout=CHECK_TIMEOUT, cwd=tempfile.gettempdir())
    except subprocess.TimeoutExpired:
        return f"`grok models` timed out after {CHECK_TIMEOUT}s; check the network", [], UNKNOWN
    except OSError as error:
        return f"could not run the Grok CLI at {grok}: {error}", [], UNKNOWN
    output = f"{result.stdout}\n{result.stderr}"
    models = re.findall(r"^\s*[*-]\s+([A-Za-z0-9._-]+)", result.stdout, re.M)
    if NOT_SIGNED_IN_RE.search(output):
        return f"the Grok CLI is not signed in; {LOGIN_HINT}", models, SIGNED_OUT
    if result.returncode == 0 and re.search(r"\blogged in with\b", output, re.I):
        return None, models, None
    first = next((line for line in output.splitlines() if line.strip()), "no output")
    return (f"could not tell whether the Grok CLI is signed in (`grok models` exited {result.returncode}: {first})",
            models, UNKNOWN)


def custom_credential_lines(env=None):
    """Lines of the Grok config that set a per-model api_key or env_key.

    Those take precedence over the account sign-in for that model, so a run
    with it bills that key instead of the plan.
    """
    env = os.environ if env is None else env
    config = Path(env.get("GROK_HOME") or Path.home() / ".grok") / "config.toml"
    try:
        text = config.read_text()
    except OSError:
        return []
    return [f"{config}:{number}" for number, line in enumerate(text.splitlines(), 1)
            if re.match(r"\s*(api_key|env_key)\s*=", line)]


def command(grok, prompt, cwd, *, rules, tools="both", model=None, effort=None, max_turns=None, json_schema=None):
    denied = list(DENYLIST)
    flags = list(FEATURE_FLAGS)
    if tools == "x":
        denied += ["web_search", "web_fetch"]
        flags.append("--disable-web-search")
    elif tools != "both":
        raise ValueError("the Grok CLI cannot turn off X search; use the API backend for --tools web")
    argv = [grok, "-p", prompt, "--cwd", cwd, "--always-approve", "--disallowed-tools", ",".join(denied), *flags,
            "--output-format", "streaming-json"]
    if rules:
        argv += ["--rules", rules]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--reasoning-effort", effort]
    if max_turns:
        argv += ["--max-turns", str(max_turns)]
    if json_schema is not None:
        argv += ["--json-schema", json.dumps(json_schema)]
    return argv


def expected_tools(tools, daemon=False):
    if daemon:
        return set(DAEMON_X_TOOLS) if tools == "x" else DAEMON_WEB_TOOLS | DAEMON_X_TOOLS
    return set(X_TOOLS) if tools == "x" else WEB_TOOLS | X_TOOLS


def tool_check(reported, tools):
    """(extra, missing): tools Grok reported beyond the research tools, and research tools it did not report.

    A report with XSearch (x_search) comes from the 2.x daemon route, which has
    its own, shorter set of research tools.
    """
    expected = expected_tools(tools, daemon=bool(reported & DAEMON_X_TOOLS))
    return sorted(reported - expected - INERT_TOOLS), sorted(expected - reported)


def major_version(grok, *, run=subprocess.run, env=None):
    """The CLI's major version from `grok --version`, or None when it cannot be read."""
    try:
        result = run([grok, "--version"], env=cli_env(env), stdin=subprocess.DEVNULL, capture_output=True,
                     text=True, timeout=CHECK_TIMEOUT, cwd=tempfile.gettempdir())
    except (subprocess.TimeoutExpired, OSError):
        return None
    match = VERSION_RE.match(result.stdout or "")
    return int(match.group(1)) if result.returncode == 0 and match else None


def unexpected_unknown_tools(stderr, major=None):
    """Denylist names the CLI warned it could not remove, other than the expected ones.

    Expected: on 1.x, the 2.x names in DAEMON_DENYLIST ("names no tool"); on
    2.x, the 1.x names in DAEMON_NO_EQUIVALENT ("no equivalent on this
    route"). Any other name may leave a tool available, so the run was not
    confined as intended. An unknown version tolerates neither.
    """
    tolerated = set(DAEMON_DENYLIST) if major == 1 else DAEMON_NO_EQUIVALENT if major and major >= 2 else set()
    unknown = []
    for line in (stderr or "").splitlines():
        if UNKNOWN_TOOL_RE.search(line) or NO_EQUIVALENT_RE.search(line):
            names = re.findall(r'"([^"]+)"', line) or [line.strip()]
            unknown += [name for name in names if name not in tolerated]
    return unknown


def _snake(name):
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def tool_name(event):
    """A stable tool name from a streaming tool_call event."""
    raw = event.get("rawInput") or {}
    if isinstance(raw, dict) and isinstance(raw.get("variant"), str):
        return _snake(raw["variant"])  # server-side search: WebSearch -> web_search
    for key in ("toolName", "kind", "title"):
        value = event.get(key)
        if isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9_]*", value):
            return value
    return _snake(re.sub(r"\W+", "", str(event.get("toolName") or event.get("title") or "tool")))


def _update_call(call, event):
    if event.get("status"):
        call["status"] = event["status"]
    output = event.get("rawOutput")
    if not isinstance(output, dict):
        return
    # X searches report the specific tool and its JSON input here.
    if isinstance(output.get("name"), str) and re.fullmatch(r"[a-z][a-z0-9_]*", output["name"]):
        call["name"] = output["name"]
    if isinstance(output.get("input"), str):
        try:
            parsed = json.loads(output["input"])
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            call["arguments"] = {**call["arguments"], **parsed}
    action = output.get("action")
    if isinstance(action, dict) and action.get("query"):
        call["arguments"] = {**call["arguments"], "query": action["query"]}


def x_search_refused(event):
    """Whether a tool_call_update reports X search refused for this account."""
    if event.get("status") != "failed":
        return False
    parts = [(item.get("content") or {}).get("text") for item in event.get("content") or [] if isinstance(item, dict)]
    return any(X_REFUSED_RE.search(text) for text in parts if isinstance(text, str))


def parse_events(stdout):
    """Collect the answer, tool calls and the end event from streaming-json output.

    Text the model writes before a tool call ("I'll check the docs first") is
    narration, kept separately; the answer is the text after the last tool
    call, and empty when the run stopped right after one.
    """
    narration, current, calls, by_id, end, x_refused = [], [], [], {}, None, False
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        kind = event.get("type")
        if kind == "text" and isinstance(event.get("data"), str):
            current.append(event["data"])
        elif kind == "tool_call":
            call = {"name": tool_name(event), "arguments": dict(event.get("rawInput") or {}), "status": event.get("status")}
            for key in ("variant", "backend"):
                call["arguments"].pop(key, None)
            calls.append(call)
            if event.get("toolCallId"):
                by_id[event["toolCallId"]] = call
            if "".join(current).strip():
                narration.append("".join(current).strip())
            current = []
        elif kind == "tool_call_update" and event.get("toolCallId") in by_id:
            _update_call(by_id[event["toolCallId"]], event)
            x_refused = x_refused or x_search_refused(event)
        elif kind == "end":
            end = event
    return {"text": "".join(current).strip(), "narration": narration, "tool_calls": calls, "end": end,
            "x_refused": x_refused}


def research_calls(calls):
    """Tool calls that searched or fetched and completed."""
    return [call for call in calls if call["name"] in RESEARCH_CALLS and call.get("status") == "completed"]


def usage(end):
    """API-shaped token usage from the CLI's end event.

    The CLI's input_tokens excludes cache reads (input + cache_read equals the
    session's inputTokens in `grok usage <session>`), so prompt_tokens is the sum.
    """
    u = (end or {}).get("usage") or {}
    cached = u.get("cache_read_input_tokens", 0) or 0
    return {
        "prompt_tokens": (u.get("input_tokens", 0) or 0) + cached,
        "completion_tokens": u.get("output_tokens", 0) or 0,
        "reasoning_tokens": u.get("reasoning_tokens", 0) or 0,
        "total_tokens": u.get("total_tokens", 0) or 0,
        "cached_prompt_text_tokens": cached,
    }


def model_used(end, fallback):
    models = list(((end or {}).get("modelUsage") or {}).keys())
    return ", ".join(models) if models else (fallback or "CLI default")


def tool_usage(calls):
    counts = {}
    for call in calls:
        counts[call["name"]] = counts.get(call["name"], 0) + 1
    return counts


def markdown_links(text):
    """http(s) URLs from markdown links, first seen first."""
    urls = []
    # One level of balanced parentheses, as in https://en.wikipedia.org/wiki/Rust_(programming_language)
    for url in re.findall(r"\]\((https?://(?:[^()\s]|\([^()\s]*\))+)\)", text or ""):
        if url not in urls:
            urls.append(url)
    return urls


class CliError(Exception):
    def __init__(self, message, setup=False):
        super().__init__(message)
        self.setup = setup


def run(grok, prompt, *, rules, tools="both", model=None, effort=None, max_turns=None, json_schema=None,
        timeout=RUN_TIMEOUT, runner=subprocess.run, env=None):
    """Run one headless research turn. Returns parse_events() plus elapsed seconds."""
    major = major_version(grok, run=runner, env=env)
    with tempfile.TemporaryDirectory(prefix="grok-research-") as cwd:
        argv = command(grok, prompt, cwd, rules=rules, tools=tools, model=model, effort=effort,
                       max_turns=max_turns, json_schema=json_schema)
        start = time.time()
        try:
            result = runner(argv, env=cli_env(env), stdin=subprocess.DEVNULL, capture_output=True,
                            text=True, timeout=timeout, cwd=cwd)
        except subprocess.TimeoutExpired:
            raise CliError(f"the Grok CLI did not finish within {timeout}s") from None
    stderr = (result.stderr or "").strip()
    if unexpected_unknown_tools(stderr, major):
        raise CliError("the Grok CLI did not recognise part of the tool denylist, so those tools stayed available; "
                       f"the result is withheld. Update DENYLIST in grok_cli.py.\n{stderr}")
    if NOT_SIGNED_IN_RE.search(stderr):
        raise CliError(f"the Grok CLI is not signed in; {LOGIN_HINT}", setup=True)
    if result.returncode != 0:
        raise CliError(f"grok exited {result.returncode}: {stderr or '(no stderr)'}")
    parsed = parse_events(result.stdout)
    parsed["elapsed"] = time.time() - start
    parsed["stderr"] = stderr
    return parsed


def reported_tools(text):
    """Tool names listed one per line, in snake case (the daemon route's WebSearch is web_search)."""
    return {_snake(line.strip(" -*`")) for line in text.splitlines()
            if re.fullmatch(r"[\s\-*`]*[A-Za-z][A-Za-z0-9_]*`*", line)}
