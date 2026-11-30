import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace

import search


VALID_CLAIMS = '''{
  "claims": [{
    "claim": "Example claim.",
    "confidence": "high",
    "evidence": [{
      "url": "https://example.com/source",
      "support": "The source states the example claim.",
      "source_type": "official"
    }]
  }],
  "limitations": ["Only one source was reviewed."]
}'''


class ClaimsParserTests(unittest.TestCase):
    def test_accepts_complete_claims_schema(self):
        self.assertEqual(search.parse_claims(VALID_CLAIMS)["claims"][0]["confidence"], "high")

    def test_rejects_empty_claims_array(self):
        with self.assertRaises(ValueError):
            search.parse_claims('{"claims": [], "limitations": ["Research not yet complete; gathering official Brave documentation."]}')

    def test_rejects_missing_evidence(self):
        with self.assertRaisesRegex(ValueError, "evidence"):
            search.parse_claims('{"claims":[{"claim":"x","confidence":"high","evidence":[]}],"limitations":[]}')

    def test_rejects_invalid_evidence_fields(self):
        with self.assertRaises(ValueError):
            search.parse_claims('{"claims":[{"claim":"x","confidence":"high","evidence":[{"url":"file:///tmp/source","support":"x","source_type":"official"}]}],"limitations":[]}')
        with self.assertRaises(ValueError):
            search.parse_claims('{"claims":[{"claim":"x","confidence":"high","evidence":[{"url":"https://example.com","support":"x","source_type":"unknown"}]}],"limitations":[]}')

    def test_uses_final_structured_stream_content_without_concatenation(self):
        progressive_chunks = ['{"claims":[]', '{"claims":[],"limitations":[]}']
        response = SimpleNamespace(content='{"claims":[],"limitations":[]}')
        self.assertEqual(search.final_content(response, progressive_chunks, "claims"), response.content)
        self.assertEqual(search.final_content(SimpleNamespace(content=""), progressive_chunks, "claims"), progressive_chunks[-1])
        self.assertEqual(search.final_content(response, ["hello", " world"], "prose"), "hello world")



def x_args(**overrides):
    base = dict(tools="both", x_handles=None, x_exclude_handles=None, x_from=None, x_to=None, x_media=False)
    base.update(overrides)
    return SimpleNamespace(**base)


class XSearchOptionTests(unittest.TestCase):
    def test_no_flags_means_no_options(self):
        self.assertEqual(search.x_search_options(x_args()), {})

    def test_handles_are_cleaned(self):
        options = search.x_search_options(x_args(x_handles="@example, other_account example"))
        self.assertEqual(options["allowed_x_handles"], ["example", "other_account"])
        options = search.x_search_options(x_args(x_exclude_handles="spam_bot"))
        self.assertEqual(options["excluded_x_handles"], ["spam_bot"])

    def test_rejects_invalid_combinations(self):
        cases = [
            (x_args(x_handles="a", x_exclude_handles="b"), "cannot be used together"),
            (x_args(x_handles="not a-handle!"), "not an X handle"),
            (x_args(x_from="30/11/2026"), "YYYY-MM-DD"),
            (x_args(x_from="2026-12-01", x_to="2026-11-01"), "after"),
            (x_args(tools="web", x_handles="example"), "--tools x"),
        ]
        for args, message in cases:
            with self.assertRaisesRegex(ValueError, message):
                search.x_search_options(args)

    def test_dates_are_whole_utc_days_and_media_enables_both(self):
        options = search.x_search_options(x_args(x_from="2026-11-01", x_to="2026-11-30", x_media=True))
        self.assertEqual(str(options["from_date"]), "2026-11-01 00:00:00+00:00")
        # to_date is an exclusive bound, so the last day runs to the next midnight.
        self.assertEqual(str(options["to_date"]), "2026-12-01 00:00:00+00:00")
        same_day = search.x_search_options(x_args(x_from="2026-11-30", x_to="2026-11-30"))
        self.assertLess(same_day["from_date"], same_day["to_date"])
        self.assertTrue(options["enable_image_understanding"])
        self.assertTrue(options["enable_video_understanding"])


