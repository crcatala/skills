import contextlib
import io
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))

import cloud  # noqa: E402

ENVIRONMENTS = [
    {"name": "locked", "network": {"inbound": "boat-only", "mode": "open"}},
    {"name": "open-env", "network": {"inbound": "open", "mode": "open"}},
]
SNAPSHOTS = [{"name": "dev-base", "status": "ready"}, {"name": "half-done", "status": "saving"}]
LIMITS = {
    "canStart": True, "sandboxPlanDollars": 20,
    "planIncluded": {"vmHours": 555.56, "vmHoursRemaining": 549.92, "periodEnd": "2030-01-05T00:00:00Z"},
    "wallet": {"balanceDollars": 0}, "overagePrices": {"vmHourDollars": 0.036},
    "machineTypes": [{"type": "small", "available": True}, {"type": "default", "available": True},
                     {"type": "large", "available": True},
                     {"type": "xlarge", "available": False, "reason": "needs a bigger plan"}],
    "starts": {"hour": {"remaining": 60}, "day": {"remaining": 200}, "minute": {"remaining": 12}, "unlimited": False},
}


class FakeBoat:
    """Stands in for cloud.Boat; `answers` overrides a command's reply (an exception is raised)."""
    binary = "/opt/bin/boat"

    def __init__(self, running=0, **answers):
        self.calls = []
        self.answers = {
            "status": {"account": {"signedIn": True, "plan": "Standard", "identifier": "person@example.com"},
                       "api": {"healthy": True}},
            "env": {"environments": ENVIRONMENTS}, "snapshots": {"named": SNAPSHOTS}, "limits": LIMITS,
            "list": {"sandboxes": [{"state": "idle"}] * running + [{"state": "stopped"}]},
            "self-update": {"event": "up_to_date"}, **answers,
        }

    def text(self, *args, timeout=60):
        self.calls.append(args)
        return 0, "boat 1.2.3\n", ""

    def json(self, *args, timeout=60):
        self.calls.append(args)
        answer = self.answers[args[0]]
        if isinstance(answer, Exception):
            raise answer
        return answer


SAVED = {"provider": "boat", "boat": {"environment": "locked", "snapshot": "dev-base"}}


def preflight(*argv, config=SAVED, boat=None, **kwargs):
    boat = boat or FakeBoat(**kwargs)
    with mock.patch.dict(os.environ), mock.patch.object(cloud.shutil, "which", return_value="/usr/bin/boat"):
        os.environ.pop("BOAT_NO_UPDATE", None)
        return cloud.Preflight(cloud.parse_args(["preflight", *argv]), config, boat).run()


class ReadyTests(unittest.TestCase):
    def test_commands_use_saved_defaults(self):
        out = preflight("--hours", "1.5")
        self.assertEqual(out["status"], "ready")
        self.assertEqual(out["commands"]["run"],
                         "boat run --from dev-base --environment locked --no-env --type default --timeout 5400"
                         " --push <dir> -- '<command>'")
        self.assertIn("--no-env --type default --no-snapshots --allow-from me --ttl 5400", out["commands"]["new"])

    def test_request_overrides_saved_defaults(self):
        out = preflight("--environment", "open-env", "--snapshot", "none", "--type", "large")
        for command in out["commands"].values():
            self.assertIn("--environment open-env", command)
            self.assertIn("--type large", command)
            self.assertNotIn("--from", command)
            self.assertNotIn("--allow-from", command)

    def test_account_default_environment(self):
        out = preflight("--environment", "none")
        self.assertNotIn("--environment", out["commands"]["run"])

    def test_default_time_is_the_hour_limit(self):
        self.assertIn("--timeout 7200", preflight()["commands"]["run"])

    def test_full_path_when_boat_is_not_on_path(self):
        with mock.patch.object(cloud.shutil, "which", return_value=None):
            out = cloud.Preflight(cloud.parse_args(["preflight"]), SAVED, FakeBoat()).run()
        self.assertTrue(out["commands"]["run"].startswith("/opt/bin/boat run"))

    def test_never_starts_anything_or_prints_the_account(self):
        boat = FakeBoat()
        out = preflight(boat=boat)
        self.assertLessEqual({c[0] for c in boat.calls},
                             {"--version", "self-update", "status", "env", "snapshots", "limits", "list"})
        self.assertNotIn("person@example.com", json.dumps(out))


