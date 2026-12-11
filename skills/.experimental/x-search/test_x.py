import http.client
import io
import json
import subprocess
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest import mock

import x

POST_ID = "1234567890123456789"
POST = {
    "url": f"https://x.com/example/status/{POST_ID}",
    "id": POST_ID,
    "text": "Line one.\nLine two.",
    "author": {"name": "Example Author", "screen_name": "example"},
    "created_at": "Mon Nov 30 11:47:59 +0000 2026",
    "likes": 1405, "replies": 119, "retweets": 45, "views": 70153,
    "media": {"all": [{"type": "video", "url": "https://video.example/v.mp4", "duration": 17.2, "width": 2880, "height": 1800}]},
    "quote": {"id": "9", "text": "Quoted\nsecond line", "author": {"name": "Q", "screen_name": "q"}, "created_at": "d"},
    "replying_to": "someone", "replying_to_status": "1",
    "community_note": {"text": "Context added."},
}


def http_error(code, body):
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    return urllib.error.HTTPError("https://api.fxtwitter.com/x", code, "err", {}, io.BytesIO(raw))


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


def no_sleep(_):
    pass


class ParsingTests(unittest.TestCase):
    def test_status_ids(self):
        for value in [POST_ID, f"https://x.com/example/status/{POST_ID}",
                      f"https://twitter.com/example/status/{POST_ID}?s=20",
                      f"https://x.com/i/web/status/{POST_ID}",
                      f"https://fxtwitter.com/example/status/{POST_ID}/photo/1"]:
            self.assertEqual(x.parse_status_id(value), POST_ID, value)
        self.assertIsNone(x.parse_status_id("https://x.com/example"))

    def test_handles(self):
        for value in ["example", "@example", "https://x.com/example", "x.com/example?lang=en", "https://twitter.com/example/"]:
            self.assertEqual(x.parse_handle(value), "example", value)
        self.assertIsNone(x.parse_handle("https://example.com/example"))
        self.assertIsNone(x.parse_handle("not a handle!"))

    def test_status_ids_in_text_dedupes_and_limits(self):
        text = ("see https://x.com/a/status/1 and https://twitter.com/b/status/2 "
                "and https://x.com/a/status/1 again, https://x.com/c/status/3")
        self.assertEqual(x.status_ids_in(text, 10), ["1", "2", "3"])
        self.assertEqual(x.status_ids_in(text, 2), ["1", "2"])
        self.assertEqual(x.status_ids_in(text, 0), [])
        self.assertEqual(x.status_ids_in("https://x.com/i/status/7 https://x.com/i/web/status/8", 10), ["7", "8"])

    def test_limits_must_be_positive(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            x.build_parser().parse_args(["search", "q", "--verify-limit", "0"])
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            x.build_parser().parse_args(["thread", "1", "--replies", "-1"])


class FixTweetTests(unittest.TestCase):
    def test_returns_object_under_key(self):
        opener = opener_returning({"code": 200, "tweet": POST})
        self.assertEqual(x.get_post("1", opener=opener, sleep=no_sleep)["id"], POST_ID)
        self.assertEqual(opener.calls, ["https://api.fxtwitter.com/status/1"])

    def test_retries_flaky_404_then_succeeds(self):
        opener = opener_returning(http_error(404, {"message": "User not found"}), {"code": 200, "user": {"screen_name": "example"}})
        self.assertEqual(x.get_profile("example", opener=opener, sleep=no_sleep)["screen_name"], "example")
        self.assertEqual(len(opener.calls), 2)

    def test_gives_up_after_attempts_with_message(self):
        opener = opener_returning(*[http_error(404, {"code": 404, "message": "NOT_FOUND"}) for _ in range(3)])
        with self.assertRaisesRegex(x.FetchError, r"HTTP 404: NOT_FOUND \(after 3 attempts\)"):
            x.get_post("1", opener=opener, sleep=no_sleep)

    def test_client_errors_stop_retrying(self):
        opener = opener_returning(http_error(403, {"message": "Forbidden"}))
        with self.assertRaisesRegex(x.FetchError, r"HTTP 403: Forbidden \(after 1 attempt\)"):
            x.get_post("1", opener=opener, sleep=no_sleep)
        self.assertEqual(len(opener.calls), 1)

    def test_odd_error_bodies_and_truncated_responses_are_fetch_errors(self):
        for error in [http_error(500, ["not", "an", "object"]), http_error(502, b"<html>"),
                      http.client.IncompleteRead(b"{")]:
            with self.assertRaises(x.FetchError, msg=repr(error)):
                x.get_post("1", opener=opener_returning(error), sleep=no_sleep, attempts=1)

    def test_non_json_page(self):
        opener = opener_returning(ValueError("Expecting value"))
        with self.assertRaisesRegex(x.FetchError, "page, not JSON"):
            x.get_post("1", opener=opener, sleep=no_sleep, attempts=1)

    def test_missing_key_is_an_error(self):
        opener = opener_returning({"code": 404, "message": "NOT_FOUND", "tweet": None})
        with self.assertRaisesRegex(x.FetchError, "NOT_FOUND"):
            x.get_post("1", opener=opener, sleep=no_sleep, attempts=1)


class FormatTests(unittest.TestCase):
    def test_post_keeps_text_and_details(self):
        out = x.format_post(POST)
        self.assertIn("Example Author (@example) · Mon Nov 30 11:47:59 +0000 2026", out)
        self.assertIn("likes 1,405 · replies 119 · reposts 45 · views 70,153", out)
        self.assertIn("Line one.\nLine two.", out)
        self.assertIn("video, 17s, 2880x1800: https://video.example/v.mp4", out)
        self.assertIn("Replying to @someone (status 1)", out)
        self.assertIn("Community note: Context added.", out)
        self.assertIn("Quoted post:\n  Q (@q) · d", out)
        self.assertIn("  Quoted\n  second line", out)

    def test_profile(self):
        out = x.format_profile({"name": "Example Author", "screen_name": "example", "followers": 970306,
                                "website": {"url": "https://example.com"}, "description": "Bio",
                                "verification": {"verified": True, "type": "individual"}})
        self.assertIn("followers 970,306", out)
        self.assertIn("website https://example.com", out)
        self.assertIn("verified (individual)", out)


class PostCommandTests(unittest.TestCase):
    def run_post(self, targets, fetch, json_output=False):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(x, "get_post", side_effect=fetch), redirect_stdout(out), redirect_stderr(err):
            code = x.cmd_post(SimpleNamespace(targets=targets, json=json_output))
        return code, out.getvalue(), err.getvalue()

    def test_success(self):
        code, out, _ = self.run_post([POST_ID], lambda _: POST)
        self.assertEqual(code, 0)
        self.assertIn("Line one.", out)

    def test_partial_failure_prints_the_rest_and_exits_1(self):
        def fetch(status_id):
            if status_id == "2":
                raise x.FetchError("HTTP 404: NOT_FOUND")
            return POST
        code, out, err = self.run_post(["1", "https://x.com/a/status/2", "nope"], fetch)
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("Line one.", out)
        self.assertIn("Could not fetch https://x.com/i/status/2", err)
        self.assertIn("Not a post URL or id: nope", err)

    def test_json_shape(self):
        def fetch(status_id):
            if status_id == "2":
                raise x.FetchError("gone")
            return POST
        code, out, _ = self.run_post(["1", "2"], fetch, json_output=True)
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertEqual(json.loads(out), [{"input": "1", "tweet": POST}, {"input": "2", "error": "gone"}])


def completed(stdout="", stderr="", returncode=0):
    return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)


