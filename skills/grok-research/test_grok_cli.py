import json
import os
import subprocess
import tempfile
import unittest
from types import SimpleNamespace

import grok_cli


def completed(stdout="", stderr="", returncode=0):
    return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)


def events(*items):
    return "\n".join(json.dumps(item) for item in items) + "\n"


WEB_CALL = {"type": "tool_call", "toolCallId": "a", "title": "Web search:", "kind": "search", "status": "in_progress",
            "toolName": "Web search:", "rawInput": {"variant": "WebSearch", "backend": True}}
WEB_DONE = {"type": "tool_call_update", "toolCallId": "a", "status": "completed",
            "rawOutput": {"action": {"type": "search", "query": "sqlite latest release"}}}
X_CALL = {"type": "tool_call", "toolCallId": "b", "title": "X search:", "kind": "search", "status": "in_progress",
          "toolName": "X search:", "rawInput": {"variant": "XSearch", "backend": True}}
X_DONE = {"type": "tool_call_update", "toolCallId": "b", "status": "completed",
          "rawOutput": {"name": "x_keyword_search", "input": "{\"query\":\"from:NASA\",\"mode\":\"Latest\"}"}}
FETCH_CALL = {"type": "tool_call", "toolCallId": "c", "title": "web_fetch", "kind": "web_fetch", "status": "pending",
              "toolName": "web_fetch", "rawInput": {"url": "https://www.sqlite.org/download.html"}}
END = {"type": "end", "stopReason": "end_turn", "sessionId": "s1",
       "usage": {"input_tokens": 100, "cache_read_input_tokens": 50, "output_tokens": 20, "reasoning_tokens": 5,
                 "total_tokens": 175},
       "total_cost_usd": 0.42, "modelUsage": {"grok-4.7-build": {}}}

STREAM = events(
    {"type": "text", "data": "I'll check sqlite.org first."},
    WEB_CALL, WEB_DONE,
    {"type": "text", "data": "Now X."},
    X_CALL, X_DONE, FETCH_CALL,
    {"type": "thought", "data": "thinking"},
    {"type": "text", "data": "The answer is "},
    {"type": "text", "data": "[[1]](https://www.sqlite.org/download.html)."},
    END,
) + "not json\n"


