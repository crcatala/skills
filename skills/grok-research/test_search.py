import unittest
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


if __name__ == "__main__":
    unittest.main()
