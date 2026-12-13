import contextlib
import io
import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))

import cloud  # noqa: E402

SCRIPT = os.path.abspath(cloud.__file__)

ENVIRONMENTS = [
    {"name": "locked", "network": {"inbound": "boat-only", "mode": "open"}},
    {"name": "open-env", "isDefault": True, "network": {"inbound": "open", "mode": "open"}},
]
SNAPSHOTS = [{"name": "dev-base", "status": "ready"}, {"name": "half-done", "status": "saving"}]
LIMITS = {
    "canStart": True, "sandboxPlanDollars": 20,
    "planIncluded": {"vmHours": 555.56, "vmHoursRemaining": 549.92, "periodEnd": "2030-01-05T00:00:00Z"},
    "wallet": {"balanceDollars": 0}, "overagePrices": {"vmHourDollars": 0.036},
    "machineTypes": [{"type": "small", "available": True}, {"type": "default", "available": True},
                     {"type": "large", "available": True},
                     {"type": "xlarge", "available": False, "reason": "needs a bigger plan"}],
    "maxActiveSandboxes": 100, "activeSandboxes": 0,
    "starts": {"hour": {"remaining": 60}, "day": {"remaining": 200}, "minute": {"limit": 12, "remaining": 12},
               "unlimited": False},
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
                         f"python3 {SCRIPT} run <task> --from dev-base --environment locked --no-env --type default --timeout 5400"
                         " --push <dir> -- '<command>'")
        self.assertIn("--no-env --type default --no-snapshots --allow-from me --ttl 5400", out["commands"]["new"])

    def test_request_overrides_saved_defaults(self):
        out = preflight("--environment", "open-env", "--snapshot", "none", "--type", "large")
        for command in (out["commands"]["run"], out["commands"]["new"]):
            self.assertIn("--environment open-env", command)
            self.assertIn("--type large", command)
            self.assertNotIn("--from", command)
            self.assertNotIn("--allow-from", command)

    def test_account_default_environment(self):
        out = preflight("--environment", "none")
        self.assertIn("--environment open-env", out["commands"]["run"])
        out = preflight("--environment", "none", env={"environments": []})
        self.assertEqual(out["status"], "ready")
        self.assertNotIn("--environment", out["commands"]["run"])

    def test_locked_default_environment(self):
        out = preflight("--environment", "none", env={"environments": [{**ENVIRONMENTS[0], "isDefault": True}]})
        self.assertIn("--environment locked", out["commands"]["new"])
        self.assertIn("--allow-from me", out["commands"]["new"])

    def test_default_time_is_the_hour_limit(self):
        self.assertIn("--timeout 7200", preflight()["commands"]["run"])

    def test_full_path_when_boat_is_not_on_path(self):
        with mock.patch.object(cloud.shutil, "which", return_value=None):
            out = cloud.Preflight(cloud.parse_args(["preflight"]), SAVED, FakeBoat()).run()
        self.assertTrue(out["commands"]["new"].startswith("/opt/bin/boat new"))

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

    def test_default_environment_out_of_reach(self):
        only_locked = {"environments": ENVIRONMENTS[:1]}
        out = preflight("--environment", "none", env=only_locked)
        self.assertEqual(out["status"], "setup")
        self.assertEqual(out["choices"]["environments"], ["locked"])
        self.assertNotIn("commands", out)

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
        out = preflight("--machines", "2", limits=few)
        self.assertEqual(out["status"], "confirm")
        self.assertEqual(out["estimate"]["extra_starts"], 1)
        self.assertIn("extra per start", out["estimate"]["extra_starts_note"])


    def test_plan_caps(self):
        trial = {**LIMITS, "maxActiveSandboxes": 2}
        self.assertEqual(preflight("--machines", "2", limits=trial)["status"], "ready")
        for argv in (["--machines", "3"], ["--machines", "3", "--confirmed"]):
            self.assertEqual(preflight(*argv, limits=trial)["status"], "blocked")
        unseen = {**trial, "activeSandboxes": 1}
        self.assertEqual(preflight("--machines", "2", limits=unseen)["status"], "blocked")

    def test_starts_per_minute(self):
        def limits(remaining, limit):
            return {**LIMITS, "starts": {"minute": {"limit": limit, "remaining": remaining}, "unlimited": False}}
        out = preflight("--machines", "3", limits=limits(1, 12))
        self.assertEqual(out["status"], "blocked")
        self.assertIn("Wait a minute", out["next"])
        self.assertEqual(preflight("--machines", "3", limits=limits(2, 2))["status"], "confirm")
        self.assertEqual(preflight("--machines", "3", limits=limits(3, 12))["status"], "ready")


    def test_malformed_api_entries_are_ignored(self):
        out = preflight(
            env={"environments": [ENVIRONMENTS[0], {"network": {}}, "bad"]},
            snapshots={"named": [SNAPSHOTS[0], {"status": "ready"}, "bad"]},
        )
        self.assertEqual(out["status"], "ready")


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