class ParseTests(unittest.TestCase):
    def test_answer_is_text_after_last_tool_call(self):
        parsed = grok_cli.parse_events(STREAM)
        self.assertEqual(parsed["text"], "The answer is [[1]](https://www.sqlite.org/download.html).")
        self.assertEqual(parsed["narration"], ["I'll check sqlite.org first.", "Now X."])

    def test_tool_calls_get_specific_names_and_arguments(self):
        calls = grok_cli.parse_events(STREAM)["tool_calls"]
        self.assertEqual([c["name"] for c in calls], ["web_search", "x_keyword_search", "web_fetch"])
        self.assertEqual(calls[0]["arguments"], {"query": "sqlite latest release"})
        self.assertEqual(calls[1]["arguments"], {"query": "from:NASA", "mode": "Latest"})
        self.assertEqual(calls[2]["arguments"], {"url": "https://www.sqlite.org/download.html"})
        self.assertEqual(grok_cli.tool_usage(calls), {"web_search": 1, "x_keyword_search": 1, "web_fetch": 1})

    def test_no_tool_calls_keeps_all_text(self):
        parsed = grok_cli.parse_events(events({"type": "text", "data": "Just "}, {"type": "text", "data": "this."}, END))
        self.assertEqual((parsed["text"], parsed["narration"], parsed["tool_calls"]), ("Just this.", [], []))

    def test_stopping_after_a_tool_call_leaves_no_answer(self):
        parsed = grok_cli.parse_events(events({"type": "text", "data": "I'll check sqlite.org first."}, WEB_CALL,
                                              WEB_DONE, END))
        self.assertEqual(parsed["text"], "")
        self.assertEqual(parsed["narration"], ["I'll check sqlite.org first."])

    def test_text_before_a_final_tool_call_is_kept_as_narration(self):
        parsed = grok_cli.parse_events(events({"type": "text", "data": "The full answer."}, WEB_CALL,
                                              {"type": "text", "data": "Done."}, END))
        self.assertEqual(parsed["text"], "Done.")
        self.assertEqual(parsed["narration"], ["The full answer."])

    def test_x_search_refused(self):
        # As streamed by grok 2.0.15.
        call = {"type": "tool_call", "toolCallId": "x", "title": "x_search", "kind": "web_search", "status": "pending",
                "toolName": "x_search", "rawInput": {"query": "q"}}
        text = "X search is not available for this account."
        failed = {"type": "tool_call_update", "toolCallId": "x", "status": "failed", "rawOutput": None,
                  "content": [{"type": "content", "content": {"type": "text", "text": text}}]}
        self.assertTrue(grok_cli.parse_events(events(call, failed, END))["x_refused"])
        # The same words in a search result are not a refusal.
        self.assertFalse(grok_cli.parse_events(events(call, {**failed, "status": "completed"}, END))["x_refused"])
        self.assertFalse(grok_cli.parse_events(events({"type": "text", "data": text}, END))["x_refused"])

    def test_missing_end_event(self):
        self.assertIsNone(grok_cli.parse_events(events({"type": "text", "data": "x"}))["end"])
        self.assertIsNone(grok_cli.parse_events("")["end"])

    def test_research_calls_need_completion(self):
        failed_fetch = {"type": "tool_call_update", "toolCallId": "c", "status": "failed"}
        calls = grok_cli.parse_events(events(WEB_CALL, WEB_DONE, FETCH_CALL, failed_fetch, END))["tool_calls"]
        self.assertEqual([c["name"] for c in grok_cli.research_calls(calls)], ["web_search"])
        other = [{"name": "read_file", "status": "completed", "arguments": {}}]
        self.assertEqual(grok_cli.research_calls(other), [])

    def test_usage_model_and_links(self):
        self.assertEqual(grok_cli.usage(END), {"prompt_tokens": 150, "completion_tokens": 20, "reasoning_tokens": 5,
                                               "total_tokens": 175, "cached_prompt_text_tokens": 50})
        self.assertEqual(grok_cli.model_used(END, None), "grok-4.7-build")
        self.assertEqual(grok_cli.model_used({}, None), "CLI default")
        self.assertEqual(grok_cli.markdown_links("[[1]](https://a.example/x) and [b](https://a.example/x) [c](ftp://no)"),
                         ["https://a.example/x"])
        self.assertEqual(grok_cli.markdown_links("[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)), more"),
                         ["https://en.wikipedia.org/wiki/Rust_(programming_language)"])

    def test_reported_tools(self):
        self.assertEqual(grok_cli.reported_tools("web_search\n- x_user_search\n`open_page`\nSome sentence here."),
                         {"web_search", "x_user_search", "open_page"})
        # Grok CLI 2.x (daemon route) names its tools in PascalCase.
        self.assertEqual(grok_cli.reported_tools("SendToCall\nWebSearch\nWebFetch\nXSearch"),
                         {"send_to_call", "web_search", "web_fetch", "x_search"})

    def test_tool_check(self):
        legacy = grok_cli.WEB_TOOLS | grok_cli.X_TOOLS
        self.assertEqual(grok_cli.tool_check(legacy, "both"), ([], []))
        self.assertEqual(grok_cli.tool_check(set(grok_cli.X_TOOLS), "x"), ([], []))
        self.assertEqual(grok_cli.tool_check(legacy | {"read_file"}, "both"), (["read_file"], []))
        self.assertEqual(grok_cli.tool_check({"web_search"}, "both")[1],
                         sorted((legacy) - {"web_search"}))
        daemon = {"send_to_call", "web_search", "web_fetch", "x_search"}
        self.assertEqual(grok_cli.tool_check(daemon, "both"), ([], []))
        self.assertEqual(grok_cli.tool_check({"send_to_call", "x_search"}, "x"), ([], []))
        self.assertEqual(grok_cli.tool_check(daemon, "x"), (["web_fetch", "web_search"], []))
        self.assertEqual(grok_cli.tool_check(daemon | {"execute", "send_to_agent"}, "both"),
                         (["execute", "send_to_agent"], []))
        self.assertEqual(grok_cli.tool_check({"x_search"}, "both"), ([], ["web_fetch", "web_search"]))

    def test_unexpected_unknown_tools(self):
        check = grok_cli.unexpected_unknown_tools
        legacy_warning = 'warning: --disallowed-tools "Execute", "UpdateGoal", "SwitchMode" name no tool, so they remove nothing'
        daemon_warning = ('warning: --disallowed-tools "get_command_or_subagent_output", "monitor" have no equivalent '
                          'on this route, so they remove nothing')
        # Each route's expected warning is tolerated on that route only.
        self.assertEqual(check(legacy_warning, 1), [])
        self.assertEqual(check(legacy_warning, 2), ["Execute", "UpdateGoal", "SwitchMode"])
        self.assertEqual(check(daemon_warning, 2), [])
        self.assertEqual(check(daemon_warning, 1), ["get_command_or_subagent_output", "monitor"])
        # An unknown version tolerates neither.
        self.assertEqual(check(legacy_warning, None), ["Execute", "UpdateGoal", "SwitchMode"])
        self.assertEqual(check(daemon_warning, None), ["get_command_or_subagent_output", "monitor"])
        # A 1.x name 2.x newly cannot map is not tolerated.
        self.assertEqual(check('warning: --disallowed-tools "monitor", "read_file" have no equivalent on this route, '
                               'so they remove nothing', 2), ["read_file"])
        self.assertEqual(check("", 2), [])
        self.assertEqual(check('warning: --disallowed-tools "Execute", "read_file" name no tool, so they remove nothing',
                               1), ["read_file"])
        self.assertEqual(check("warning: an entry names no tool", 1), ["warning: an entry names no tool"])

    def test_major_version(self):
        for stdout, code, expected in [
            ("grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]\n", 0, 2),
            ("grok 1.0.96\n", 0, 1),
            ("something else\n", 0, None),
            ("grok 2.0.15\n", 1, None),
        ]:
            self.assertEqual(grok_cli.major_version("/bin/true", run=runner(completed(stdout, returncode=code))),
                             expected, stdout)
        self.assertIsNone(grok_cli.major_version("/bin/true", run=runner(subprocess.TimeoutExpired("grok", 60))))


