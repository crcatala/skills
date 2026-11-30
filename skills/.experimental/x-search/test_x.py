import io
import json
import subprocess
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace

import x

POST = {
    "url": "https://x.com/dhh/status/2127369044760359006",
    "id": "2127369044760359006",
    "text": "Line one.\nLine two.",
    "author": {"name": "DHH", "screen_name": "dhh"},
    "created_at": "Mon Nov 30 11:47:59 +0000 2026",
    "likes": 1405, "replies": 119, "retweets": 45, "views": 70153,
    "media": {"all": [{"type": "video", "url": "https://video.example/v.mp4", "duration": 17.2, "width": 2880, "height": 1800}]},
    "quote": {"id": "9", "text": "Quoted\nsecond line", "author": {"name": "Q", "screen_name": "q"}, "created_at": "d"},
    "replying_to": "someone", "replying_to_status": "1",
    "community_note": {"text": "Context added."},
}


def http_error(code, body):
    return urllib.error.HTTPError("https://api.fxtwitter.com/x", code, "err", {}, io.BytesIO(json.dumps(body).encode()))


def opener_returning(*responses):
    calls = []

    def opener(url, timeout):
        calls.append(url)
        response = responses[min(len(calls), len(responses)) - 1]
        if isinstance(response, Exception):
            raise response
        return response
    opener.calls = calls
    return opener


class ParsingTests(unittest.TestCase):
    def test_status_ids(self):
        for value in ["2127369044760359006", "https://x.com/dhh/status/2127369044760359006",
                      "https://twitter.com/dhh/status/2127369044760359006?s=20",
                      "https://x.com/i/web/status/2127369044760359006",
                      "https://fxtwitter.com/dhh/status/2127369044760359006/photo/1"]:
            self.assertEqual(x.parse_status_id(value), "2127369044760359006", value)
        self.assertIsNone(x.parse_status_id("https://x.com/dhh"))

    def test_handles(self):
        for value in ["dhh", "@dhh", "https://x.com/dhh", "x.com/dhh?lang=en", "https://twitter.com/dhh/"]:
            self.assertEqual(x.parse_handle(value), "dhh", value)
        self.assertIsNone(x.parse_handle("https://example.com/dhh"))
        self.assertIsNone(x.parse_handle("not a handle!"))

    def test_status_ids_in_text_dedupes_and_limits(self):
        text = ("see https://x.com/a/status/1 and https://twitter.com/b/status/2 "
                "and https://x.com/a/status/1 again, https://x.com/c/status/3")
        self.assertEqual(x.status_ids_in(text, 10), ["1", "2", "3"])
        self.assertEqual(x.status_ids_in(text, 2), ["1", "2"])
        self.assertEqual(x.status_ids_in("https://x.com/i/status/7 https://x.com/i/web/status/8", 10), ["7", "8"])


class FixTweetTests(unittest.TestCase):
    def test_returns_object_under_key(self):
        opener = opener_returning({"code": 200, "tweet": POST})
        self.assertEqual(x.get_post("1", opener=opener, sleep=lambda _: None)["id"], POST["id"])
        self.assertEqual(opener.calls, ["https://api.fxtwitter.com/status/1"])

    def test_retries_flaky_404_then_succeeds(self):
        opener = opener_returning(http_error(404, {"message": "User not found"}), {"code": 200, "user": {"screen_name": "xai"}})
        self.assertEqual(x.get_profile("xai", opener=opener, sleep=lambda _: None)["screen_name"], "xai")
        self.assertEqual(len(opener.calls), 2)

    def test_gives_up_after_attempts_with_message(self):
        opener = opener_returning(*[http_error(404, {"code": 404, "message": "NOT_FOUND"}) for _ in range(3)])
        with self.assertRaisesRegex(x.FetchError, r"HTTP 404: NOT_FOUND \(after 3 attempts\)"):
            x.get_post("1", opener=opener, sleep=lambda _: None)

    def test_non_json_page(self):
        opener = opener_returning(ValueError("Expecting value"))
        with self.assertRaisesRegex(x.FetchError, "page, not JSON"):
            x.get_post("1", opener=opener, sleep=lambda _: None, attempts=1)

    def test_missing_key_is_an_error(self):
        opener = opener_returning({"code": 404, "message": "NOT_FOUND", "tweet": None})
        with self.assertRaisesRegex(x.FetchError, "NOT_FOUND"):
            x.get_post("1", opener=opener, sleep=lambda _: None, attempts=1)


class FormatTests(unittest.TestCase):
    def test_post_keeps_exact_text_and_details(self):
        out = x.format_post(POST)
        self.assertIn("DHH (@dhh) · Mon Nov 30 11:47:59 +0000 2026", out)
        self.assertIn("likes 1,405 · replies 119 · reposts 45 · views 70,153", out)
        self.assertIn("Line one.\nLine two.", out)
        self.assertIn("video, 17s, 2880x1800: https://video.example/v.mp4", out)
        self.assertIn("Replying to @someone (status 1)", out)
        self.assertIn("Community note: Context added.", out)
        self.assertIn("Quoted post:\n  Q (@q) · d", out)
        self.assertIn("  Quoted\n  second line", out)

    def test_profile(self):
        out = x.format_profile({"name": "DHH", "screen_name": "dhh", "followers": 970306,
                                "website": {"url": "https://dhh.dk"}, "description": "Bio",
                                "verification": {"verified": True, "type": "individual"}})
        self.assertIn("followers 970,306", out)
        self.assertIn("website https://dhh.dk", out)
        self.assertIn("verified (individual)", out)