class StatusTests(unittest.TestCase):
    NOW = datetime(2030, 1, 1, 12, 0, tzinfo=timezone.utc)
    MACHINES = [
        {"id": "bx_new", "name": "cm-tests-2", "type": "large", "state": "idle", "billingMultiplier": 2,
         "createdAt": "2030-01-01T11:55:00.000Z", "archiveAfter": "2030-01-01T12:10:30.000Z"},
        {"id": "bx_old", "name": "other\x1b[2J", "type": "default", "state": "running",
         "createdAt": "2030-01-01T10:00:00.000Z", "archiveAfter": "2030-01-01T11:59:00.000Z"},
        {"id": "bx_gone", "name": "cm-x", "type": "default", "state": "stopped"},
        {"id": "bx_fork_stopped", "name": "fork-1", "type": "default", "state": "archived",
         "labels": {"cloud-machines": "fork-task"}},
        {"id": "bx_other_stopped", "name": "other-box", "type": "default", "state": "stopped"},
        {"id": "bx_odd", "name": None, "state": "starting", "createdAt": None, "archiveAfter": None},
    ]

    def status(self, machines=MACHINES, limits=LIMITS, snapshots=SNAPSHOTS, config=SAVED):
        boat = FakeBoat(list={"sandboxes": machines}, snapshots={"named": snapshots})
        return cloud.collect_status(boat, config, limits, self.NOW)

    def test_machines(self):
        old, new, odd = self.status()["machines"]
        self.assertEqual([old["id"], new["id"], odd["id"]], ["bx_old", "bx_new", "bx_odd"])
        self.assertEqual(new["task"], "tests-2")
        self.assertEqual(new["cost_dollars"], 0.006)  # 5 minutes at twice the rate
        self.assertEqual(old["cost_dollars"], 0.072)
        self.assertIsNone(odd["cost_dollars"])

    def test_render(self):
        snaps = [
            {"name": "cm-app", "createdAt": "2029-12-27T12:00:00Z"},
            {"name": "cm-fresh", "createdAt": "2030-01-01T00:00:00Z"},
            {"name": "dev-base", "createdAt": "2029-01-01T00:00:00Z"},
        ]
        status = self.status(snapshots=snaps)
        self.assertEqual(status["stale_snapshots"], ["cm-app"])
        self.assertEqual([m["id"] for m in status["stopped_machines"]], ["bx_gone", "bx_fork_stopped"])
        text = cloud.render_status(status)
        self.assertIn("3 machines running (limit 10), cost so far: $0.08", text)
        self.assertRegex(text, r"tests-2 +bx_new +large +running +5m +10m +<\$0\.01")
        self.assertRegex(text, r"bx_old +default +running +2h00m +now +\$0\.07")
        self.assertIn("Stopped cloud-machines (disk kept 14d): x (bx_gone), fork-task (bx_fork_stopped)\n", text)
        self.assertIn("Temporary snapshots still saved: cm-app (5d old, stale), cm-fresh (12h00m old)\n", text)
        self.assertIn("Plan: 5.6 of 555.6 included hours used, until 2030-01-05", text)
        self.assertNotIn("\x1b", text)

    def test_render_snapshot_without_timestamp(self):
        text = cloud.render_status(self.status(machines=[], snapshots=[{"name": "cm-app"}, {"name": "dev-base"}]))
        self.assertIn("Temporary snapshots still saved: cm-app\n", text)

    def test_render_nothing_running_or_known(self):
        text = cloud.render_status(self.status(machines=[], limits={}, config={"limits": {"max_machines": 3}}))
        self.assertEqual(text, f"0 machines running (limit 3)\nDashboard: {cloud.DASHBOARD}")

    def test_watch_is_for_people(self):
        # redirect_stdout: the tests themselves may run in a terminal.
        with self.assertRaises(SystemExit), contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()) as err:
            cloud.parse_args(["status", "--watch"])
        self.assertIn("needs a terminal", err.getvalue())


