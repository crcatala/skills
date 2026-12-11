#!/usr/bin/env python3
"""Preflight, live status and saved defaults for the cloud-machines skill (stdlib only).

  cloud.py preflight [--machines N] [--hours H] [--environment E] [--snapshot S]
                     [--type T] [--confirmed] [--no-update]
  cloud.py run <task> <boat run arguments>
  cloud.py status [--watch [--interval SECONDS]] [--json]
  cloud.py cleanup [--task TASK] [--snapshots] [--yes] [--json]
  cloud.py config show
  cloud.py config set [--environment E] [--snapshot S] [--type T]
                      [--max-machines N] [--max-hours H]

`run` is `boat run` that also names the machine after the task, so `status` and
the dashboard show what it is for. `status` lists the running machines. `cleanup`
lists or deletes `cm-*` machines (and optionally `cm-*` snapshots); it is a
dry-run unless `--yes` is given.

Preflight starts nothing. It prints one JSON object whose `status` is:
  ready    exit 0  everything checks out; `commands` holds the commands to use
  blocked  exit 1  something the user must sort out first
  setup    exit 3  a first-time step is missing
  confirm  exit 4  over a limit: ask the user, then rerun with --confirmed
Bad arguments exit 2. `run`, `status` and `cleanup` (without `--json`) report errors on stderr. The config path can be overridden with
CLOUD_MACHINES_CONFIG.
"""
import argparse
import json
import math
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

EXIT = {"ready": 0, "blocked": 1, "setup": 3, "confirm": 4}
DEFAULT_LIMITS = {"max_machines": 10, "max_hours": 2}
# Price relative to the "default" size (boat.dev pricing, December 2026).
SIZE_RATE = {"small": 0.5, "default": 1.0, "large": 2.0, "xlarge": 0.2 / 0.036}
NOT_RUNNING = {"stopped", "archived", "error", "deleting", "deleted", "removing", "removed"}
DELETABLE_SKIP = {"deleting", "deleted", "removing", "removed"}
STALE_SNAPSHOT_SECONDS = 72 * 3600
SETUP_DOC = "references/boat-setup.md"
PREFIX = "cm-"  # names of the machines and snapshots this skill makes
TASK_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,59}")
SNAP_HASH_SUFFIX = re.compile(r"[0-9a-f]{12}")
READY_LINE = re.compile(rb"^(?:\x1b\[[0-9;]*m)*(bx_[a-z0-9]+) ready", re.MULTILINE)
DASHBOARD = "https://boat.dev/dashboard?tab=sandboxes"


class BoatError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class ConfigError(Exception):
    pass


# --- boat CLI ---------------------------------------------------------------

def find_boat():
    """PATH first, then the installer's locations (agent shells may lack them)."""
    found = shutil.which("boat")
    if found:
        return found
    for path in ("~/.local/bin/boat", "~/.ascii/bin/boat"):
        path = os.path.expanduser(path)
        if os.access(path, os.X_OK):
            return path
    return None