class ExpandXTests(unittest.TestCase):
    def test_finds_status_ids_in_citations_and_content(self):
        texts = ["https://x.com/a/status/1", "https://example.com", "see [[1]](https://twitter.com/b/status/2) and https://x.com/a/status/1"]
        self.assertEqual(search.x_status_ids(texts, 10), ["1", "2"])
        self.assertEqual(search.x_status_ids(texts, 1), ["1"])
        self.assertEqual(search.x_status_ids(texts, 0), [])

    def test_fetch_retries_404(self):
        calls = []

        def opener(url, timeout):
            calls.append(url)
            if len(calls) == 1:
                raise search.urllib.error.HTTPError(url, 404, "nf", {}, None)
            return {"code": 200, "tweet": {"id": "1", "text": "hi"}}
        self.assertEqual(search.fetch_x_post("1", opener=opener, sleep=lambda _: None)["text"], "hi")
        self.assertEqual(calls, ["https://api.fxtwitter.com/status/1"] * 2)

    def test_expand_and_format_keep_exact_text_and_failures(self):
        def fetch(status_id):
            if status_id == "2":
                raise RuntimeError("HTTP 404")
            return {"url": "https://x.com/a/status/1", "text": "Line one.\nLine two.", "likes": 5,
                    "author": {"screen_name": "a", "name": "A"}, "created_at": "d",
                    "media": {"all": [{"url": "https://video.example/v.mp4"}]}}
        posts = search.expand_x_posts(["https://x.com/a/status/1 https://x.com/b/status/2"], 10, fetch=fetch)
        self.assertEqual(posts[0]["text"], "Line one.\nLine two.")
        self.assertEqual(posts[1]["error"], "HTTP 404")
        out = search.format_x_posts(posts)
        self.assertIn("  > Line one.\n  > Line two.", out)
        self.assertIn("media: https://video.example/v.mp4", out)
        self.assertIn("https://x.com/i/status/2: could not fetch (HTTP 404)", out)

    def test_unexpected_errors_never_escape(self):
        def fetch(status_id):
            raise search.http.client.IncompleteRead(b"{")
        posts = search.expand_x_posts(["https://x.com/a/status/1"], 10, fetch=fetch)
        self.assertIn("error", posts[0])

        def expand(texts, limit):
            raise KeyError("boom")
        posts = search.safe_expand_x_posts(["x"], 10, expand=expand)
        self.assertIn("could not expand X posts", posts[0]["error"])
        self.assertIn("X posts: could not fetch", search.format_x_posts(posts))

    def test_fetch_survives_truncated_response(self):
        def opener(url, timeout):
            raise search.http.client.IncompleteRead(b"{")
        with self.assertRaisesRegex(RuntimeError, "IncompleteRead"):
            search.fetch_x_post("1", opener=opener, sleep=lambda _: None, attempts=1)

    def test_limit_must_be_positive(self):
        self.assertEqual(search.positive_int("3"), 3)
        with self.assertRaises(search.argparse.ArgumentTypeError):
            search.positive_int("0")



class BackendChoiceTests(unittest.TestCase):
    def choose(self, requested="auto", api_only=(), cli_problem=None, has_key=True):
        return search.choose_backend(requested, api_only=list(api_only), cli_problem=cli_problem, has_key=has_key)

    def test_auto_prefers_cli(self):
        self.assertEqual(self.choose(), ("cli", None))
        self.assertEqual(self.choose(has_key=False), ("cli", None))

    def test_auto_falls_back_to_api_with_reason(self):
        self.assertEqual(self.choose(cli_problem="not signed in"), ("api", "Grok CLI unavailable: not signed in"))
        self.assertEqual(self.choose(api_only=["filters"]), ("api", "filters"))

    def test_nothing_available_names_both_fixes(self):
        with self.assertRaises(search.BackendError) as caught:
            self.choose(cli_problem="the Grok CLI is not signed in", has_key=False)
        self.assertTrue(caught.exception.setup)
        self.assertIn("not signed in", str(caught.exception))
        self.assertIn("XAI_API_KEY", str(caught.exception))

    def test_explicit_backends(self):
        self.assertEqual(self.choose("api"), ("api", None))
        self.assertEqual(self.choose("cli", cli_problem=None, has_key=False), ("cli", None))
        with self.assertRaisesRegex(search.BackendError, "XAI_API_KEY"):
            self.choose("api", has_key=False)
        with self.assertRaisesRegex(search.BackendError, "cannot serve"):
            self.choose("cli", api_only=["filters"])
        with self.assertRaises(search.BackendError) as caught:
            self.choose("cli", cli_problem="not signed in")
        self.assertTrue(caught.exception.setup)

    def test_api_only_reasons(self):
        args = SimpleNamespace(tools="both", model=None)
        self.assertEqual(search.api_only_reasons(args, {}, ["grok-4.7"]), [])
        self.assertIn("--x-*", search.api_only_reasons(args, {"allowed_x_handles": ["a"]}, [])[0])
        self.assertIn("--tools web", search.api_only_reasons(SimpleNamespace(tools="web", model=None), {}, [])[0])
        self.assertIn("grok-4.3", search.api_only_reasons(SimpleNamespace(tools="both", model="grok-4.3"), {}, ["grok-4.7"])[0])
        self.assertEqual(search.api_only_reasons(SimpleNamespace(tools="both", model="grok-4.6"), {}, ["grok-4.6"]), [])

    def test_rules_per_backend(self):
        args = SimpleNamespace(profile="factual", output_format="claims", system="Focus on Linux.")
        cli = search.research_rules(args, "cli")
        api = search.research_rules(args, "api")
        self.assertEqual(cli[0], search.PROFILE_PROMPTS["general"])
        self.assertIn(search.PROFILE_PROMPTS["factual"], cli)
        self.assertIn(search.CLAIMS_SCHEMA_PROMPT, cli)
        self.assertIn(search.grok_cli.CITATION_RULE, cli)
        self.assertNotIn(search.grok_cli.CITATION_RULE, api)
        self.assertEqual(cli[-1], "Focus on Linux.")