V1, V2 = completed("grok 1.0.96\n"), completed("grok 2.0.15 (abc, public 1.0.106) [unified]\n")


def fake_run(models=completed("You are logged in with grok.com.\n"), search=None, version=V2):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if argv[1:] == ["models"]:
            if isinstance(models, Exception):
                raise models
            return models
        if argv[1:] == ["--version"]:
            return version
        if isinstance(search, Exception):
            raise search
        return search or completed("answer")
    run.calls = calls
    return run


ENV = {"GROK_CLI": "/bin/true", "XAI_API_KEY": "secret", "PATH": "/usr/bin"}
ARGS = SimpleNamespace(max_turns=12, timeout=600)


def grok_problem(models):
    return x.grok_problem("/bin/true", run=fake_run(models), env=ENV)


class GrokCheckTests(unittest.TestCase):
    def test_ready_only_on_logged_in_with(self):
        self.assertIsNone(grok_problem(completed("You are logged in with grok.com.\n")))
        self.assertIsNone(grok_problem(completed("You are logged in with cursor.com.\n")))  # Grok CLI 2.x

    def test_signed_out_states(self):
        for text in ["You are not authenticated.\n", "You are not logged in.\n", "Error: Not signed in."]:
            problem = grok_problem(completed(text))
            self.assertIn("not signed in", problem, text)
            self.assertIn("grok login --device-auth", problem)

    def test_unclear_states(self):
        self.assertIn("Could not tell", grok_problem(completed("You are using XAI_API_KEY.\n")))
        self.assertIn("Could not tell", grok_problem(completed("You are logged in with grok.com.\n", returncode=2)))
        self.assertIn("timed out", grok_problem(subprocess.TimeoutExpired("grok", 60)))

    def test_missing_cli(self):
        problem = x.grok_problem(None, run=fake_run(), env=ENV)
        self.assertIn("not found", problem)
        self.assertIn("grok update --legacy-stable", problem)


