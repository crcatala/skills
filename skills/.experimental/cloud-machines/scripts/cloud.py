#!/usr/bin/env python3
"""Preflight checks and saved defaults for the cloud-machines skill (stdlib only).

  cloud.py preflight [--machines N] [--hours H] [--environment E] [--snapshot S]
                     [--type T] [--confirmed] [--no-update]
  cloud.py config show
  cloud.py config set [--environment E] [--snapshot S] [--type T]
                      [--max-machines N] [--max-hours H]

Preflight starts nothing. It prints one JSON object whose `status` is:
  ready    exit 0  everything checks out; `commands` holds the commands to use
  blocked  exit 1  something the user must sort out first
  setup    exit 3  a first-time step is missing
  confirm  exit 4  over a limit: ask the user, then rerun with --confirmed
Bad arguments exit 2. The config path can be overridden with
CLOUD_MACHINES_CONFIG.
"""
import argparse
import json
import math
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

EXIT = {"ready": 0, "blocked": 1, "setup": 3, "confirm": 4}
DEFAULT_LIMITS = {"max_machines": 10, "max_hours": 2}
# Price relative to the "default" size (boat.dev pricing, December 2026).
SIZE_RATE = {"small": 0.5, "default": 1.0, "large": 2.0, "xlarge": 0.2 / 0.036}
NOT_RUNNING = {"stopped", "archived", "error", "deleting", "deleted", "removing", "removed"}
SETUP_DOC = "references/boat-setup.md"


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
    for key, value in config.get("limits", {}).items():
        if key in DEFAULT_LIMITS and (isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0):
            raise ConfigError(f"{path}: limits.{key} must be a positive number")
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
    return {
        "machines": machines, "hours_each": hours, "type": size,
        "included_hours_if_all_run_full_time": round(included, 2),
        "list_price_dollars": round(included * rate, 2) if rate is not None else None,
    }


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
    for window in ("hour", "day"):
        left_starts = (starts.get(window) or {}).get("remaining")
        if not starts.get("unlimited") and left_starts is not None and machines > left_starts:
            reasons.append(f"{machines} starts, but {left_starts} are left this {window}; more may fail or cost extra")
    return reasons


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
    run = [binary, "run", *shared, "--timeout", seconds]
    new = [binary, "new", *shared, "--no-snapshots", *(["--allow-from", "me"] if locked else []), "--ttl", seconds]
    return {
        "run": shlex.join(run) + " --push <dir> -- '<command>'",
        "new": shlex.join(new) + " --name cm-<task> --label cloud-machines=<task> --json",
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
            environments = {e["name"]: e for e in self.boat.json("env", "list").get("environments") or []}
            saved = self.boat.json("snapshots").get("named") or []
            limits = self.boat.json("limits")
            machines = self.boat.json("list", "--all").get("sandboxes") or []
        except BoatError as err:
            return self.result("blocked", f"boat refused a check: {err}")
        snapshots = [s["name"] for s in saved if s.get("status", "ready") == "ready"]

        env_name, env_problem = self.choose("environment", environments)
        snapshot, snap_problem = self.choose("snapshot", snapshots)
        self.note("environment", not env_problem, env_problem or env_name or "account default")
        self.note("snapshot", not snap_problem, snap_problem or snapshot or "none (plain image)")
        if env_problem or snap_problem:
            return self.result(
                "setup",
                f"Ask the user which environment and snapshot to use, then save them (step 5 of {SETUP_DOC}).",
                choices={"environments": sorted(environments) + ["none"], "snapshots": sorted(snapshots) + ["none"]},
            )

        size = args.type or self.config.get("boat", {}).get("type") or "default"
        sizes = {t["type"]: t for t in limits.get("machineTypes") or []}
        if sizes and not (sizes.get(size) or {}).get("available"):
            reason = (sizes.get(size) or {}).get("reason") or "unknown size"
            usable = ", ".join(t for t, info in sizes.items() if info.get("available"))
            return self.result("blocked", f"Machine size \"{size}\" is not available: {reason}. Usable: {usable}.")

        active = sum(1 for m in machines if m.get("state") not in NOT_RUNNING)
        usage = {"running_now": active, **usage_summary(limits)}
        if limits.get("canStart") is False:
            why = limits.get("blockedReason") or limits.get("startBlockedReason") or "no reason given"
            return self.result("blocked", f"boat will not start machines on this account: {why}.", usage=usage)

        allowed = {**DEFAULT_LIMITS, **self.config.get("limits", {})}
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

    config = commands.add_parser("config").add_subparsers(dest="action", required=True)
    config.add_parser("show")
    setter = config.add_parser("set", parents=[defaults])
    setter.add_argument("--max-machines", type=positive_int)
    setter.add_argument("--max-hours", type=positive_number)
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    code = 0
    try:
        if args.command == "preflight":
            binary = find_boat()
            out = Preflight(args, load_config(), Boat(binary) if binary else None).run()
            code = EXIT[out["status"]]
        elif args.action == "set":
            out = config_set(args)
        else:
            out = {"path": str(config_path()), "config": load_config(), "default_limits": DEFAULT_LIMITS}
    except (ConfigError, OSError) as err:
        out, code = {"status": "blocked", "next": str(err)}, EXIT["blocked"]
    print(json.dumps(out, indent=2))
    return code


if __name__ == "__main__":
    sys.exit(main())