def cli_args(**overrides):
    base = dict(profile="general", output_format="prose", system=None, tools="both", model=None, max_turns=None,
                verbose=False, json_output=False)
    base.update(overrides)
    return SimpleNamespace(**base)


def cli_stream(*items):
    return "\n".join(json.dumps(item) for item in items)


SEARCH_CALL = {"type": "tool_call", "toolCallId": "a", "kind": "search", "toolName": "Web search:",
               "rawInput": {"variant": "WebSearch", "backend": True}}


def end_event(**extra):
    return {"type": "end", "stopReason": "end_turn", "usage": {}, "modelUsage": {"grok-4.7-build": {}}, **extra}


class RunCliTests(unittest.TestCase):
    def run_cli(self, stdout, **overrides):
        def runner(argv, **kwargs):
            return SimpleNamespace(returncode=0, stdout=stdout, stderr="")
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            result = search.run_cli(cli_args(**overrides), "q", "/bin/true", "high", runner=runner)
        return result, out.getvalue(), err.getvalue()

    def test_prose_prints_answer_and_collects_citations(self):
        stdout = cli_stream({"type": "text", "data": "Checking."}, SEARCH_CALL,
                            {"type": "text", "data": "Answer [[1]](https://example.com/a)."}, end_event(total_cost_usd=0.3))
        result, out, err = self.run_cli(stdout)
        self.assertEqual(out, "Answer [[1]](https://example.com/a).")
        self.assertEqual(result["citations"], ["https://example.com/a"])
        self.assertEqual(result["cost_usd_equivalent"], 0.3)
        self.assertEqual(result["model"], "grok-4.7-build")
        self.assertIn("Grok CLI", err)

    def test_prose_without_searching_warns(self):
        _, _, err = self.run_cli(cli_stream({"type": "text", "data": "From memory."}, end_event()))
        self.assertIn("without searching", err)

    def test_claims_need_searches(self):
        stdout = cli_stream(end_event(structuredOutput=json.loads(VALID_CLAIMS)))
        with self.assertRaises(SystemExit) as caught:
            self.run_cli(stdout, output_format="claims")
        self.assertEqual(caught.exception.code, 1)

    def test_claims_come_from_structured_output(self):
        stdout = cli_stream({"type": "text", "data": '{"claims": "placeholder"}'}, SEARCH_CALL,
                            end_event(structuredOutput=json.loads(VALID_CLAIMS)))
        result, out, _ = self.run_cli(stdout, output_format="claims")
        self.assertEqual(result["claims"]["claims"][0]["confidence"], "high")
        self.assertEqual(result["citations"], ["https://example.com/source"])
        self.assertEqual(out, "")

    def test_invalid_claims_fail(self):
        stdout = cli_stream(SEARCH_CALL, end_event(structuredOutput={"claims": [], "limitations": []}))
        with self.assertRaises(SystemExit):
            self.run_cli(stdout, output_format="claims")

    def test_stopped_early_warns(self):
        stdout = cli_stream(SEARCH_CALL, {"type": "text", "data": "Partial."}, end_event(stopReason="max_turns"))
        _, _, err = self.run_cli(stdout)
        self.assertIn("may be incomplete", err)


if __name__ == "__main__":
    unittest.main()