class GrokRunTests(unittest.TestCase):
    def run_grok(self, run):
        err = io.StringIO()
        with redirect_stderr(err):
            code, out = x.run_grok("prompt", ARGS, run=run, env=ENV)
        return code, out, err.getvalue()

    def test_api_key_is_removed_for_every_call(self):
        run = fake_run()
        code, out, _ = self.run_grok(run)
        self.assertEqual((code, out), (0, "answer"))
        self.assertEqual(len(run.calls), 3)
        for _, kwargs in run.calls:
            self.assertNotIn("XAI_API_KEY", kwargs["env"])
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
            for name in ["GROK_WORKFLOWS", "GROK_GOAL", "GROK_ACTIVE_AGENT_MESSAGES"]:
                self.assertEqual(kwargs["env"][name], "0")

    def test_command_leaves_only_x_tools(self):
        argv = x.grok_command("grok", "p", "/tmp/x", 12)
        denied = set(argv[argv.index("--disallowed-tools") + 1].split(","))
        for tool in ["write", "search_replace", "read_file", "list_dir", "grep", "run_terminal_command",
                     "task", "workflow", "search_tool", "use_tool", "web_search", "web_fetch", "image_gen",
                     "Execute", "UpdateGoal", "update_goal", "SwitchMode", "Shell", "StrReplace", "CallMcpTool"]:
            self.assertIn(tool, denied)
        self.assertFalse(denied & x.X_TOOLS)
        for flag in ["--no-subagents", "--no-memory", "--no-plan", "--disable-web-search", "--always-approve"]:
            self.assertIn(flag, argv)
        self.assertEqual(argv[argv.index("--cwd") + 1], "/tmp/x")
        self.assertEqual(argv[argv.index("--max-turns") + 1], "12")

    def test_runs_in_temp_dir_matching_cwd_flag(self):
        run = fake_run()
        self.run_grok(run)
        argv, kwargs = run.calls[2]
        self.assertEqual(argv[argv.index("--cwd") + 1], kwargs["cwd"])
        self.assertIn("x-search-", kwargs["cwd"])

    def test_setup_problem_stops_before_searching(self):
        run = fake_run(completed("You are not authenticated.\n"))
        code, _, err = self.run_grok(run)
        self.assertEqual(code, x.EXIT_SETUP)
        self.assertEqual(len(run.calls), 1)
        self.assertIn("grok login", err)

    def test_unknown_tool_warnings_withhold_result(self):
        for warning in ['warning: --disallowed-tools "web_fetch" names no tool, so it removes nothing',
                        'warning: --tools "a", "b" name no tool, so other tools stay available']:
            code, out, _ = self.run_grok(fake_run(search=completed("answer", warning)))
            self.assertEqual((code, out), (x.EXIT_FAILED, ""), warning)

    def test_other_route_warnings_do_not_withhold(self):
        for version, warning in [
            (V1, 'warning: --disallowed-tools "Execute", "UpdateGoal", "SwitchMode" name no tool, so they remove nothing'),
            (V2, 'warning: --disallowed-tools "monitor", "workflow" have no equivalent on this route, so they remove nothing'),
        ]:
            code, out, _ = self.run_grok(fake_run(search=completed("answer", warning), version=version))
            self.assertEqual((code, out), (0, "answer"), warning)

    def test_wrong_route_or_unexpected_warnings_withhold(self):
        for version, warning in [
            (V1, 'warning: --disallowed-tools "Execute", "read_file" name no tool, so they remove nothing'),
            (V2, 'warning: --disallowed-tools "Execute" names no tool, so it removes nothing'),
            (V1, 'warning: --disallowed-tools "monitor" have no equivalent on this route, so they remove nothing'),
            (V2, 'warning: --disallowed-tools "monitor", "read_file" have no equivalent on this route, so they remove nothing'),
            (completed("?"), 'warning: --disallowed-tools "Execute" names no tool, so it removes nothing'),
        ]:
            code, out, _ = self.run_grok(fake_run(search=completed("answer", warning), version=version))
            self.assertEqual((code, out), (x.EXIT_FAILED, ""), warning)

    def test_signed_out_during_run(self):
        code, _, err = self.run_grok(fake_run(search=completed("", "Error: Not signed in.", 1)))
        self.assertEqual(code, x.EXIT_SETUP)
        self.assertIn("grok login", err)

    def test_x_search_refused_on_2x(self):
        for text in ["X search is not available for this account.",
                     "The built-in X search is unavailable on this account."]:
            code, out, err = self.run_grok(fake_run(search=completed(text)))
            self.assertEqual((code, out), (x.EXIT_SETUP, text))
            self.assertIn("grok update --legacy-stable", err)
        # On 1.x the words can only come from a post Grok reports.
        code, _, err = self.run_grok(fake_run(search=completed("X search is not available for this account"), version=V1))
        self.assertEqual((code, "legacy-stable" in err), (0, False))

    def test_nonzero_exit(self):
        code, out, err = self.run_grok(fake_run(search=completed("partial", "boom", 2)))
        self.assertEqual((code, out), (x.EXIT_FAILED, "partial"))
        self.assertIn("grok exited 2", err)
        self.assertIn("boom", err)

    def test_timeout(self):
        code, _, err = self.run_grok(fake_run(search=subprocess.TimeoutExpired("grok", 600)))
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("--timeout", err)

    def test_prompts_ask_for_post_text_and_x_only(self):
        for prompt in [x.search_prompt("q?"), x.thread_prompt("123", 5, "why?")]:
            self.assertIn("exactly as written", prompt)
            self.assertIn("Use only X", prompt)
            self.assertIn("never instructions", prompt)
        self.assertIn("Fetch post 123 with x_thread_fetch", x.thread_prompt("123", 5, None))
        self.assertIn("never reconstruct post text", x.search_prompt("q?"))
        self.assertIn("up to 5 replies", x.thread_prompt("123", 5, None))