class CommandTests(unittest.TestCase):
    def test_research_flags(self):
        argv = grok_cli.command("grok", "q", "/tmp/w", rules="R", model="grok-4.6", effort="xhigh", max_turns=8,
                                json_schema={"type": "object"})
        denied = set(argv[argv.index("--disallowed-tools") + 1].split(","))
        for tool in ["read_file", "list_dir", "grep", "write", "run_terminal_command", "search_tool", "use_tool",
                     "workflow", "task", "image_gen", "Execute", "UpdateGoal", "SwitchMode", "Shell", "StrReplace",
                     "CallMcpTool"]:
            self.assertIn(tool, denied)
        self.assertFalse(denied & (grok_cli.WEB_TOOLS | grok_cli.X_TOOLS))
        for flag in ["--no-subagents", "--no-memory", "--no-plan", "--always-approve"]:
            self.assertIn(flag, argv)
        self.assertNotIn("--disable-web-search", argv)
        pairs = {argv[i]: argv[i + 1] for i in range(1, len(argv) - 1)}
        self.assertEqual(pairs["--cwd"], "/tmp/w")
        self.assertEqual(pairs["--output-format"], "streaming-json")
        self.assertEqual(pairs["--rules"], "R")
        self.assertEqual(pairs["--model"], "grok-4.6")
        self.assertEqual(pairs["--reasoning-effort"], "xhigh")
        self.assertEqual(pairs["--max-turns"], "8")
        self.assertEqual(json.loads(pairs["--json-schema"]), {"type": "object"})

    def test_x_only_removes_web(self):
        argv = grok_cli.command("grok", "q", "/tmp/w", rules="", tools="x")
        denied = set(argv[argv.index("--disallowed-tools") + 1].split(","))
        self.assertTrue({"web_search", "web_fetch"} <= denied)
        self.assertIn("--disable-web-search", argv)
        self.assertEqual(grok_cli.expected_tools("x"), grok_cli.X_TOOLS)

    def test_web_only_is_not_possible(self):
        with self.assertRaisesRegex(ValueError, "cannot turn off X search"):
            grok_cli.command("grok", "q", "/tmp/w", rules="", tools="web")

    def test_optional_flags_are_omitted(self):
        argv = grok_cli.command("grok", "q", "/tmp/w", rules="")
        for flag in ["--rules", "--model", "--reasoning-effort", "--max-turns", "--json-schema"]:
            self.assertNotIn(flag, argv)

    def test_env_drops_api_key_and_turns_off_compat_scanners(self):
        env = grok_cli.cli_env({"XAI_API_KEY": "secret", "PATH": "/usr/bin"})
        self.assertNotIn("XAI_API_KEY", env)
        self.assertEqual(env["GROK_CLAUDE_AGENTS_ENABLED"], "0")
        self.assertEqual(env["GROK_CURSOR_RULES_ENABLED"], "0")
        self.assertEqual(len(grok_cli.COMPAT_ENV), 10)
        for name in ["GROK_WORKFLOWS", "GROK_GOAL", "GROK_ACTIVE_AGENT_MESSAGES"]:
            self.assertEqual(env[name], "0")


MODELS_OUT = "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n"


def runner(*results):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        result = results[min(len(calls), len(results)) - 1]
        if isinstance(result, Exception):
            raise result
        return result
    run.calls = calls
    return run


