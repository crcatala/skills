#!/usr/bin/env python3
"""
Grok Research — agentic web + X research with Grok.

Two backends: the Grok CLI (`grok`) on the user's account sign-in, which
counts against their plan's weekly usage, and the xAI API (XAI_API_KEY,
billed per token) with server-side web_search and x_search tools. `auto`
prefers the CLI. The model decides how many searches to perform, follows
links, and synthesizes a final answer with citations.
"""

import argparse
import datetime
import http.client
from importlib.metadata import PackageNotFoundError, version
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from typing import Literal

def _import_pydantic():
    """Import pydantic v2, installing it on first use (the CLI backend needs no xai-sdk to bring it)."""
    try:
        import pydantic
        if int(pydantic.VERSION.split(".")[0]) >= 2:
            return pydantic
    except ImportError:
        pass
    import subprocess
    print("[grok-research] Installing pydantic>=2...", file=sys.stderr)
    try:
        subprocess.check_call([sys.executable, "-m", "pip", "install", "--upgrade", "pydantic>=2"],
                              stdout=subprocess.DEVNULL)
    except (subprocess.CalledProcessError, OSError) as error:
        print(f"Error: could not install pydantic ({error}). Try: pip install 'pydantic>=2'", file=sys.stderr)
        sys.exit(1)
    import importlib
    importlib.invalidate_caches()
    import pydantic
    return pydantic


_pydantic = _import_pydantic()
BaseModel, Field, HttpUrl = _pydantic.BaseModel, _pydantic.Field, _pydantic.HttpUrl

import grok_cli  # noqa: E402  (bundled next to this script)


MIN_XAI_SDK_VERSION = "1.19.0"
DEFAULT_API_MODEL = "grok-4.6"

PROFILE_PROMPTS = {
    "general": """Conduct a rigorous, decision-useful web research task. Verify named products, releases, people, organizations, and events before describing them. Prefer primary sources for factual claims, cross-check consequential facts, and distinguish confirmed facts from inference or disagreement. If the premise is unsupported, state precisely what was checked, what was not found, the search scope/date, and what would change the conclusion. Never treat an absence of search results alone as proof of nonexistence.""",
    "factual": """Prioritize primary and authoritative sources. Verify dates, names, versions, and quantities independently where practical. Give a concise answer and explicitly label uncertainty or unresolved conflicts.""",
    "comparison": """Compare options using consistent criteria. Prefer official documentation for features and pricing, identify version/date context, and clearly separate verified capabilities from evaluative judgment.""",
    "news": """Prioritize recent, reputable reporting and primary statements. State event dates, distinguish reports from confirmed facts, and explain material uncertainty in developing stories.""",
    "social": """Use web and X evidence to describe sentiment, but do not present anecdotes as representative. Separate observed themes, notable dissent, and factual claims verified by authoritative sources.""",
    "literature": """Prioritize original papers, preprints, official datasets, and institutional sources. Separate findings from limitations, report publication dates, and avoid treating abstracts or secondary summaries as conclusive evidence.""",
}

CLAIMS_SCHEMA_PROMPT = """Return ONLY valid JSON, with no Markdown fences or prose, matching this shape:
{
  "claims": [
    {
      "claim": "A precise, independently meaningful claim.",
      "confidence": "high|medium|low",
      "evidence": [
        {
          "url": "https://source.example/path",
          "support": "How this specific source supports or qualifies the claim.",
          "source_type": "primary|official|reporting|analysis|social"
        }
      ]
    }
  ],
  "limitations": ["Important uncertainty, gap, or conflicting evidence."]
}
Use at least one enabled search tool before answering. Return at least one evidence-backed claim; never return a placeholder, a "research not complete" response, or an empty claims array. Do not invent URLs, evidence, or certainty."""


class Evidence(BaseModel):
    url: HttpUrl = Field(description="Direct HTTP(S) URL that supports the claim")
    support: str = Field(min_length=1, description="How this source supports or qualifies the claim")
    source_type: Literal["primary", "official", "reporting", "analysis", "social"]