class RunTests(unittest.TestCase):
    def run_job(self, script, *argv):
        with tempfile.TemporaryDirectory() as folder:
            path, log = Path(folder) / "boat", Path(folder) / "calls"
            path.write_text(f'#!/bin/sh\necho "$@" >> {log}\n[ "$1" = run ] || exit 0\n' + script)
            path.chmod(0o755)
            env = {**os.environ, "PATH": f"{folder}:{os.environ['PATH']}"}
            proc = subprocess.run([sys.executable, SCRIPT, "run", *argv], capture_output=True, text=True, env=env, timeout=30)
            return proc, log.read_text().splitlines() if log.exists() else []

    def test_names_the_machine_and_passes_everything_through(self):
        proc, calls = self.run_job(
            "echo 'bx_abc1 ready in 5s' >&2; echo \"no_update=$BOAT_NO_UPDATE\"; sleep 1; echo out; echo 'exit 7' >&2; exit 7",
            "my-task", "--from", "x", "--no-env", "--push", ".", "--", "npm test", "-e", "--keep")
        self.assertEqual((proc.returncode, proc.stdout), (7, "no_update=1\nout\n"))
        self.assertEqual(proc.stderr, "bx_abc1 ready in 5s\nexit 7\n")
        self.assertEqual(calls, ["run --from x --no-env --push . -- npm test -e --keep", "rename bx_abc1 cm-my-task"])

    def test_machine_that_never_starts(self):
        proc, calls = self.run_job("echo 'no bx_abc1 ready here' >&2; exit 1", "t", "--no-env", "--", "true")
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(len(calls), 1)

    def test_refuses_unsafe_run_flags(self):
        for argv in (
            ["t", "--", "true"],
            ["t", "--no-env", "-e", "SECRET=1", "--", "true"],
            ["t", "--no-env", "--env=SECRET=1", "--", "true"],
            ["t", "--no-env", "--keep", "--", "true"],
        ):
            proc, calls = self.run_job("exit 0", *argv)
            self.assertEqual((proc.returncode, calls), (2, []), argv)

    def test_errors_stay_out_of_the_output(self):
        for argv in (["run", "t", "--no-env", "--", "x"], ["status"], ["cleanup"]):
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(cloud, "find_boat", return_value=None), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                self.assertEqual(cloud.main(argv), 1)
            self.assertEqual(out.getvalue(), "")
            self.assertIn("not installed", err.getvalue())

    def test_bad_task_names(self):
        for task in ("<task>", "a b", "-x", ""):
            proc, calls = self.run_job("exit 0", task, "--no-env", "--", "true")
            self.assertEqual((proc.returncode, calls), (2, []), task)

    def test_termination_lets_boat_delete_the_machine(self):
        for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            with self.subTest(signum):
                self.check_termination(signum)

    def check_termination(self, signum):
        with tempfile.TemporaryDirectory() as folder:
            path, mark = Path(folder) / "boat", Path(folder) / "deleted"
            path.write_text(f"#!{sys.executable}\nimport signal, sys, time\ncount = 0\n"
                            "def on_int(*_):\n    global count\n    count += 1\n"
                            "signal.signal(signal.SIGINT, on_int)\n"
                            "print('up', flush=True)\n"
                            "deadline = time.monotonic() + 20\n"
                            "while count == 0 and time.monotonic() < deadline:\n    time.sleep(0.05)\n"
                            "time.sleep(0.3)\n"
                            f"open({str(mark)!r}, 'w').write(str(count))\n"
                            "sys.exit(130)\n")
            path.chmod(0o755)
            # A new session has no terminal, like an agent's background job.
            proc = subprocess.Popen([sys.executable, SCRIPT, "run", "t", "--no-env", "--", "x"], stdout=subprocess.PIPE,
                                    start_new_session=True,
                                    env={**os.environ, "PATH": f"{folder}:{os.environ['PATH']}"})
            with proc.stdout:
                proc.stdout.readline()
                proc.send_signal(signum)
                proc.send_signal(signum)
                self.assertEqual(proc.wait(timeout=15), 130)
            self.assertEqual(mark.read_text(), "1")