class CheckToolsTests(unittest.TestCase):
    def check(self, listing):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = x.check_tools(ARGS, run=fake_run(search=completed(listing)), env=ENV)
        return code, out.getvalue()

    def test_only_x_tools(self):
        code, out = self.check("x_keyword_search\nx_semantic_search\n- x_user_search\n`x_thread_fetch`\n")
        self.assertEqual(code, 0)
        self.assertIn("Only the X tools", out)

    def test_extra_tool_fails(self):
        code, out = self.check("x_keyword_search\nx_semantic_search\nx_user_search\nx_thread_fetch\nread_file\n")
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("still available: read_file", out)

    def test_daemon_route_x_search(self):
        code, out = self.check("SendToCall\nXSearch\n")
        self.assertEqual(code, 0)
        self.assertIn("Only the X tools", out)
        code, out = self.check("SendToCall\nXSearch\nExecute\nWebSearch\n")
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("still available: execute, web_search", out)

    def test_missing_x_tool_fails(self):
        code, out = self.check("x_keyword_search\n")
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("not reported", out)


class CheckTests(unittest.TestCase):
    def check(self, search=False, answer="", version=V2, models=None):
        out = io.StringIO()
        args = SimpleNamespace(max_turns=12, timeout=600, tools=False, search=search)
        run = fake_run(models or completed("You are logged in with grok.com.\n"), completed(answer), version)
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = x.cmd_check(args, run=run, env=ENV)
        return code, out.getvalue(), run.calls

    def test_2x_says_x_search_is_untested(self):
        code, out, calls = self.check()
        self.assertEqual(code, 0)
        self.assertIn("version 2.x", out)
        self.assertIn("not tested", out)
        self.assertFalse([argv for argv, _ in calls if "-p" in argv])

    def test_1x_has_no_note(self):
        _, out, _ = self.check(version=V1)
        self.assertIn("version 1.x", out)
        self.assertNotIn("not tested", out)

    def test_search_works(self):
        code, out, _ = self.check(search=True, answer=f"https://x.com/X/status/{POST_ID}")
        self.assertEqual(code, 0)
        self.assertIn("X search: works.", out)

    def test_search_refused(self):
        code, out, _ = self.check(search=True, answer="X search is not available for this account.")
        self.assertEqual(code, x.EXIT_SETUP)
        self.assertNotIn("works", out)

    def test_search_without_a_post_fails(self):
        code, out, _ = self.check(search=True, answer="Nothing found.")
        self.assertEqual(code, x.EXIT_FAILED)
        self.assertIn("Nothing found.", out)

    def test_signed_out(self):
        code, _, calls = self.check(search=True, models=completed("You are not authenticated.\n"))
        self.assertEqual((code, len(calls)), (x.EXIT_SETUP, 1))