class Boat:
    def __init__(self, binary):
        self.binary = binary

    def text(self, *args, timeout=60):
        env = {**os.environ, "NO_COLOR": "1"}
        if args[0] != "self-update":
            env["BOAT_NO_UPDATE"] = "1"  # no version change halfway through
        try:
            proc = subprocess.run([self.binary, *args], capture_output=True, text=True,
                                  timeout=timeout, env=env, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise BoatError(f"boat {args[0]} did not answer within {timeout} s")
        except OSError as err:
            raise BoatError(f"could not run {self.binary}: {err}")
        return proc.returncode, proc.stdout, proc.stderr

    def json(self, *args, timeout=60):
        code, out, err = self.text(*args, "--json", timeout=timeout)
        objects = []
        for line in (out + "\n" + err).splitlines():
            try:
                value = json.loads(line)
            except ValueError:
                continue
            if isinstance(value, dict):
                objects.append(value)
        for value in objects:
            if value.get("event") == "error":
                raise BoatError(str(value.get("error") or value), value.get("code"))
        if code != 0 or not objects:
            raise BoatError((err or out).strip() or f"boat {args[0]} exited {code} with no output")
        return objects[0]


# --- saved defaults ---------------------------------------------------------

def config_path():
    override = os.environ.get("CLOUD_MACHINES_CONFIG")
    if override:
        return Path(override).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME") or "~/.config"
    return Path(base).expanduser() / "cloud-machines" / "config.json"


def load_config():
    path = config_path()
    try:
        config = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as err:
        raise ConfigError(f"cannot read {path}: {err}")
    if not isinstance(config, dict) or not all(isinstance(config.get(k, {}), dict) for k in ("boat", "limits")):
        raise ConfigError(f"{path} does not have the expected format")
    if config.get("provider", "boat") != "boat":
        raise ConfigError(f"{path}: provider {config['provider']!r} is not supported (only \"boat\")")
    for key in ("environment", "snapshot", "type"):
        value = config.get("boat", {}).get(key)
        if value is not None and not isinstance(value, str):
            raise ConfigError(f"{path}: boat.{key} must be a string")
    for key, value in config.get("limits", {}).items():
        if key in DEFAULT_LIMITS and (
            isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0
        ):
            raise ConfigError(f"{path}: limits.{key} must be a positive finite number")
    return config


def save_config(config):
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(config, indent=2) + "\n")
    os.replace(temp, path)
    return path


def config_set(args):
    config = load_config()
    config.setdefault("provider", "boat")
    boat = config.setdefault("boat", {})
    for key in ("environment", "snapshot", "type"):
        if getattr(args, key) is not None:
            boat[key] = getattr(args, key)
    limits = {k: getattr(args, k) for k in DEFAULT_LIMITS if getattr(args, k) is not None}
    if limits:
        config.setdefault("limits", {}).update(limits)
    path = save_config(config)
    return {"path": str(path), "config": config}


# --- preflight --------------------------------------------------------------

def usage_summary(limits):
    """Plan usage to show the user. Included hours are in default-size machine hours."""
    plan = limits.get("planIncluded") or {}
    total, left = plan.get("vmHours"), plan.get("vmHoursRemaining")
    return {
        "included_hours": total,
        "used_hours": round(total - left, 2) if total is not None and left is not None else None,
        "remaining_hours": left,
        "period_ends": plan.get("periodEnd"),
        "wallet_dollars": (limits.get("wallet") or {}).get("balanceDollars"),
        "plan_dollars_per_month": limits.get("sandboxPlanDollars"),
        "starts": {k: v for k, v in (limits.get("starts") or {}).items() if k in ("minute", "hour", "day")},
    }


def estimate(limits, machines, hours, size):
    rate = (limits.get("overagePrices") or {}).get("vmHourDollars")
    included = machines * hours * SIZE_RATE.get(size, 1.0)
    starts = limits.get("starts") or {}
    extra_starts = 0
    if not starts.get("unlimited"):
        for window in ("minute", "hour", "day"):
            left = (starts.get(window) or {}).get("remaining")
            if left is not None and machines > left:
                extra_starts = max(extra_starts, machines - left)
    out = {
        "machines": machines, "hours_each": hours, "type": size,
        "included_hours_if_all_run_full_time": round(included, 2),
        "list_price_dollars": round(included * rate, 2) if rate is not None else None,
    }
    if extra_starts:
        out["extra_starts"] = extra_starts
        out["extra_starts_note"] = (
            f"{extra_starts} start(s) above plan window; paid overage starts cost extra per start"
        )
    return out


def over_limit_reasons(allowed, limits, machines, hours, active, est):
    reasons = []
    if active + machines > allowed["max_machines"]:
        running = f" ({active} already running)" if active else ""
        reasons.append(f"{active + machines} machines at once{running}; the limit is {allowed['max_machines']}")
    if hours > allowed["max_hours"]:
        reasons.append(f"{hours:g} hours per machine; the limit is {allowed['max_hours']:g}")
    left = (limits.get("planIncluded") or {}).get("vmHoursRemaining")
    needed = est["included_hours_if_all_run_full_time"]
    if left is not None and needed > left:
        reasons.append(f"could use {needed:g} included hours, but {left:g} are left this period; the rest costs extra")
    starts = limits.get("starts") or {}
    for window in ("minute", "hour", "day"):
        left_starts = (starts.get(window) or {}).get("remaining")
        if not starts.get("unlimited") and left_starts is not None and machines > left_starts:
            reasons.append(f"{machines} starts, but {left_starts} are left this {window}; more may fail or cost extra")
    return reasons