class SetupTests(unittest.TestCase):
    def test_cli_missing(self):
        out = cloud.Preflight(cloud.parse_args(["preflight"]), {}, None).run()
        self.assertEqual(out["status"], "setup")
        self.assertIn("not installed", out["next"])

    def test_signed_out(self):
        out = preflight(status={"account": {"signedIn": False}, "api": {"healthy": True}})
        self.assertEqual(out["status"], "setup")
        self.assertIn("not signed in", out["next"])

    def test_first_use_lists_choices(self):
        out = preflight(config={})
        self.assertEqual(out["status"], "setup")
        self.assertEqual(out["choices"], {"environments": ["locked", "open-env", "none"], "snapshots": ["dev-base", "none"]})
        self.assertNotIn("commands", out)

    def test_first_use_works_when_both_are_named(self):
        self.assertEqual(preflight("--environment", "locked", "--snapshot", "dev-base", config={})["status"], "ready")

    def test_unusable_choices(self):
        self.assertEqual(preflight("--environment", "gone")["status"], "setup")
        self.assertEqual(preflight("--snapshot", "half-done")["status"], "setup")
        out = preflight(config={"boat": {"environment": "gone", "snapshot": "dev-base"}})
        self.assertEqual(out["status"], "setup")
        self.assertIn("saved default environment \"gone\"", json.dumps(out["checks"]).replace("\\", ""))


class LimitTests(unittest.TestCase):
    def test_at_the_limit(self):
        self.assertEqual(preflight("--machines", "10", "--hours", "2")["status"], "ready")

    def test_too_many_machines(self):
        out = preflight("--machines", "11", "--hours", "1")
        self.assertEqual(out["status"], "confirm")
        self.assertNotIn("commands", out)
        self.assertEqual(out["usage"]["remaining_hours"], 549.92)
        self.assertEqual(out["usage"]["used_hours"], 5.64)
        self.assertEqual(out["estimate"]["list_price_dollars"], 0.4)

    def test_running_machines_count(self):
        out = preflight("--machines", "5", running=6)
        self.assertEqual(out["status"], "confirm")
        self.assertIn("6 already running", out["reasons"][0])

    def test_too_long(self):
        self.assertEqual(preflight("--hours", "2.5")["status"], "confirm")

    def test_confirmed(self):
        out = preflight("--machines", "12", "--hours", "3", "--confirmed")
        self.assertEqual(out["status"], "ready")
        self.assertIn("--timeout 10800", out["commands"]["run"])

    def test_config_limits(self):
        config = {**SAVED, "limits": {"max_machines": 2, "max_hours": 4}}
        self.assertEqual(preflight("--machines", "3", config=config)["status"], "confirm")
        self.assertEqual(preflight("--hours", "4", config=config)["status"], "ready")

    def test_extra_cost_needs_confirmation(self):
        low = {**LIMITS, "planIncluded": {"vmHours": 10, "vmHoursRemaining": 1}}
        self.assertEqual(preflight(limits=low)["status"], "confirm")
        few = {**LIMITS, "starts": {"hour": {"remaining": 1}, "unlimited": False}}
        self.assertEqual(preflight("--machines", "2", limits=few)["status"], "confirm")