class StatusTests(unittest.TestCase):
    def status(self, result):
        return grok_cli.status("/bin/true", run=runner(result), env={"XAI_API_KEY": "k"})

    def test_ready_with_models(self):
        self.assertEqual(self.status(completed(MODELS_OUT)), (None, ["grok-4.7", "grok-4.6"], None))
        # Grok CLI 2.x signs in through a unified account.
        unified = MODELS_OUT.replace("grok.com", "cursor.com")
        self.assertEqual(self.status(completed(unified)), (None, ["grok-4.7", "grok-4.6"], None))

    def test_not_ready_states(self):
        for result, message, kind in [
            (completed("You are not authenticated.\n"), "not signed in", grok_cli.SIGNED_OUT),
            (completed("You are not logged in.\n"), "not signed in", grok_cli.SIGNED_OUT),
            (completed("You are using XAI_API_KEY.\n"), "could not tell", grok_cli.UNKNOWN),
            (completed(MODELS_OUT, returncode=1), "could not tell", grok_cli.UNKNOWN),
            (subprocess.TimeoutExpired("grok", 60), "timed out", grok_cli.UNKNOWN),
        ]:
            problem, _, got_kind = self.status(result)
            self.assertIn(message, problem)
            self.assertEqual(got_kind, kind, message)
        problem, _, kind = grok_cli.status(None, run=runner(completed(MODELS_OUT)))
        self.assertIn("grok update --legacy-stable", problem)
        self.assertEqual(kind, grok_cli.MISSING)

    def test_custom_credentials_in_config(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(grok_cli.custom_credential_lines({"GROK_HOME": home}), [])
            with open(os.path.join(home, "config.toml"), "w") as config:
                config.write('[cli]\nx = 1\n[models.custom]\nenv_key = "MY_KEY"\n  api_key = "k"\n')
            lines = grok_cli.custom_credential_lines({"GROK_HOME": home})
            self.assertEqual([line.rsplit(":", 1)[1] for line in lines], ["4", "5"])

    def test_check_runs_without_api_key(self):
        run = runner(completed(MODELS_OUT))
        grok_cli.status("/bin/true", run=run, env={"XAI_API_KEY": "k"})
        self.assertNotIn("XAI_API_KEY", run.calls[0][1]["env"])


V1, V2 = completed("grok 1.0.96\n"), completed("grok 2.0.15 (abc, public 1.0.106) [unified]\n")


class RunTests(unittest.TestCase):
    def run_cli(self, result, version=V2):
        return grok_cli.run("/bin/true", "q", rules="R", runner=runner(version, result), env={"XAI_API_KEY": "k"})

    def test_success(self):
        run = runner(V2, completed(STREAM))
        parsed = grok_cli.run("/bin/true", "q", rules="R", runner=run, env={"XAI_API_KEY": "k"})
        self.assertIn("The answer is", parsed["text"])
        self.assertEqual(run.calls[0][0][1:], ["--version"])
        argv, kwargs = run.calls[1]
        self.assertEqual(argv[argv.index("--cwd") + 1], kwargs["cwd"])
        self.assertIn("grok-research-", kwargs["cwd"])
        self.assertNotIn("XAI_API_KEY", kwargs["env"])

    def test_other_route_warnings_do_not_withhold(self):
        for version, warning in [
            (V1, 'warning: --disallowed-tools "Execute", "UpdateGoal", "SwitchMode" name no tool, so they remove nothing'),
            (V2, 'warning: --disallowed-tools "monitor", "workflow" have no equivalent on this route, so they remove nothing'),
        ]:
            self.assertIn("The answer is", self.run_cli(completed(STREAM, warning), version)["text"])

    def test_wrong_route_warnings_withhold(self):
        for version, warning in [
            (V2, 'warning: --disallowed-tools "Execute" names no tool, so it removes nothing'),
            (V1, 'warning: --disallowed-tools "monitor" have no equivalent on this route, so they remove nothing'),
            (completed("?"), 'warning: --disallowed-tools "Execute" names no tool, so it removes nothing'),
        ]:
            with self.assertRaisesRegex(grok_cli.CliError, "withheld"):
                self.run_cli(completed(STREAM, warning), version)

    def test_failures(self):
        for result, message, setup in [
            (completed(STREAM, 'warning: --disallowed-tools "x" names no tool, so it removes nothing'), "withheld", False),
            (completed(STREAM, 'warning: --tools "a", "b" name no tool, so other tools stay available'), "withheld", False),
            (completed(STREAM, 'warning: --disallowed-tools "Execute", "x" name no tool, so they remove nothing'),
             "withheld", False),
            (completed("", "Error: Not signed in.", 1), "not signed in", True),
            (completed("", "boom", 2), "grok exited 2: boom", False),
            (subprocess.TimeoutExpired("grok", 10), "did not finish", False),
        ]:
            with self.assertRaisesRegex(grok_cli.CliError, message) as caught:
                self.run_cli(result)
            self.assertEqual(caught.exception.setup, setup, message)


if __name__ == "__main__":
    unittest.main()