def own_command(*args):
    return shlex.join(["python3", os.path.abspath(__file__), *args])


def build_commands(binary, environment, snapshot, size, hours):
    shared = []
    if snapshot:
        shared += ["--from", snapshot]
    if environment:
        shared += ["--environment", environment["name"]]
    shared += ["--no-env", "--type", size]
    seconds = str(math.ceil(hours * 3600))
    # `boat push` and `boat scp` use SSH, which a locked environment refuses.
    locked = environment and (environment.get("network") or {}).get("inbound") == "boat-only"
    run = [*shared, "--timeout", seconds]
    new = [binary, "new", *shared, "--no-snapshots", *(["--allow-from", "me"] if locked else []), "--ttl", seconds]
    return {
        "run": own_command("run") + " <task> " + shlex.join(run) + " --push <dir> -- '<command>'",
        "new": shlex.join(new) + f" --name {PREFIX}<task> --label cloud-machines=<task> --json",
        "watch": own_command("status", "--watch"),
    }


class Preflight:
    def __init__(self, args, config, boat):
        self.args, self.config, self.boat = args, config, boat
        self.checks = []

    def note(self, check, ok, detail):
        """ok: True, False, or None for "could not tell" (never blocks)."""
        self.checks.append({"check": check, "ok": ok, "detail": detail})

    def result(self, status, next_step=None, **extra):
        out = {"status": status}
        if next_step:
            out["next"] = next_step
        return {**out, **extra, "checks": self.checks}

    def check_version(self):
        before = self.boat.text("--version")[1].strip()
        if self.args.no_update or os.environ.get("BOAT_NO_UPDATE"):
            self.note("CLI version", None, f"{before}; update check skipped")
            return
        try:
            self.boat.json("self-update", timeout=180)
            after = self.boat.text("--version")[1].strip()
            self.note("CLI version", True, f"{after} (latest)" if after == before else f"updated from {before} to {after}")
        except BoatError as err:
            self.note("CLI version", None, f"{before}; could not check for an update: {err}")

    def choose(self, kind, available):
        """The flag wins over the saved default. Returns (name or None, problem or None)."""
        flag, saved = getattr(self.args, kind), self.config.get("boat", {}).get(kind)
        name = flag if flag is not None else saved
        if name is None:
            return None, f"no default {kind} saved yet"
        if name == "none":
            if kind == "environment" and available:
                default = next((n for n, e in available.items() if e.get("isDefault")), None)
                if default is None:
                    return None, "this sign-in cannot use the account's default environment; pick one by name"
                return default, None
            return None, None
        if name not in available:
            origin = "requested" if flag is not None else "saved default"
            return None, f"the {origin} {kind} \"{name}\" does not exist or this sign-in cannot use it"
        return name, None

    def run(self):
        args = self.args
        if not self.boat:
            self.note("boat CLI", False, "not installed")
            return self.result("setup", f"The boat CLI is not installed. Ask the user, then follow step 1 of {SETUP_DOC}.")
        self.note("boat CLI", True, self.boat.binary)
        try:
            self.check_version()
            status = self.boat.json("status")
        except BoatError as err:
            return self.result("blocked", f"boat does not answer: {err}")

        account, api = status.get("account") or {}, status.get("api") or {}
        if api.get("healthy") is False:
            return self.result("blocked", f"The boat service reports a problem: {api.get('error') or api.get('status')}")
        if not account.get("signedIn"):
            self.note("signed in", False, "no")
            return self.result("setup", f"boat is not signed in. Follow step 2 of {SETUP_DOC}.")
        if account.get("suspension"):
            return self.result("blocked", "The boat account is suspended; the user needs to check the dashboard.")
        self.note("signed in", True, f"plan: {account.get('plan') or 'unknown'}")

        try:
            environments = {
                e["name"]: e for e in self.boat.json("env", "list").get("environments") or []
                if isinstance(e, dict) and isinstance(e.get("name"), str)
            }
            saved = self.boat.json("snapshots", "--all").get("named") or []
            limits = self.boat.json("limits")
            machines = self.boat.json("list", "--all").get("sandboxes") or []
        except BoatError as err:
            return self.result("blocked", f"boat refused a check: {err}")
        snapshots = [
            s["name"] for s in saved
            if isinstance(s, dict) and isinstance(s.get("name"), str) and s.get("status", "ready") == "ready"
        ]

        env_name, env_problem = self.choose("environment", environments)
        snapshot, snap_problem = self.choose("snapshot", snapshots)
        has_default = not environments or any(e.get("isDefault") for e in environments.values())
        self.note("environment", not env_problem, env_problem or env_name or "account default")
        self.note("snapshot", not snap_problem, snap_problem or snapshot or "none (plain image)")
        if env_problem or snap_problem:
            return self.result(
                "setup",
                f"Ask the user which environment and snapshot to use, then save them (step 5 of {SETUP_DOC}).",
                choices={"environments": sorted(environments) + (["none"] if has_default else []), "snapshots": sorted(snapshots) + ["none"]},
            )

        size = args.type or self.config.get("boat", {}).get("type") or "default"
        sizes = {t["type"]: t for t in limits.get("machineTypes") or []}
        if sizes and not (sizes.get(size) or {}).get("available"):
            reason = (sizes.get(size) or {}).get("reason") or "unknown size"
            usable = ", ".join(t for t, info in sizes.items() if info.get("available"))
            return self.result("blocked", f"Machine size \"{size}\" is not available: {reason}. Usable: {usable}.")

        active = sum(1 for m in machines if m.get("state") not in NOT_RUNNING)
        cap = limits.get("maxActiveSandboxes")
        account_active = max(active, limits.get("activeSandboxes") or 0)  # a scoped key may not see them all
        if cap is not None and account_active + args.machines > cap:
            return self.result("blocked", f"The boat plan allows {cap} machines at once and {account_active} are running; "
                                          f"use fewer than the {args.machines} requested.")
        usage = {"running_now": active, **usage_summary(limits)}
        if limits.get("canStart") is False:
            why = limits.get("blockedReason") or limits.get("startBlockedReason") or "no reason given"
            return self.result("blocked", f"boat will not start machines on this account: {why}.", usage=usage)

        allowed = {**DEFAULT_LIMITS, **self.config.get("limits", {})}
        minute = (limits.get("starts") or {}).get("minute") or {}
        if (minute.get("remaining") is not None and not limits["starts"].get("unlimited")
                and minute["remaining"] < args.machines <= minute.get("limit", 0)):
            return self.result("blocked", f"{minute['remaining']} machine starts are left this minute. "
                                          "Wait a minute, then run preflight again.", usage=usage)
        hours = args.hours if args.hours is not None else allowed["max_hours"]
        est = estimate(limits, args.machines, hours, size)
        reasons = over_limit_reasons(allowed, limits, args.machines, hours, active, est)
        self.note("limits", not reasons, "; ".join(reasons) or f"{active + args.machines} of {allowed['max_machines']} machines")
        if reasons and not args.confirmed:
            return self.result(
                "confirm",
                "Stop. Show the user the reasons, the estimate and the plan usage, and ask before continuing. "
                "After a clear yes, rerun with --confirmed.",
                reasons=reasons, estimate=est, usage=usage,
            )
        binary = "boat" if shutil.which("boat") else self.boat.binary
        commands = build_commands(binary, environments.get(env_name), snapshot, size, hours)
        return self.result("ready", commands=commands, estimate=est, usage=usage)