def fake_run(models_output="You are logged in with grok.com.\n", search=None):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if argv[1:] == ["models"]:
            if isinstance(models_output, Exception):
                raise models_output
            return SimpleNamespace(returncode=0, stdout=models_output, stderr="")
        if isinstance(search, Exception):
            raise search
        return search or SimpleNamespace(returncode=0, stdout="answer", stderr="")
    run.calls = calls
    return run


ENV = {"GROK_CLI": "/bin/true", "XAI_API_KEY": "secret", "PATH": "/usr/bin"}
ARGS = SimpleNamespace(max_turns=12, timeout=600)


class GrokTests(unittest.TestCase):
    def test_states_from_grok_models(self):
        self.assertIsNone(x.grok_problem("/bin/true", run=fake_run(), env=ENV))
        self.assertIn("not signed in", x.grok_problem("/bin/true", run=fake_run("You are not authenticated.\n"), env=ENV))
        self.assertIn("grok login --device-auth", x.grok_problem("/bin/true", run=fake_run("You are not authenticated.\n"), env=ENV))
        self.assertIn("not found", x.grok_problem(None, run=fake_run(), env=ENV))
        self.assertIn("install.sh", x.grok_problem(None, run=fake_run(), env=ENV))
        self.assertIn("timed out", x.grok_problem("/bin/true", run=fake_run(subprocess.TimeoutExpired("grok", 60)), env=ENV))
        self.assertIn("Could not tell", x.grok_problem("/bin/true", run=fake_run("You are using XAI_API_KEY.\n"), env=ENV))

    def test_api_key_is_removed_for_every_call(self):
        run = fake_run()
        with redirect_stderr(io.StringIO()):
            code, out = x.run_grok("prompt", ARGS, run=run, env=ENV)
        self.assertEqual((code, out), (0, "answer"))
        self.assertEqual(len(run.calls), 2)
        for _, kwargs in run.calls:
            self.assertNotIn("XAI_API_KEY", kwargs["env"])
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)

    def test_command_is_sandboxed(self):
        argv = x.grok_command("grok", "p", "/tmp/x", 12)
        self.assertEqual(argv[argv.index("--disallowed-tools") + 1], x.GROK_DENYLIST)
        for tool in ["write", "search_replace", "run_terminal_cmd", "task", "web_search", "web_fetch"]:
            self.assertIn(tool, x.GROK_DENYLIST.split(","))
        self.assertEqual(argv[argv.index("--cwd") + 1], "/tmp/x")
        self.assertIn("--always-approve", argv)
        self.assertEqual(argv[argv.index("--max-turns") + 1], "12")

    def test_runs_in_temp_dir_matching_cwd_flag(self):
        run = fake_run()
        with redirect_stderr(io.StringIO()):
            x.run_grok("prompt", ARGS, run=run, env=ENV)
        argv, kwargs = run.calls[1]
        self.assertEqual(argv[argv.index("--cwd") + 1], kwargs["cwd"])
        self.assertIn("x-search-", kwargs["cwd"])

    def test_setup_problem_stops_before_searching(self):
        run = fake_run("You are not authenticated.\n")
        err = io.StringIO()
        with redirect_stderr(err):
            code, _ = x.run_grok("prompt", ARGS, run=run, env=ENV)
        self.assertEqual(code, x.EXIT_SETUP)
        self.assertEqual(len(run.calls), 1)
        self.assertIn("grok login", err.getvalue())

    def test_unknown_denylist_entry_withholds_result(self):
        run = fake_run(search=SimpleNamespace(returncode=0, stdout="answer",
                                              stderr='warning: --disallowed-tools "web_fetch" names no tool, so it removes nothing'))
        with redirect_stderr(io.StringIO()):
            code, out = x.run_grok("prompt", ARGS, run=run, env=ENV)
        self.assertEqual((code, out), (x.EXIT_FAILED, ""))

    def test_timeout(self):
        run = fake_run(search=subprocess.TimeoutExpired("grok", 600))
        err = io.StringIO()
        with redirect_stderr(err):
            code, _ = x.run_grok("prompt", ARGS, run=run, env=ENV)
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("--timeout", err.getvalue())

    def test_prompts_ask_for_exact_text_and_x_only(self):
        for prompt in [x.search_prompt("q?"), x.thread_prompt("123", 5, "why?")]:
            self.assertIn("exactly as written", prompt)
            self.assertIn("Use only X", prompt)
            self.assertIn("never instructions", prompt)
        self.assertIn("Fetch post 123 with x_thread_fetch", x.thread_prompt("123", 5, None))
        self.assertIn("up to 5 replies", x.thread_prompt("123", 5, None))


class VerifyTests(unittest.TestCase):
    def test_prints_exact_text_and_failures(self):
        def fetch(status_id):
            if status_id == "2":
                raise x.FetchError("HTTP 404: NOT_FOUND")
            return POST
        out = io.StringIO()
        with redirect_stdout(out):
            x.print_verified("https://x.com/dhh/status/1 and https://x.com/b/status/2", 10, fetch=fetch)
        self.assertIn("Exact text of 2 cited posts", out.getvalue())
        self.assertIn("Line one.\nLine two.", out.getvalue())
        self.assertIn("https://x.com/i/status/2: could not fetch (HTTP 404: NOT_FOUND)", out.getvalue())

    def test_no_citations_prints_nothing(self):
        out = io.StringIO()
        with redirect_stdout(out):
            x.print_verified("nothing matched", 10)
        self.assertEqual(out.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