class BlockedTests(unittest.TestCase):
    def test_blocked(self):
        for kwargs in [
            {"status": cloud.BoatError("no network")},
            {"status": {"account": {"signedIn": True}, "api": {"healthy": False, "status": "down"}}},
            {"status": {"account": {"signedIn": True, "suspension": {"reason": "x"}}, "api": {}}},
            {"env": cloud.BoatError("forbidden", "api_key_action_forbidden")},
            {"limits": {**LIMITS, "canStart": False, "blockedReason": "unpaid"}},
        ]:
            self.assertEqual(preflight(**kwargs)["status"], "blocked", kwargs)

    def test_size_not_on_plan(self):
        out = preflight("--type", "xlarge")
        self.assertEqual(out["status"], "blocked")
        self.assertIn("needs a bigger plan", out["next"])

    def test_confirmed_does_not_unblock(self):
        out = preflight("--confirmed", limits={**LIMITS, "canStart": False})
        self.assertEqual(out["status"], "blocked")


class VersionTests(unittest.TestCase):
    def test_failed_update_check_does_not_block(self):
        out = preflight(**{"self-update": cloud.BoatError("offline")})
        self.assertEqual(out["status"], "ready")
        self.assertIn("could not check", json.dumps(out["checks"]))

    def test_pinned_version_is_left_alone(self):
        boat = FakeBoat()
        preflight("--no-update", boat=boat)
        self.assertNotIn(("self-update",), boat.calls)


class BoatClientTests(unittest.TestCase):
    def client(self, script):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "boat"
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)
        return cloud.Boat(str(path))

    def test_error_event(self):
        for redirect in ("", " >&2"):
            with self.assertRaises(cloud.BoatError) as caught:
                self.client(f"""echo '{{"event":"error","code":"nope","error":"refused"}}'{redirect}""").json("env", "list")
            self.assertEqual(caught.exception.code, "nope")

    def test_failure_without_json(self):
        with self.assertRaisesRegex(cloud.BoatError, "broken"):
            self.client("echo broken >&2; exit 3").json("status")

    def test_updates_itself_only_when_asked(self):
        client = self.client("""echo "{\\"pinned\\":\\"$BOAT_NO_UPDATE\\"}" """)
        with mock.patch.dict(os.environ):
            os.environ.pop("BOAT_NO_UPDATE", None)
            self.assertEqual(client.json("status"), {"pinned": "1"})
            self.assertEqual(client.json("self-update"), {"pinned": ""})


class ConfigTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "nested" / "config.json"
        patcher = mock.patch.dict(os.environ, {"CLOUD_MACHINES_CONFIG": str(self.path)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cloud.main(argv)
        return code, json.loads(out.getvalue())

    def test_set_merges(self):
        self.main("config", "set", "--environment", "locked", "--snapshot", "none")
        self.main("config", "set", "--max-machines", "4")
        self.assertEqual(json.loads(self.path.read_text()), {
            "provider": "boat", "boat": {"environment": "locked", "snapshot": "none"}, "limits": {"max_machines": 4}})

    def test_show_without_a_file(self):
        code, out = self.main("config", "show")
        self.assertEqual((code, out["config"]), (0, {}))
        self.assertFalse(self.path.exists())

    def test_bad_files_are_reported_and_kept(self):
        self.path.parent.mkdir()
        for text in ["{oops", "[]", '{"provider":"other"}', '{"boat":"x"}', '{"limits":{"max_hours":"lots"}}']:
            self.path.write_text(text)
            for argv in (["preflight"], ["config", "set", "--environment", "x"]):
                code, out = self.main(*argv)
                self.assertEqual((code, out["status"]), (1, "blocked"), text)
            self.assertEqual(self.path.read_text(), text)

    def test_default_location(self):
        with mock.patch.dict(os.environ, {"CLOUD_MACHINES_CONFIG": "", "XDG_CONFIG_HOME": "/xdg"}):
            self.assertEqual(cloud.config_path(), Path("/xdg/cloud-machines/config.json"))

    def test_bad_arguments(self):
        for argv in (["preflight", "--machines", "0"], ["preflight", "--hours", "nan"], ["preflight", "--type", "huge"]):
            with self.assertRaises(SystemExit) as caught, contextlib.redirect_stderr(io.StringIO()):
                cloud.main(argv)
            self.assertEqual(caught.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