# --- run --------------------------------------------------------------------

def owns_terminal():
    """True when Ctrl-C in a terminal would reach this process group, and so the child too."""
    try:
        with open("/dev/tty") as tty:
            return os.tcgetpgrp(tty.fileno()) == os.getpgrp()
    except (OSError, AttributeError):  # no terminal; or Windows, where there is no such call
        return not hasattr(os, "tcgetpgrp")


def validate_run_args(boat_args):
    """Enforce no-credentials and auto-delete flags on `boat run` arguments before `--`."""
    flags = boat_args[:boat_args.index("--")] if "--" in boat_args else boat_args
    if "--no-env" not in flags:
        return "run requires --no-env (use the command from preflight)"
    for flag in flags:
        if flag in ("-e", "--env") or flag.startswith(("-e=", "--env=")):
            return "run refuses -e/--env (keep credentials off cloud machines)"
        if flag == "--keep":
            return "run refuses --keep (use commands.new for sessions you want to keep)"
    return None


def run_job(binary, task, boat_args):
    """`boat run`, plus a rename once the machine is up. Returns the exit code."""
    child, stopping, sent = None, False, False

    def stop(*_):
        nonlocal stopping, sent
        stopping = True
        if child and not sent:
            sent = True
            child.send_signal(signal.SIGINT)  # boat deletes the machine on Ctrl-C

    # Handlers go in before the start, so an early signal can't orphan the job.
    # A terminal sends Ctrl-C to the child as well, and a second one could stop
    # boat before it deletes the machine: forward SIGINT at most once.
    signal.signal(signal.SIGINT, lambda *_: None if owns_terminal() else stop())
    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), stop)
    child_env = {**os.environ, "BOAT_NO_UPDATE": "1"}
    child = subprocess.Popen([binary, "run", *boat_args], stderr=subprocess.PIPE, env=child_env)
    if stopping:
        stop()

    def rename(machine):
        try:
            Boat(binary).text("rename", machine, PREFIX + task)
        except BoatError:
            pass  # only a label: never disturb the job

    seen, renaming = b"", None
    while True:
        chunk = os.read(child.stderr.fileno(), 65536)
        if not chunk:
            break
        sys.stderr.buffer.write(chunk)
        sys.stderr.buffer.flush()
        if renaming is None and len(seen) < 65536:
            seen += chunk
            match = READY_LINE.search(seen)
            if match:
                renaming = threading.Thread(target=rename, args=(match[1].decode(),), daemon=True)
                renaming.start()
    code = child.wait()
    return code if code >= 0 else 128 - code


