#!/usr/bin/env python3
"""
Grok Search — agentic web + X search via xAI's API.

Uses Grok 4.6 with server-side web_search and x_search tools.
The model autonomously decides how many searches to perform, follows links,
and synthesizes a final answer with citations.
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

from pydantic import BaseModel, Field, HttpUrl


MIN_XAI_SDK_VERSION = "1.19.0"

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


def main():
    parser = argparse.ArgumentParser(
        description="Agentic research using Grok 4.6 via xAI API (web + X search)"
    )
    parser.add_argument("query", nargs="+", help="Search query")
    parser.add_argument(
        "--tools",
        choices=["web", "x", "both"],
        default="both",
        help="Which search tools to enable (default: both)",
    )
    parser.add_argument(
        "--model",
        default="grok-4.6",
        help="Model to use (default: grok-4.6)",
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
        help="Deprecated: use --reasoning-effort low. Current Grok 4.6 API cannot disable reasoning.",
    )
    parser.add_argument(
        "--max-turns",
        type=int,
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
        help="Only search X posts by these accounts (comma-separated, @ optional)",
    )
    parser.add_argument(
        "--x-exclude-handles",
        metavar="HANDLES",
        help="Leave out X posts by these accounts (comma-separated; not with --x-handles)",
    )
    parser.add_argument("--x-from", metavar="YYYY-MM-DD", help="Only X posts from this date on (UTC)")
    parser.add_argument("--x-to", metavar="YYYY-MM-DD", help="Only X posts up to and including this date (UTC)")
    parser.add_argument(
        "--x-media",
        action="store_true",
        help="Let the model look at images and videos in X posts (more tokens)",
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
        help="Output structured JSON (content, citations, usage, tool_calls)",
    )

    args = parser.parse_args()
    query = " ".join(args.query)

    if not args.no_reasoning:
        validate_reasoning_effort(parser, args.model, args.reasoning_effort)
    try:
        x_options = x_search_options(args)
    except ValueError as error:
        parser.error(str(error))

    api_key = os.environ.get("XAI_API_KEY")
    if not api_key:
        print("Error: XAI_API_KEY environment variable is required.", file=sys.stderr)
        print("Get your API key at: https://console.x.ai/", file=sys.stderr)
        sys.exit(1)

    xai_sdk = ensure_sdk()
    from xai_sdk import Client
    from xai_sdk.chat import user, system
    from xai_sdk.tools import web_search, x_search

    # Build tool list
    tools = []
    if args.tools in ("web", "both"):
        tools.append(web_search())
    if args.tools in ("x", "both"):
        tools.append(x_search(**x_options))

    # Select model and reasoning effort. Older Grok models used separate
    # "-non-reasoning" slugs; current models use reasoning_effort instead.
    model = args.model
    reasoning_effort = args.reasoning_effort
    if args.no_reasoning:
        print(
            "Warning: --no-reasoning is deprecated and Grok 4.6 cannot disable reasoning; "
            "using --reasoning-effort low instead.",
            file=sys.stderr,
        )
        reasoning_effort = "low"

    # Build chat kwargs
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
    chat.append(system(PROFILE_PROMPTS["general"]))
    if args.profile != "general":
        chat.append(system(PROFILE_PROMPTS[args.profile]))
    if args.output_format == "claims":
        chat.append(system(CLAIMS_SCHEMA_PROMPT))
    if args.system:
        chat.append(system(args.system))

    chat.append(user(query))

    # Stream the response
    start_time = time.time()
    content_parts = []
    tool_calls_log = []

    try:
        for response, chunk in chat.stream():
            # Log tool calls
            for tool_call in chunk.tool_calls:
                tc_info = {
                    "name": tool_call.function.name,
                    "arguments": tool_call.function.arguments,
                }
                tool_calls_log.append(tc_info)
                if args.verbose:
                    print(
                        f"\n  🔧 {tc_info['name']}: {tc_info['arguments']}",
                        file=sys.stderr,
                    )

            # Collect content. Reasoning-token progress is intentionally not streamed:
            # terminal redraws can become persistent context noise in agent harnesses.
            if chunk.content:
                content_parts.append(chunk.content)
                if not args.json_output and args.output_format == "prose":
                    print(chunk.content, end="", flush=True)
    except Exception as e:
        print(f"\nError: xAI API request failed: {e}", file=sys.stderr)
        sys.exit(1)

    elapsed = time.time() - start_time
    content = final_content(response, content_parts, args.output_format)

    claims = None
    if args.output_format == "claims":
        if not content.strip():
            turn_hint = (
                f" The run was capped at --max-turns {args.max_turns}; retry with a higher limit or omit the flag."
                if args.max_turns is not None
                else " Retry the request; no final structured content was returned."
            )
            print(
                f"\nError: research returned no final claims response after {len(tool_calls_log)} tool calls.{turn_hint}",
                file=sys.stderr,
            )
            sys.exit(1)
        try:
            claims = parse_claims(content)
        except ValueError as error:
            print(f"\nError: claims output failed schema validation: {error}", file=sys.stderr)
            sys.exit(1)

    # Gather citations
    citations = list(response.citations) if response.citations else []

    # Gather usage
    usage = {
        "prompt_tokens": response.usage.prompt_tokens,
        "completion_tokens": response.usage.completion_tokens,
        "reasoning_tokens": response.usage.reasoning_tokens,
        "total_tokens": response.usage.total_tokens,
        "cached_prompt_text_tokens": response.usage.cached_prompt_text_tokens,
    }

    # Gather tool usage
    tool_usage = {}
    if response.server_side_tool_usage:
        tool_usage = dict(response.server_side_tool_usage)

    x_posts = safe_expand_x_posts([*citations, content], args.expand_x_limit) if args.expand_x else None

    if args.json_output:
        output = {
            "model": model,
            "reasoning_effort": reasoning_effort,
            "profile": args.profile,
            "output_format": args.output_format,
            "content": content,
            "claims": claims,
            "citations": citations,
            "usage": usage,
            "tool_usage": tool_usage,
            "tool_calls": tool_calls_log,
            "elapsed_seconds": round(elapsed, 2),
        }
        if x_posts is not None:
            output["x_posts"] = x_posts
        print(json.dumps(output, indent=2, default=str))
    else:
        if args.output_format == "claims":
            print(json.dumps(claims, indent=2))
        # Print footer with metadata
        print(f"\n\n---")
        print(f"Model: {model} | Profile: {args.profile} | Reasoning effort: {reasoning_effort} | Time: {elapsed:.1f}s")
        print(
            f"Tokens — prompt: {usage['prompt_tokens']}, "
            f"completion: {usage['completion_tokens']}, "
            f"reasoning: {usage['reasoning_tokens']}, "
            f"cached: {usage['cached_prompt_text_tokens']}"
        )
        if tool_usage:
            print(f"Tools used: {tool_usage}")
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


if __name__ == "__main__":
    main()