class Claim(BaseModel):
    claim: str = Field(min_length=1, description="A precise, independently meaningful claim")
    confidence: Literal["high", "medium", "low"]
    evidence: list[Evidence] = Field(min_length=1)


class ClaimsResponse(BaseModel):
    claims: list[Claim] = Field(min_length=1)
    limitations: list[str] = Field(description="Important uncertainty, gap, or conflicting evidence")


def parse_claims(content):
    """Parse and validate the xAI-constrained claims-and-evidence object."""
    return ClaimsResponse.model_validate_json(content).model_dump(mode="json")


def final_content(response, content_chunks, output_format):
    """Return final text without duplicating progressively accumulated structured chunks."""
    if output_format == "claims":
        response_content = getattr(response, "content", None)
        if isinstance(response_content, str) and response_content:
            return response_content
        return content_chunks[-1] if content_chunks else ""
    return "".join(content_chunks)


HANDLE_RE = re.compile(r"^[A-Za-z0-9_]{1,15}$")
STATUS_URL_RE = re.compile(r"https?://(?:www\.|mobile\.)?(?:x|twitter)\.com/([A-Za-z0-9_]{1,15}|i/web)/status/(\d{1,25})")
FIXTWEET_BASE = "https://api.fxtwitter.com"


def positive_int(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def parse_handles(value):
    """Split a comma- or space-separated handle list; strip @; reject invalid names."""
    handles = []
    for raw in re.split(r"[,\s]+", value.strip()):
        handle = raw.lstrip("@")
        if not handle:
            continue
        if not HANDLE_RE.fullmatch(handle):
            raise ValueError(f"not an X handle: {raw!r}")
        if handle.lower() not in (h.lower() for h in handles):
            handles.append(handle)
    if not handles:
        raise ValueError("no X handles given")
    return handles


def parse_day(value, through=False):
    """Midnight UTC at the start of YYYY-MM-DD, or with through=True at the start of
    the next day, so that an exclusive upper bound still includes the whole day."""
    day = datetime.date.fromisoformat(value)
    if through:
        day += datetime.timedelta(days=1)
    return datetime.datetime.combine(day, datetime.time(), tzinfo=datetime.timezone.utc)


def x_search_options(args):
    """Keyword arguments for xai_sdk.tools.x_search from the --x-* flags.

    Raises ValueError with a user-facing message for invalid combinations.
    """
    options = {}
    if args.x_handles and args.x_exclude_handles:
        raise ValueError("--x-handles and --x-exclude-handles cannot be used together")
    if args.x_handles:
        options["allowed_x_handles"] = parse_handles(args.x_handles)
    if args.x_exclude_handles:
        options["excluded_x_handles"] = parse_handles(args.x_exclude_handles)
    try:
        if args.x_from:
            options["from_date"] = parse_day(args.x_from)
        if args.x_to:
            options["to_date"] = parse_day(args.x_to, through=True)
    except ValueError:
        raise ValueError("--x-from and --x-to take dates as YYYY-MM-DD") from None
    if "from_date" in options and "to_date" in options and options["from_date"] >= options["to_date"]:
        raise ValueError("--x-from is after --x-to")
    if args.x_media:
        options["enable_image_understanding"] = True
        options["enable_video_understanding"] = True
    if options and args.tools == "web":
        raise ValueError("the --x-* options need X search; use --tools x or --tools both")
    return options


def x_status_ids(texts, limit):
    """Ids of x.com/twitter.com status URLs found in texts, first seen first."""
    ids = []
    for text in texts:
        for match in STATUS_URL_RE.finditer(str(text)):
            if len(ids) >= limit:
                return ids
            if match.group(2) not in ids:
                ids.append(match.group(2))
    return ids


def _fixtweet_open(url, timeout):
    request = urllib.request.Request(url, headers={"User-Agent": "grok-research-skill/1.0"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def fetch_x_post(status_id, opener=_fixtweet_open, sleep=time.sleep, attempts=3):
    """One post from the public FixTweet API (api.fxtwitter.com), best effort.

    FixTweet sometimes answers 404 for posts that exist, so 404s are retried.
    Returns the post object, or raises RuntimeError with the last error.
    """
    last = "no response"
    for attempt in range(attempts):
        if attempt:
            sleep(attempt)
        try:
            body = opener(f"{FIXTWEET_BASE}/status/{status_id}", 15)
        except urllib.error.HTTPError as error:
            last = f"HTTP {error.code}"
            continue
        except ValueError:
            last = "not JSON"
            continue
        except (OSError, http.client.HTTPException) as error:
            last = f"{type(error).__name__}: {error}"
            continue
        if isinstance(body, dict) and isinstance(body.get("tweet"), dict):
            return body["tweet"]
        last = body.get("message", "unexpected response") if isinstance(body, dict) else "unexpected response"
    raise RuntimeError(last)


def expand_x_posts(texts, limit, fetch=fetch_x_post):
    """Exact text and metrics for each X post cited in texts."""
    posts = []
    for status_id in x_status_ids(texts, limit):
        try:
            tweet = fetch(status_id)
            author = tweet.get("author") or {}
            post = {
            "id": status_id,
            "url": tweet.get("url") or f"https://x.com/i/status/{status_id}",
            "author": author.get("screen_name"),
            "name": author.get("name"),
            "created_at": tweet.get("created_at"),
            "text": tweet.get("text"),
            "likes": tweet.get("likes"),
            "replies": tweet.get("replies"),
            "reposts": tweet.get("retweets"),
            "views": tweet.get("views"),
            "media": [m.get("url") for m in ((tweet.get("media") or {}).get("all") or []) if m.get("url")],
            "quote_url": (tweet.get("quote") or {}).get("url"),
            }
        except Exception as error:  # a bad lookup must not cost the finished research answer
            post = {"id": status_id, "url": f"https://x.com/i/status/{status_id}", "error": str(error) or type(error).__name__}
        posts.append(post)
    return posts


def safe_expand_x_posts(texts, limit, expand=expand_x_posts):
    """expand_x_posts, but any failure becomes one error entry instead of an exception."""
    try:
        return expand(texts, limit)
    except Exception as error:
        return [{"id": None, "url": None, "error": f"could not expand X posts: {error or type(error).__name__}"}]


def format_x_posts(posts):
    lines = [f"X posts ({len(posts)}), text as shown on X, from FixTweet:"]
    for post in posts:
        if "error" in post:
            lines.append(f"\n  {post['url'] or 'X posts'}: could not fetch ({post['error']})")
            continue
        lines.append(f"\n  {post['name']} (@{post['author']}) · {post['created_at']} · {post['url']}")
        lines.append(f"  likes {post['likes']} · replies {post['replies']} · reposts {post['reposts']} · views {post['views']}")
        lines.extend("  > " + line for line in (post["text"] or "").splitlines() or [""])
        for url in post["media"]:
            lines.append(f"  media: {url}")
        if post["quote_url"]:
            lines.append(f"  quotes: {post['quote_url']}")
    return "\n".join(lines)


def version_at_least(installed_version, minimum_version):
    """Compare package versions according to PEP 440."""
    try:
        from packaging.version import InvalidVersion, Version
    except ImportError:
        # xai-sdk depends on packaging; an unavailable parser means pip should
        # upgrade the SDK and install its dependencies.
        return False

    try:
        return Version(installed_version) >= Version(minimum_version)
    except InvalidVersion:
        return False


def validate_reasoning_effort(parser, model, reasoning_effort):
    """Reject known model/effort combinations that xAI does not support."""
    if model in {"grok-4.3", "grok-4.3-latest"} and reasoning_effort == "xhigh":
        parser.error(
            "--reasoning-effort xhigh is unavailable for grok-4.3; "
            "use low, medium, or high, or select grok-4.6."
        )


def ensure_sdk():
    try:
        installed_version = version("xai-sdk")
    except PackageNotFoundError:
        installed_version = None

    if installed_version and version_at_least(installed_version, MIN_XAI_SDK_VERSION):
        import xai_sdk
        return xai_sdk

    action = "Installing" if installed_version is None else "Upgrading"
    print(
        f"[grok-research] {action} xai-sdk>={MIN_XAI_SDK_VERSION}...",
        file=sys.stderr,
    )
    import subprocess
    try:
        subprocess.check_call(
            [
                sys.executable,
                "-m",
                "pip",
                "install",
                "--upgrade",
                f"xai-sdk>={MIN_XAI_SDK_VERSION}",
            ],
            stdout=subprocess.DEVNULL,
        )
    except subprocess.CalledProcessError as e:
        print(
            f"Error: Failed to install xai-sdk (exit code {e.returncode}).",
            file=sys.stderr,
        )
        print(
            f"Try manually: pip install --upgrade 'xai-sdk>={MIN_XAI_SDK_VERSION}'",
            file=sys.stderr,
        )
        sys.exit(1)
    import xai_sdk
    return xai_sdk


BACKEND_LABELS = {
    "cli": "Grok CLI (account sign-in; counts against the plan's weekly usage, not API credits)",
    "api": "xAI API (XAI_API_KEY; billed per token and tool call)",
}


class BackendError(Exception):
    def __init__(self, message, setup=False):
        super().__init__(message)
        self.setup = setup


def api_only_reasons(args, x_options, cli_models):
    """Why this request needs the API backend (empty when the CLI can serve it)."""
    reasons = []
    if x_options:
        reasons.append("the --x-* filters are enforced only by the API's X search tool")
    if args.tools == "web":
        reasons.append("the Grok CLI cannot turn off X search (--tools web)")
    if args.model and cli_models and args.model not in cli_models:
        reasons.append(f"model {args.model} is not in the Grok CLI ({', '.join(cli_models)})")
    return reasons


def choose_backend(requested, *, api_only, cli_problem, cli_kind=None, has_key):
    """Return (backend, note). Raise BackendError when nothing can serve the request.

    auto prefers the Grok CLI (plan usage). It falls back to the API (credits)
    for API-only requests and when the CLI is missing or signed out, but not
    when the CLI's state is unclear: that is an error, so a timeout never
    moves a run to API credits.
    """
    if requested == "auto" and not api_only and cli_problem and cli_kind not in (grok_cli.MISSING, grok_cli.SIGNED_OUT):
        raise BackendError(f"{cli_problem}. Retry, or pass --backend api to use API credits.", setup=True)
    if requested == "api" or (requested == "auto" and (api_only or cli_problem)):
        if not has_key:
            if api_only:
                raise BackendError("this request needs the xAI API because " + "; ".join(api_only)
                                   + ", and XAI_API_KEY is not set (https://console.x.ai/). "
                                   "Without those options it can run on the Grok CLI.", setup=True)
            fixes = ["set XAI_API_KEY (https://console.x.ai/)"]
            if requested == "auto" and cli_problem:
                fixes.insert(0, cli_problem)
            raise BackendError("no backend available: " + "; or ".join(fixes), setup=True)
        if requested == "api":
            return "api", None
        return "api", "; ".join(api_only) if api_only else f"Grok CLI unavailable: {cli_problem}"
    if api_only:
        raise BackendError("--backend cli cannot serve this request: " + "; ".join(api_only))
    if cli_problem:
        raise BackendError(cli_problem, setup=True)
    return "cli", None


def research_rules(args, backend):
    parts = [PROFILE_PROMPTS["general"]]
    if args.profile != "general":
        parts.append(PROFILE_PROMPTS[args.profile])
    if args.output_format == "claims":
        parts.append(CLAIMS_SCHEMA_PROMPT)
    if backend == "cli":
        parts.append(grok_cli.CITATION_RULE)
    if args.system:
        parts.append(args.system)
    return parts


def run_api(args, query, model, reasoning_effort, x_options):
    api_key = os.environ.get("XAI_API_KEY")
    ensure_sdk()
    from xai_sdk import Client
    from xai_sdk.chat import user, system
    from xai_sdk.tools import web_search, x_search

    tools = []
    if args.tools in ("web", "both"):
        tools.append(web_search())
    if args.tools in ("x", "both"):
        tools.append(x_search(**x_options))

    chat_kwargs = {
        "model": model,
        "tools": tools,
        "include": ["inline_citations", "verbose_streaming"],
        "reasoning_effort": reasoning_effort,
    }
    if args.max_turns is not None:
        chat_kwargs["max_turns"] = args.max_turns
    if args.output_format == "claims":
        # The SDK converts this Pydantic model to xAI's constrained JSON schema.
        chat_kwargs["response_format"] = ClaimsResponse

    client = Client(api_key=api_key, timeout=3600)
    chat = client.chat.create(**chat_kwargs)
    # Apply premise verification and calibrated negative findings to every profile.
    for rule in research_rules(args, "api"):
        chat.append(system(rule))
    chat.append(user(query))

    start_time = time.time()
    content_parts = []
    tool_calls_log = []
    try:
        for response, chunk in chat.stream():
            for tool_call in chunk.tool_calls:
                tc_info = {"name": tool_call.function.name, "arguments": tool_call.function.arguments}
                tool_calls_log.append(tc_info)
                if args.verbose:
                    print(f"\n  🔧 {tc_info['name']}: {tc_info['arguments']}", file=sys.stderr)
            # Reasoning-token progress is intentionally not streamed: terminal
            # redraws can become persistent context noise in agent harnesses.
            if chunk.content:
                content_parts.append(chunk.content)
                if not args.json_output and args.output_format == "prose":
                    print(chunk.content, end="", flush=True)
    except Exception as e:
        print(f"\nError: xAI API request failed: {e}", file=sys.stderr)
        sys.exit(1)

    content = final_content(response, content_parts, args.output_format)
    claims = None
    if args.output_format == "claims":
        if not content.strip():
            fail_no_claims(args, len(tool_calls_log))
        try:
            claims = parse_claims(content)
        except ValueError as error:
            print(f"\nError: claims output failed schema validation: {error}", file=sys.stderr)
            sys.exit(1)

    return {
        "backend": "api",
        "model": model,
        "content": content,
        "claims": claims,
        "citations": list(response.citations) if response.citations else [],
        "usage": {
            "prompt_tokens": response.usage.prompt_tokens,
            "completion_tokens": response.usage.completion_tokens,
            "reasoning_tokens": response.usage.reasoning_tokens,
            "total_tokens": response.usage.total_tokens,
            "cached_prompt_text_tokens": response.usage.cached_prompt_text_tokens,
        },
        "tool_usage": dict(response.server_side_tool_usage) if response.server_side_tool_usage else {},
        "tool_calls": tool_calls_log,
        "elapsed": time.time() - start_time,
    }


def fail_no_claims(args, tool_call_count):
    turn_hint = (
        f" The run was capped at --max-turns {args.max_turns}; retry with a higher limit or omit the flag."
        if args.max_turns is not None
        else " Retry the request; no final structured content was returned."
    )
    print(
        f"\nError: research returned no final claims response after {tool_call_count} tool calls.{turn_hint}",
        file=sys.stderr,
    )
    sys.exit(1)


def run_cli(args, query, grok, reasoning_effort, runner=None):
    print(f"[grok-research] Backend: {BACKEND_LABELS['cli']}. This usually takes 1-3 minutes.", file=sys.stderr)
    kwargs = {"runner": runner} if runner else {}
    try:
        run = grok_cli.run(
            grok, query,
            rules="\n\n".join(research_rules(args, "cli")),
            tools=args.tools,
            model=args.model,
            effort=reasoning_effort,
            max_turns=args.max_turns,
            json_schema=ClaimsResponse.model_json_schema() if args.output_format == "claims" else None,
            **kwargs,
        )
    except grok_cli.CliError as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(3 if error.setup else 1)

    end = run["end"]
    calls = run["tool_calls"]
    if run.get("x_refused"):
        if args.tools == "x":
            print(f"Error: {grok_cli.X_REFUSED_HINT}.", file=sys.stderr)
            sys.exit(3)
        print(f"[grok-research] Warning: {grok_cli.X_REFUSED_HINT}. This run covers the web only.", file=sys.stderr)
    searched = grok_cli.research_calls(calls)
    if args.verbose:
        for call in calls:
            print(f"  🔧 {call['name']} ({call.get('status')}): {call['arguments']}", file=sys.stderr)
    if end is None:
        print("Error: the Grok CLI output ended without a final event, so the run did not finish. Retry.",
              file=sys.stderr)
        sys.exit(1)
    if end.get("stopReason") not in (None, "end_turn"):
        print(f"[grok-research] Warning: the Grok CLI stopped with {end.get('stopReason')!r}; "
              "the answer may be incomplete (raise --max-turns or omit it).", file=sys.stderr)

    content = run["text"]
    claims = None
    if args.output_format == "claims":
        if not searched:
            print("\nError: the Grok CLI answered without searching, so the claims are unsupported. "
                  "Retry, or use --backend api.", file=sys.stderr)
            sys.exit(1)
        structured = end.get("structuredOutput")
        if structured is None:
            fail_no_claims(args, len(calls))
        try:
            claims = ClaimsResponse.model_validate(structured).model_dump(mode="json")
        except ValueError as error:
            print(f"\nError: claims output failed schema validation: {error}", file=sys.stderr)
            sys.exit(1)
        content = json.dumps(structured)
    else:
        if not content:
            hint = (f" It wrote {len(run['narration'])} progress note(s) before its last tool call; "
                    "--json includes them as narration." if run["narration"] else "")
            stop = end.get("stopReason")
            print(f"Error: the Grok CLI stopped (stopReason {stop!r}) without writing an answer after its last "
                  f"tool call.{hint} Retry, or raise --max-turns.", file=sys.stderr)
            if args.json_output:
                print(json.dumps({"backend": "cli", "error": "no answer", "narration": run["narration"],
                                  "tool_calls": calls, "session_id": end.get("sessionId")}, indent=2, default=str))
            sys.exit(1)
        if not searched:
            print("[grok-research] Warning: the Grok CLI answered without a completed search; "
                  "treat the answer as unverified.", file=sys.stderr)

    citations = grok_cli.markdown_links(content)
    if claims:
        for claim in claims["claims"]:
            for evidence in claim["evidence"]:
                if evidence["url"] not in citations:
                    citations.append(evidence["url"])

    if not args.json_output and args.output_format == "prose":
        print(content, end="", flush=True)
    return {
        "backend": "cli",
        "model": grok_cli.model_used(end, args.model),
        "content": content,
        "claims": claims,
        "citations": citations,
        "usage": grok_cli.usage(end),
        "tool_usage": grok_cli.tool_usage(calls),
        "tool_calls": calls,
        "elapsed": run["elapsed"],
        "cost_usd_equivalent": end.get("total_cost_usd"),
        "session_id": end.get("sessionId"),
        "narration": run["narration"],
    }


def print_report(args, result, reasoning_effort):
    x_posts = safe_expand_x_posts([*result["citations"], result["content"]], args.expand_x_limit) if args.expand_x else None
    usage = result["usage"]
    if args.json_output:
        output = {
            "backend": result["backend"],
            "model": result["model"],
            "reasoning_effort": reasoning_effort,
            "profile": args.profile,
            "output_format": args.output_format,
            "content": result["content"],
            "claims": result["claims"],
            "citations": result["citations"],
            "usage": usage,
            "tool_usage": result["tool_usage"],
            "tool_calls": result["tool_calls"],
            "elapsed_seconds": round(result["elapsed"], 2),
        }
        if result["backend"] == "cli":
            output["cost_usd_equivalent"] = result.get("cost_usd_equivalent")
            output["session_id"] = result.get("session_id")
            output["narration"] = result.get("narration", [])
        if x_posts is not None:
            output["x_posts"] = x_posts
        print(json.dumps(output, indent=2, default=str))
        return

    if args.output_format == "claims":
        print(json.dumps(result["claims"], indent=2))
    citations = result["citations"]
    print(f"\n\n---")
    print(f"Backend: {BACKEND_LABELS[result['backend']]}")
    print(f"Model: {result['model']} | Profile: {args.profile} | Reasoning effort: {reasoning_effort} | Time: {result['elapsed']:.1f}s")
    print(
        f"Tokens — prompt: {usage['prompt_tokens']}, "
        f"completion: {usage['completion_tokens']}, "
        f"reasoning: {usage['reasoning_tokens']}, "
        f"cached: {usage['cached_prompt_text_tokens']}"
    )
    if result.get("cost_usd_equivalent") is not None:
        print(f"Usage at API prices: ${result['cost_usd_equivalent']:.2f} (counted against the plan's weekly usage)")
    if result["tool_usage"]:
        print(f"Tools used: {result['tool_usage']}")
    if citations:
        print(f"Citations ({len(citations)}):")
        for c in citations[:20]:
            print(f"  {c}")
        if len(citations) > 20:
            print(f"  ... and {len(citations) - 20} more")
    if x_posts:
        print("\n" + format_x_posts(x_posts))
    elif x_posts is not None:
        print("\nNo X post links were cited.")


def print_check(args, grok, cli_problem, cli_kind, cli_models, has_key, x_options, credential_lines=(), major=None):
    version = f"version {major}.x" if major else "version unknown"
    print(f"Grok CLI: {f'ready ({grok}, signed in, {version})' if not cli_problem else cli_problem}")
    if not cli_problem and major != 1 and args.tools != "web":
        print("  note: X search not tested; Grok CLI 2.x refuses it for some accounts (see Grok CLI version in SKILL.md)")
    if cli_models:
        print(f"  models: {', '.join(cli_models)}")
    for line in credential_lines:
        print(f"  note: {line} sets a per-model api_key/env_key; runs with that model bill that key, not the plan")
    print(f"xAI API: {'XAI_API_KEY is set' if has_key else 'XAI_API_KEY is not set'}")
    api_only = api_only_reasons(args, x_options, cli_models)
    try:
        backend, note = choose_backend(args.backend, api_only=api_only, cli_problem=cli_problem, cli_kind=cli_kind,
                                       has_key=has_key)
        print(f"{args.backend} uses, for these options: {BACKEND_LABELS[backend]}" + (f" (because {note})" if note else ""))
    except BackendError as error:
        print(f"{args.backend} uses, for these options: nothing ({error})")
        return 3
    if not args.check_tools:
        return 0
    if cli_problem:
        print("--check-tools needs the Grok CLI.")
        return 3
    try:
        run = grok_cli.run(grok, grok_cli.TOOLS_PROMPT, rules="", tools=args.tools if args.tools != "web" else "both",
                           max_turns=1)
    except grok_cli.CliError as error:
        print(f"Tool check failed: {error}")
        return 3 if error.setup else 1
    tools = grok_cli.reported_tools(run["text"])
    print(f"Grok tools under the research flags: {', '.join(sorted(tools)) or '(none reported)'}")
    extra, missing = grok_cli.tool_check(tools, args.tools if args.tools != "web" else "both")
    if extra:
        print(f"Not research tools, still available: {', '.join(extra)}. Add them to DENYLIST in grok_cli.py.")
        return 1
    if missing:
        print(f"Research tools not reported: {', '.join(missing)}.")
        return 1
    print("Only the research tools are available.")
    return 0


def main():
    parser = argparse.ArgumentParser(
        description="Agentic web + X research with Grok: the Grok CLI on an account sign-in, or the xAI API"
    )
    parser.add_argument("query", nargs="*", help="Research question")
    parser.add_argument(
        "--backend",
        choices=["auto", "cli", "api"],
        default="auto",
        help="auto (default): the Grok CLI when it is signed in, else the xAI API",
    )
    parser.add_argument("--check", action="store_true", help="Show which backends are ready and exit")
    parser.add_argument(
        "--check-tools",
        action="store_true",
        help="With --check: also ask the Grok CLI which tools it has under the research flags (one short run)",
    )
    parser.add_argument(
        "--tools",
        choices=["web", "x", "both"],
        default="both",
        help="Which search tools to enable (default: both; web alone needs the API)",
    )
    parser.add_argument(
        "--model",
        default=None,
        help=f"Model to use (default: {DEFAULT_API_MODEL} on the API, the CLI's default on the CLI)",
    )
    parser.add_argument(
        "--reasoning-effort",
        choices=["low", "medium", "high", "xhigh"],
        default="high",
        help="Reasoning effort (default: high). xhigh requires Grok 4.6 or a newer compatible model.",
    )
    parser.add_argument(
        "--no-reasoning",
        action="store_true",
        help="Deprecated: use --reasoning-effort low. Current Grok models cannot disable reasoning.",
    )
    parser.add_argument(
        "--max-turns",
        type=positive_int,
        default=None,
        help="Max agentic turns (limits search depth)",
    )
    parser.add_argument(
        "--profile",
        choices=PROFILE_PROMPTS.keys(),
        default="general",
        help="Research profile (default: general)",
    )
    parser.add_argument(
        "--format",
        dest="output_format",
        choices=["prose", "claims"],
        default="prose",
        help="Output prose or a claims-and-evidence JSON object (default: prose)",
    )
    parser.add_argument(
        "--system",
        type=str,
        default=None,
        help="Optional system prompt appended to the selected research profile",
    )
    parser.add_argument(
        "--x-handles",
        metavar="HANDLES",
        help="Only search X posts by these accounts (comma-separated, @ optional; API backend)",
    )
    parser.add_argument(
        "--x-exclude-handles",
        metavar="HANDLES",
        help="Leave out X posts by these accounts (comma-separated; not with --x-handles; API backend)",
    )
    parser.add_argument("--x-from", metavar="YYYY-MM-DD", help="Only X posts from this date on (UTC; API backend)")
    parser.add_argument("--x-to", metavar="YYYY-MM-DD", help="Only X posts up to and including this date (UTC; API backend)")
    parser.add_argument(
        "--x-media",
        action="store_true",
        help="Let the model look at images and videos in X posts (more tokens; API backend)",
    )
    parser.add_argument(
        "--expand-x",
        action="store_true",
        help="After the answer, fetch the text of cited X posts from the public FixTweet API",
    )
    parser.add_argument(
        "--expand-x-limit",
        type=positive_int,
        default=10,
        metavar="N",
        help="Most cited X posts --expand-x fetches (default 10)",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Show tool calls on stderr; reasoning totals remain in the footer",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="json_output",
        help="Output structured JSON (backend, content, citations, usage, tool_calls)",
    )

    args = parser.parse_args()
    query = " ".join(args.query)
    if not query and not args.check:
        parser.error("a research question is required")
    if args.check_tools and not args.check:
        parser.error("--check-tools needs --check")

    try:
        x_options = x_search_options(args)
    except ValueError as error:
        parser.error(str(error))

    reasoning_effort = args.reasoning_effort
    if args.no_reasoning:
        print(
            "Warning: --no-reasoning is deprecated and current Grok models cannot disable reasoning; "
            "using --reasoning-effort low instead.",
            file=sys.stderr,
        )
        reasoning_effort = "low"

    has_key = bool(os.environ.get("XAI_API_KEY"))
    grok, cli_problem, cli_kind, cli_models = None, None, None, []
    if args.check or args.backend != "api":
        grok = grok_cli.find_grok()
        cli_problem, cli_models, cli_kind = grok_cli.status(grok)
    if args.check:
        sys.exit(print_check(args, grok, cli_problem, cli_kind, cli_models, has_key, x_options,
                             grok_cli.custom_credential_lines(),
                             major=None if cli_problem else grok_cli.major_version(grok)))

    try:
        backend, note = choose_backend(
            args.backend,
            api_only=api_only_reasons(args, x_options, cli_models),
            cli_problem=cli_problem,
            cli_kind=cli_kind,
            has_key=has_key,
        )
    except BackendError as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(3 if error.setup else 2)

    if backend == "api":
        model = args.model or DEFAULT_API_MODEL
        if not args.no_reasoning:
            validate_reasoning_effort(parser, model, reasoning_effort)
        label = f"[grok-research] Backend: {BACKEND_LABELS['api']}"
        print(label + (f". Using it because {note}." if note else "."), file=sys.stderr)
        result = run_api(args, query, model, reasoning_effort, x_options)
    else:
        result = run_cli(args, query, grok, reasoning_effort)
    print_report(args, result, reasoning_effort)


if __name__ == "__main__":
    main()