# --- status -----------------------------------------------------------------

def seconds_between(start, end):
    return (end - start).total_seconds()


def parse_time(text):
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None


def short_time(seconds):
    if seconds is None:
        return "-"
    if seconds <= 0:
        return "now"
    minutes = int(seconds // 60)
    if minutes < 1:
        return f"{int(seconds)}s"
    if minutes < 60:
        return f"{minutes}m"
    hours = minutes // 60
    if hours < 48:
        return f"{hours}h{minutes % 60:02d}m"
    return f"{hours // 24}d"


def dollars(amount):
    if amount is None:
        return "-"
    return "<$0.01" if amount < 0.01 else f"${amount:.2f}"


def collect_status(boat, config, limits, now):
    """What is running. `limits` is passed in because --watch refreshes it less often."""
    rate = (limits.get("overagePrices") or {}).get("vmHourDollars")
    machines, stopped = [], []
    for m in boat.json("list", "--all").get("sandboxes") or []:
        name = "".join(c for c in str(m.get("name") or "") if c.isprintable())
        labels = m.get("labels") if isinstance(m.get("labels"), dict) else {}
        labeled_task = labels.get("cloud-machines") if isinstance(labels.get("cloud-machines"), str) else ""
        if m.get("state") in NOT_RUNNING:
            if m.get("state") in ("stopped", "archived") and (name.startswith(PREFIX) or labeled_task):
                task_name = labeled_task or name[len(PREFIX):]
                stopped.append({"task": task_name, "id": m.get("id"), "type": m.get("type")})
            continue
        started, stops = parse_time(m.get("createdAt")), parse_time(m.get("archiveAfter"))
        age = seconds_between(started, now) if started else None
        multiplier = m.get("billingMultiplier") or SIZE_RATE.get(m.get("type"), 1.0)
        task_name = name[len(PREFIX):] if name.startswith(PREFIX) else (labeled_task or name)
        machines.append({
            "task": task_name,
            "id": m.get("id"), "type": m.get("type"), "state": "running" if m.get("state") in ("idle", "ready") else m.get("state"),
            "age_seconds": age, "stops_in_seconds": seconds_between(now, stops) if stops else None,
            "cost_dollars": round(age / 3600 * multiplier * rate, 4) if age is not None and rate is not None else None,
        })
    machines.sort(key=lambda m: -(m["age_seconds"] or 0))
    saved, snapshot_details, stale = [], [], []
    for s in boat.json("snapshots", "--all").get("named") or []:
        snap_name = s.get("name") if isinstance(s, dict) and isinstance(s.get("name"), str) else ""
        if not snap_name.startswith(PREFIX):
            continue
        saved.append(snap_name)
        created = parse_time(s.get("createdAt")) if s.get("createdAt") else None
        age = seconds_between(created, now) if created else None
        is_stale = age is not None and age >= STALE_SNAPSHOT_SECONDS
        if is_stale:
            stale.append(snap_name)
        snapshot_details.append({"name": snap_name, "age_seconds": age, "stale": is_stale})
    return {
        "machines": machines,
        "stopped_machines": stopped,
        "max_machines": {**DEFAULT_LIMITS, **config.get("limits", {})}["max_machines"],
        "leftover_snapshots": saved,
        "leftover_snapshot_details": snapshot_details,
        "stale_snapshots": stale,
        "usage": usage_summary(limits),
        "dashboard": DASHBOARD,
    }


def render_status(status):
    machines, usage = status["machines"], status["usage"]
    costs = [m["cost_dollars"] for m in machines if m["cost_dollars"] is not None]
    count = f"{len(machines)} machine{'' if len(machines) == 1 else 's'} running (limit {status['max_machines']})"
    lines = [count + (f", cost so far: {dollars(sum(costs))}" if costs else "")]
    if machines:
        rows = [("TASK", "ID", "SIZE", "STATE", "AGE", "STOPS IN", "COST")]
        rows += [(m["task"] or "-", m["id"] or "-", m["type"] or "-", m["state"] or "-", short_time(m["age_seconds"]),
                  short_time(m["stops_in_seconds"]), dollars(m["cost_dollars"]))
                 for m in machines]
        widths = [max(len(row[i]) for row in rows) for i in range(len(rows[0]))]
        lines += [""] + ["  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip() for row in rows]
        lines += ["", "Stop times renew while a one-off job (cloud.py run) is working."]
    if status.get("stopped_machines"):
        items = [f"{m['task']} ({m['id']})" for m in status["stopped_machines"]]
        lines += ["", "Stopped cloud-machines (disk kept 14d): " + ", ".join(items)]
    if status["leftover_snapshots"]:
        details = {d["name"]: d for d in status.get("leftover_snapshot_details") or []}
        formatted = []
        for snap_name in status["leftover_snapshots"]:
            info = details.get(snap_name) or {}
            age = info.get("age_seconds")
            if age is not None:
                tag = f"{short_time(age)} old, stale" if info.get("stale") else f"{short_time(age)} old"
                formatted.append(f"{snap_name} ({tag})")
            else:
                formatted.append(snap_name)
        lines += ["", "Temporary snapshots still saved: " + ", ".join(formatted)]
    if usage["included_hours"] is not None and usage["used_hours"] is not None:
        until = f", until {usage['period_ends'][:10]}" if usage["period_ends"] else ""
        lines += ["", f"Plan: {usage['used_hours']:.1f} of {usage['included_hours']:.1f} included hours used{until}"]
    return "\n".join(lines + [f"Dashboard: {status['dashboard']}"])


# --- cleanup ----------------------------------------------------------------

def matches_task(name, labels, task):
    labeled_task = labels.get("cloud-machines") if isinstance(labels.get("cloud-machines"), str) else None
    if not task:
        return name.startswith(PREFIX) or bool(labeled_task)
    if labeled_task is not None:
        return labeled_task == task
    target = PREFIX + task
    if name == target:
        return True
    return name.startswith(target + "-") and name[len(target) + 1:].isdigit()


def matches_snapshot(snap_name, task):
    if not snap_name.startswith(PREFIX):
        return False
    if not task:
        return True
    target = PREFIX + task
    if snap_name == target:
        return True
    if snap_name.startswith(target + "-"):
        return bool(SNAP_HASH_SUFFIX.fullmatch(snap_name[len(target) + 1:]))
    return False


def collect_cleanup_targets(boat, task=None, include_snapshots=False):
    machines = []
    for m in boat.json("list", "--all").get("sandboxes") or []:
        if m.get("state") in DELETABLE_SKIP:
            continue
        name = "".join(c for c in str(m.get("name") or "") if c.isprintable())
        labels = m.get("labels") if isinstance(m.get("labels"), dict) else {}
        if matches_task(name, labels, task):
            machines.append({
                "id": m.get("id"),
                "name": name,
                "task": labels.get("cloud-machines") or (name[len(PREFIX):] if name.startswith(PREFIX) else name),
                "state": m.get("state"),
            })
    snapshots = []
    if include_snapshots:
        for s in boat.json("snapshots", "--all").get("named") or []:
            snap_name = s.get("name") if isinstance(s, dict) and isinstance(s.get("name"), str) else ""
            if matches_snapshot(snap_name, task):
                snapshots.append(snap_name)
    return machines, snapshots


def run_cleanup(args, boat):
    machines, snapshots = collect_cleanup_targets(boat, task=args.task, include_snapshots=args.snapshots)
    if not args.yes:
        out = {"dry_run": True, "machines": machines, "snapshots": snapshots}
        if args.json:
            print(json.dumps(out, indent=2))
        elif not machines and not snapshots:
            print("Nothing to clean up.")
        else:
            lines = ["Dry run (pass --yes to delete):"]
            for m in machines:
                lines.append(f"  machine   {m['id']}  {m['name']}  ({m['state']})")
            for s in snapshots:
                lines.append(f"  snapshot  {s}")
            print("\n".join(lines))
        return 0
    deleted_machines, deleted_snapshots, errors = [], [], []
    for m in machines:
        mid = m["id"]
        if not mid:
            errors.append({"kind": "machine", "target": m["name"], "error": "missing sandbox id"})
            continue
        try:
            code, out_text, err_text = boat.text("delete", mid, "--yes")
        except BoatError as err:
            errors.append({"kind": "machine", "target": mid, "error": str(err)})
            continue
        if code == 0:
            deleted_machines.append(m)
        else:
            errors.append({"kind": "machine", "target": mid, "error": (err_text or out_text).strip() or f"exit {code}"})
    for snap_name in snapshots:
        try:
            code, out_text, err_text = boat.text("snapshot", "rm", snap_name)
        except BoatError as err:
            errors.append({"kind": "snapshot", "target": snap_name, "error": str(err)})
            continue
        if code == 0:
            deleted_snapshots.append(snap_name)
        else:
            errors.append({"kind": "snapshot", "target": snap_name, "error": (err_text or out_text).strip() or f"exit {code}"})
    result = {"dry_run": False, "deleted_machines": deleted_machines, "deleted_snapshots": deleted_snapshots, "errors": errors}
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        if not deleted_machines and not deleted_snapshots and not errors:
            print("Nothing to clean up.")
        else:
            for m in deleted_machines:
                print(f"Deleted machine {m['id']} ({m['name']})")
            for s in deleted_snapshots:
                print(f"Removed snapshot {s}")
            for e in errors:
                print(f"Failed to remove {e['kind']} {e['target']}: {e['error']}", file=sys.stderr)
    return 1 if errors else 0


def show_status(args, config, boat):
    if not args.watch:
        status = collect_status(boat, config, boat.json("limits"), datetime.now(timezone.utc))
        print(json.dumps(status, indent=2) if args.json else render_status(status))
        return 0
    limits, fetched = {}, 0.0
    try:
        while True:
            try:
                if not limits or time.monotonic() - fetched > 60:
                    limits, fetched = boat.json("limits"), time.monotonic()
                text = render_status(collect_status(boat, config, limits, datetime.now(timezone.utc)))
            except BoatError as err:
                text = f"boat does not answer, retrying: {err}"
            stamp = time.strftime("%H:%M:%S")
            print(f"\033[H\033[2J{text}\n\nUpdated {stamp}, every {args.interval:g} s. Ctrl-C to quit.", flush=True)
            time.sleep(args.interval)
    except KeyboardInterrupt:
        print()
        return 0


# --- command line -----------------------------------------------------------

def positive_int(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return value


def positive_number(text):
    value = float(text)
    if not (math.isfinite(value) and value > 0):
        raise argparse.ArgumentTypeError("must be more than 0")
    return value


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Preflight and defaults for cloud machines")
    commands = parser.add_subparsers(dest="command", required=True)
    defaults = argparse.ArgumentParser(add_help=False)
    defaults.add_argument("--environment", help='environment name, or "none" for the account default')
    defaults.add_argument("--snapshot", help='saved snapshot name, or "none" for a plain machine')
    defaults.add_argument("--type", choices=sorted(SIZE_RATE), help="machine size")

    preflight = commands.add_parser("preflight", parents=[defaults])
    preflight.add_argument("--machines", type=positive_int, default=1, help="machines running at once")
    preflight.add_argument("--hours", type=positive_number, help="longest run of one machine")
    preflight.add_argument("--confirmed", action="store_true", help="the user agreed to go over the limits")
    preflight.add_argument("--no-update", action="store_true", help="skip the CLI update")

    run = commands.add_parser("run", help="boat run, with the machine named after the task")
    run.add_argument("task", help="short name: letters, digits, . _ -")
    run.add_argument("boat_args", nargs=argparse.REMAINDER, help="arguments for `boat run`")

    status = commands.add_parser("status", help="list the running machines")
    status.add_argument("--watch", action="store_true", help="keep refreshing (in a terminal)")
    status.add_argument("--interval", type=positive_number, default=5.0, help="seconds between refreshes")
    status.add_argument("--json", action="store_true")

    cleanup = commands.add_parser("cleanup", help="list or delete leftover cm-* machines and snapshots")
    cleanup.add_argument("--task", help="limit to machines/snapshots for one task name")
    cleanup.add_argument("--snapshots", action="store_true", help="also include cm-* saved snapshots")
    cleanup.add_argument("--yes", action="store_true", help="actually delete (without this, dry-run only)")
    cleanup.add_argument("--json", action="store_true")

    config = commands.add_parser("config").add_subparsers(dest="action", required=True)
    config.add_parser("show")
    setter = config.add_parser("set", parents=[defaults])
    setter.add_argument("--max-machines", type=positive_int)
    setter.add_argument("--max-hours", type=positive_number)
    args = parser.parse_args(argv)
    if args.command == "run":
        if not TASK_NAME.fullmatch(args.task):
            parser.error(f"bad task name {args.task!r}: use letters, digits, . _ - (60 at most)")
        if not args.boat_args:
            parser.error("run needs the arguments for `boat run`")
        problem = validate_run_args(args.boat_args)
        if problem:
            parser.error(problem)
    if args.command == "cleanup" and args.task is not None and not TASK_NAME.fullmatch(args.task):
        parser.error(f"bad task name {args.task!r}: use letters, digits, . _ - (60 at most)")
    if args.command == "status" and args.watch:
        if args.json:
            parser.error("--watch and --json don't go together")
        if not sys.stdout.isatty():
            parser.error("--watch needs a terminal; agents: use `status` without it")
    return args


def main(argv=None):
    args = parse_args(argv)
    code = 0
    try:
        if args.command == "preflight":
            binary = find_boat()
            out = Preflight(args, load_config(), Boat(binary) if binary else None).run()
            code = EXIT[out["status"]]
        elif args.command in ("run", "status", "cleanup"):
            binary = find_boat()
            if not binary:
                raise BoatError("the boat CLI is not installed")
            if args.command == "run":
                return run_job(binary, args.task, args.boat_args)
            if args.command == "status":
                return show_status(args, load_config(), Boat(binary))
            return run_cleanup(args, Boat(binary))
        elif args.action == "set":
            out = config_set(args)
        else:
            out = {"path": str(config_path()), "config": load_config(), "default_limits": DEFAULT_LIMITS}
    except (BoatError, ConfigError, OSError) as err:
        if args.command == "run" or (args.command in ("status", "cleanup") and not args.json):
            print(f"error: {err}", file=sys.stderr)
            return EXIT["blocked"]
        out, code = {"status": "blocked", "next": str(err)}, EXIT["blocked"]
    print(json.dumps(out, indent=2))
    return code


if __name__ == "__main__":
    sys.exit(main())