class CleanupTests(unittest.TestCase):
    SANDBOXES = [
        {"id": "bx_1", "name": "cm-tests-1", "state": "idle", "labels": {"cloud-machines": "tests"}},
        {"id": "bx_2", "name": "cm-tests", "state": "stopped"},
        {"id": "bx_3", "name": "custom-name", "state": "running", "labels": {"cloud-machines": "tests"}},
        {"id": "bx_shard", "name": "cm-tests-2", "state": "running"},
        {"id": "bx_prefix_labeled", "name": "cm-tests-e2e", "state": "running", "labels": {"cloud-machines": "tests-e2e"}},
        {"id": "bx_prefix_unlabeled", "name": "cm-tests-build", "state": "running"},
        {"id": "bx_archived", "name": "cm-tests-3", "state": "archived"},
        {"id": "bx_4", "name": "cm-other", "state": "running"},
        {"id": "bx_5", "name": "user-box", "state": "running"},
        {"id": "bx_6", "name": "cm-tests-gone", "state": "deleted"},
    ]
    SNAPS = [
        {"name": "cm-tests-0123456789ab"},
        {"name": "cm-tests-e2e-0123456789ab"},
        {"name": "cm-other-fedcba987654"},
        {"name": "dev-base"},
    ]

    class CleanupBoat(FakeBoat):
        def __init__(self, fail_on=None):
            super().__init__(list={"sandboxes": CleanupTests.SANDBOXES}, snapshots={"named": CleanupTests.SNAPS})
            self.fail_on = fail_on or {}

        def text(self, *args, timeout=60):
            self.calls.append(args)
            key = args[1] if args[0] == "delete" else (args[2] if args[:2] == ("snapshot", "rm") else None)
            outcome = self.fail_on.get(key)
            if isinstance(outcome, Exception):
                raise outcome
            if outcome:
                return 1, "", outcome
            return 0, "", ""

    def run_cleanup(self, argv, boat=None):
        boat = boat or self.CleanupBoat()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cloud.run_cleanup(cloud.parse_args(["cleanup", *argv]), boat)
        return code, out.getvalue(), err.getvalue(), boat

    def test_dry_run_lists_matching_task_without_deleting_prefix_collisions(self):
        code, out, _, boat = self.run_cleanup(["--task", "tests", "--snapshots", "--json"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertTrue(data["dry_run"])
        self.assertEqual([m["id"] for m in data["machines"]], ["bx_1", "bx_2", "bx_3", "bx_shard", "bx_archived"])
        self.assertEqual(data["snapshots"], ["cm-tests-0123456789ab"])
        self.assertFalse(any(c[0] in ("delete", "snapshot") for c in boat.calls))

    def test_dry_run_without_task_selects_all_cm_only(self):
        code, out, _, _ = self.run_cleanup(["--snapshots", "--json"])
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(
            [m["id"] for m in data["machines"]],
            ["bx_1", "bx_2", "bx_3", "bx_shard", "bx_prefix_labeled", "bx_prefix_unlabeled", "bx_archived", "bx_4"],
        )
        self.assertEqual(data["snapshots"], ["cm-tests-0123456789ab", "cm-tests-e2e-0123456789ab", "cm-other-fedcba987654"])

    def test_yes_deletes_machines_and_snapshots(self):
        code, out, _, boat = self.run_cleanup(["--task", "tests", "--snapshots", "--yes"])
        self.assertEqual(code, 0)
        self.assertIn("Deleted machine bx_1", out)
        self.assertIn("Removed snapshot cm-tests-0123456789ab", out)
        for mid in ("bx_1", "bx_2", "bx_3", "bx_shard", "bx_archived"):
            self.assertIn(("delete", mid, "--yes"), boat.calls)
        self.assertIn(("snapshot", "rm", "cm-tests-0123456789ab"), boat.calls)
        for untouched in ("bx_prefix_labeled", "bx_prefix_unlabeled", "bx_4", "bx_5"):
            self.assertNotIn(("delete", untouched, "--yes"), boat.calls)
        self.assertNotIn(("snapshot", "rm", "cm-tests-e2e-0123456789ab"), boat.calls)

    def test_partial_failure_continues_and_exits_nonzero(self):
        boat = self.CleanupBoat(fail_on={"bx_1": "forbidden", "bx_2": cloud.BoatError("timeout")})
        code, out, _, _ = self.run_cleanup(["--task", "tests", "--yes", "--json"], boat=boat)
        self.assertEqual(code, 1)
        data = json.loads(out)
        self.assertEqual([m["id"] for m in data["deleted_machines"]], ["bx_3", "bx_shard", "bx_archived"])
        self.assertEqual({e["target"] for e in data["errors"]}, {"bx_1", "bx_2"})

    def test_bad_task_name_rejected(self):
        with self.assertRaises(SystemExit) as caught, contextlib.redirect_stderr(io.StringIO()):
            cloud.parse_args(["cleanup", "--task", "bad name"])
        self.assertEqual(caught.exception.code, 2)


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
        for text in [
            "{oops", "[]", '{"provider":"other"}', '{"boat":"x"}',
            '{"boat":{"environment":["bad"]}}', '{"boat":{"snapshot":123}}',
            '{"limits":{"max_hours":"lots"}}', '{"limits":{"max_hours":NaN}}', '{"limits":{"max_hours":Infinity}}',
        ]:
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


class FrameBoat:
    """A boat whose `exec` succeeds unless `fails(machine, command)` says otherwise, and whose `scp`
    writes one file into the copied range folder (as if the machine had rendered it)."""

    def __init__(self, fails=lambda machine, command: False, empty=False, copy_fails=(), broken_copy=(),
                 raises=None, sandboxes=()):
        self.fails, self.empty, self.copy_fails = fails, empty, list(copy_fails)
        self.broken_copy, self.raises, self.sandboxes = set(broken_copy), raises, list(sandboxes)
        self.lock = threading.Lock()
        self.execs, self.scps = [], []

    def json(self, *args, timeout=60):
        assert args[0] == "list", args
        return {"sandboxes": self.sandboxes}

    def text(self, *args, timeout=60):
        if self.raises:
            self.raises(args)  # may raise anything, as an unexpected bug would
        if args[0] == "exec":
            machine, command = args[1], args[-1]
            with self.lock:
                self.execs.append((machine, command))
            return (1, "", "boom") if self.fails(machine, command) else (0, "{}", "")
        if args[0] == "scp":
            source, target = args[2], Path(args[3])
            name = source.rsplit("/", 1)[1]
            with self.lock:
                self.scps.append(source)
                if source.split(":", 1)[0] in self.broken_copy:
                    return 1, "", "permission denied"
                if name in self.copy_fails:
                    self.copy_fails.remove(name)
                    return 1, "", "connection reset"
            (target / name).mkdir(parents=True, exist_ok=True)
            if not self.empty:
                (target / name / "frame.png").write_text("px")
            return 0, "", ""
        raise AssertionError(args)


class FrameQueueTests(unittest.TestCase):
    TEMPLATE = "./render --from {first} --to {last} --out {out}"

    def queue(self, boat, ids=("bx_a", "bx_b"), **kwargs):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return cloud.FrameQueue(boat, ids, self.TEMPLATE, Path(folder.name) / "frames", log=lambda line: None, **kwargs)

    def test_every_range_comes_back(self):
        boat = FrameBoat()
        q = self.queue(boat)
        out = q.run(0, 359, 45)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["ranges_done"], 8)
        self.assertEqual(sum(out["by_machine"].values()), 8)
        self.assertEqual(sorted(p.name for p in q.local_out.iterdir()), [f"{a:06d}" for a in range(0, 360, 45)])
        last = [c for _, c in boat.execs if "--from 315 " in c][0]
        self.assertEqual(last, "rm -rf frames/000315 && mkdir -p frames/000315 && "
                               "./render --from 315 --to 359 --out frames/000315")
        self.assertTrue(any(s.endswith(":work/frames/000000") for s in boat.scps))
        self.assertEqual([r["range"] for r in out["ranges"]], [f"{a}-{min(a + 44, 359)}" for a in range(0, 360, 45)])
        self.assertTrue(all({"machine", "render_s", "copy_s", "back_at"} <= set(r) for r in out["ranges"]))

    def test_a_failed_range_is_retried(self):
        seen = set()

        def fails(machine, command):
            first = "--from 10 " in command and "first" not in seen
            if first:
                seen.add("first")
            return first

        out = self.queue(FrameBoat(fails=fails)).run(0, 29, 10)
        self.assertEqual((out["status"], out["ranges_done"], out["ranges_failed"]), ("done", 3, []))

    def test_a_bad_machine_is_dropped_and_the_others_finish(self):
        out = self.queue(FrameBoat(fails=lambda machine, command: machine == "bx_bad"),
                         ids=("bx_bad", "bx_good"), attempts=3).run(0, 99, 10)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["by_machine"], {"bx_good": 10})
        self.assertEqual(out["dropped_machines"], ["bx_bad"])

    def test_ranges_left_when_every_machine_fails(self):
        out = self.queue(FrameBoat(fails=lambda machine, command: True)).run(0, 59, 10)
        self.assertEqual(out["status"], "failed")
        self.assertEqual(len(out["ranges_failed"]), 6)
        self.assertEqual(sorted(out["dropped_machines"]), ["bx_a", "bx_b"])

    def test_copy_failure_and_empty_output(self):
        out = self.queue(FrameBoat(copy_fails=["000000"])).run(0, 19, 10)
        self.assertEqual((out["status"], out["ranges_done"]), ("done", 2))
        out = self.queue(FrameBoat(empty=True)).run(0, 9, 10)
        self.assertEqual((out["status"], out["ranges_failed"]), ("failed", ["0-9"]))

    def test_logs_are_kept_outside_the_frames(self):
        q = self.queue(FrameBoat(fails=lambda machine, command: True), ids=("bx_a",), attempts=1)
        q.run(0, 9, 10)
        self.assertTrue((q.logs / "000000.1.log").read_text().startswith("exit 1"))
        self.assertEqual(list(q.local_out.iterdir()), [])

    def test_chunk_sizes(self):
        self.assertEqual(cloud.frame_chunks(0, 9, 4), [(0, 3), (4, 7), (8, 9)])
        self.assertEqual(cloud.auto_chunk(360, 8), 12)
        self.assertEqual(cloud.auto_chunk(5, 16), 1)
        # With a probe timing: ~20 s of work per range, at least 2 ranges per machine.
        self.assertEqual(cloud.auto_chunk(240, 10, 0.6), 12)   # light frames: capped by 2 per machine
        self.assertEqual(cloud.auto_chunk(240, 2, 0.6), 34)    # light frames, few machines: 20 s of work
        self.assertEqual(cloud.auto_chunk(48, 10, 54.0), 1)    # heavy frames: one per range
        self.assertEqual(cloud.auto_chunk(3, 8, 0.1), 1)
        self.assertEqual(cloud.parse_frames("360"), (0, 359))
        self.assertEqual(cloud.parse_frames("100-199"), (100, 199))

    def finishes(self, q, first, last, chunk):
        """Run the queue on a thread and fail the test instead of hanging when it never ends."""
        result = {}
        runner = threading.Thread(target=lambda: result.update(q.run(first, last, chunk)), daemon=True)
        runner.start()
        runner.join(10)
        self.assertFalse(runner.is_alive(), "the queue hung")
        return result

    def test_unexpected_errors_settle_the_range(self):
        hit = []

        def raises(args):  # one render and one copy blow up with something that isn't a BoatError
            if args[0] in ("exec", "scp") and args[0] not in hit:
                hit.append(args[0])
                raise RuntimeError(f"bug in {args[0]}")

        out = self.finishes(self.queue(FrameBoat(raises=raises), attempts=3), 0, 39, 10)
        self.assertEqual((out["status"], out["ranges_done"]), ("done", 4))
        self.assertEqual(sorted(hit), ["exec", "scp"])

    def test_a_log_that_cannot_be_written_does_not_stop_the_run(self):
        q = self.queue(FrameBoat())
        blocker = q.local_out.parent / "blocker"
        blocker.write_text("a file where the log folder should go")
        q.logs = blocker / "logs"
        out = self.finishes(q, 0, 19, 10)
        self.assertEqual((out["status"], out["ranges_done"]), ("done", 2))

    def test_a_failed_range_goes_to_another_machine(self):
        # Default attempts (2): the bad machine must not burn both tries on the same range.
        for _ in range(25):
            boat = FrameBoat(fails=lambda machine, command: machine == "bx_bad")
            out = self.finishes(self.queue(boat, ids=("bx_bad", "bx_good")), 0, 1, 1)
            self.assertEqual((out["status"], out["by_machine"]), ("done", {"bx_good": 2}))
            tried_by_bad = [c for m, c in boat.execs if m == "bx_bad"]
            self.assertEqual(len(tried_by_bad), len(set(tried_by_bad)), "a range went back to the machine that failed it")

    def test_the_only_machine_left_retries_its_own_failure(self):
        seen = []

        def fails(machine, command):
            seen.append(command)
            return len(seen) == 1

        out = self.finishes(self.queue(FrameBoat(fails=fails), ids=("bx_only",)), 0, 9, 10)
        self.assertEqual(out["status"], "done")

    def test_copy_failures_drop_a_machine(self):
        out = self.finishes(self.queue(FrameBoat(broken_copy={"bx_bad"}), ids=("bx_bad", "bx_good"), attempts=3),
                            0, 59, 10)
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["dropped_machines"], ["bx_bad"])
        self.assertEqual(out["by_machine"], {"bx_good": 6})

    def test_logs_sit_beside_the_frames_even_with_a_trailing_slash(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        q = cloud.FrameQueue(FrameBoat(), ["bx_a"], self.TEMPLATE, folder.name + "/frames/", log=lambda line: None)
        self.assertEqual(q.logs, Path(folder.name).resolve() / "frames-logs")

    def test_arguments(self):
        args = cloud.parse_args(["frames", "--task", "film", "--frames", "24", "--out", "/nonexistent/x",
                                 "--", "./r", "{first}", "{last}", "{out}"])
        self.assertEqual(args.template, "./r '{first}' '{last}' '{out}'")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        (Path(folder.name) / "000000").mkdir()
        good = ["--", "./r {first} {last} {out}"]
        for argv in (["--", "./r {first} {out}"], ["--", "./r {start} {end} {out}"], [], ["--frames", "0"] + good,
                     ["--timeout", "601"] + good, ["--chunk", "4", "--seconds-per-frame", "2"] + good,
                     ["--remote-out", ""] + good, ["--remote-out", "/"] + good, ["--remote-out", "/abs"] + good,
                     ["--cwd", "../up"] + good, ["--cwd", ""] + good, ["--out", folder.name] + good):
            base = ["frames", "--task", "film"]
            if "--frames" not in argv:
                base += ["--frames", "24"]
            if "--out" not in argv:
                base += ["--out", "/nonexistent/x"]
            with self.assertRaises(SystemExit) as caught, contextlib.redirect_stderr(io.StringIO()):
                cloud.parse_args(base + argv)
            self.assertEqual(caught.exception.code, 2, argv)

    def test_the_command_line(self):
        sandboxes = [{"id": f"bx_{i}", "state": "idle", "labels": {"cloud-machines": "film"}} for i in range(3)]
        boat = FrameBoat(sandboxes=sandboxes)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)

        def main(*argv):
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(cloud, "find_boat", return_value="/opt/boat"), \
                    mock.patch.object(cloud, "Boat", return_value=boat), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cloud.main(list(argv))
            return code, out.getvalue(), err.getvalue()

        code, out, err = main("frames", "--task", "film", "--frames", "12", "--use", "2", "--seconds-per-frame", "5",
                              "--out", f"{folder.name}/run1", "--", "./r {first} {last} {out}")
        summary = json.loads(out)
        self.assertEqual((code, summary["status"], summary["chunk"]), (0, "done", 3))
        self.assertEqual(set(summary["by_machine"]) <= {"bx_0", "bx_1"}, True)
        self.assertNotIn("no --seconds-per-frame", err)

        code, out, err = main("frames", "--task", "film", "--frames", "12", "--out", f"{folder.name}/run2",
                              "--", "./r {first} {last} {out}")
        self.assertEqual(code, 0)
        self.assertIn("no --seconds-per-frame", err)

        code, out, err = main("frames", "--task", "other", "--frames", "12", "--out", f"{folder.name}/run3",
                              "--", "./r {first} {last} {out}")
        self.assertEqual((code, out), (1, ""))
        self.assertIn("no idle machines", err)

        code, out, err = main("machines", "--task", "film", "--count", "3", "--wait", "1")
        self.assertEqual((code, json.loads(out)["status"]), (0, "ready"))
        code, out, err = main("machines", "--task", "film", "--count", "4", "--wait", "0.01")
        self.assertEqual((code, json.loads(out)["status"]), (1, "blocked"))

    def test_waits_for_the_task_machines(self):
        sandboxes = [
            {"id": "bx_1", "state": "idle", "labels": {"cloud-machines": "film"}},
            {"id": "bx_2", "state": "starting", "labels": {"cloud-machines": "film"}},
            {"id": "bx_3", "state": "idle", "labels": {"cloud-machines": "other"}},
            {"id": "bx_4", "state": "idle"},
        ]
        boat = FakeBoat(list={"sandboxes": sandboxes})
        self.assertEqual(cloud.wait_machines(boat, "film", 1, timeout=0), {"status": "ready", "ids": ["bx_1"]})
        out = cloud.wait_machines(boat, "film", 2, timeout=0)
        self.assertEqual((out["status"], out["ids"]), ("blocked", ["bx_1"]))


if __name__ == "__main__":
    unittest.main()