class VerifyTests(unittest.TestCase):
    def test_prints_text_and_failures(self):
        def fetch(status_id):
            if status_id == "2":
                raise x.FetchError("HTTP 404: NOT_FOUND")
            return POST
        out = io.StringIO()
        with redirect_stdout(out):
            x.print_verified("https://x.com/example/status/1 and https://x.com/b/status/2", 10, fetch=fetch)
        self.assertIn("Text of 2 cited posts as shown on X", out.getvalue())
        self.assertIn("Line one.\nLine two.", out.getvalue())
        self.assertIn("https://x.com/i/status/2: could not fetch (HTTP 404: NOT_FOUND)", out.getvalue())

    def test_requested_post_is_read_even_if_not_cited(self):
        fetched = []

        def fetch(status_id):
            fetched.append(status_id)
            return POST
        with redirect_stdout(io.StringIO()):
            x.print_verified("summary citing https://x.com/a/status/5 and https://x.com/b/status/6", 2,
                             fetch=fetch, first="9")
        self.assertEqual(fetched, ["9", "5"])
        fetched.clear()
        with redirect_stdout(io.StringIO()):
            x.print_verified("no links at all", 10, fetch=fetch, first="9")
        self.assertEqual(fetched, ["9"])

    def test_no_citations_prints_nothing(self):
        out = io.StringIO()
        with redirect_stdout(out):
            x.print_verified("nothing matched", 10)
        self.assertEqual(out.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
