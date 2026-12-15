#!/usr/bin/env python3
"""Skill-tree state for the `learn` skill: validate, update and draw it.

A tree lives in <LEARN_HOME>/<slug>/tree.json (LEARN_HOME defaults to ~/learning).
Every command that changes or reads a tree also rewrites tree.html next to it and
prints a short text map for the chat.

    tree.py render <tree.json>                     validate, write tree.html, print the map
    tree.py set <tree.json> <id> <state> [--note TEXT] [--misconception TEXT]
    tree.py session <tree.json> <summary>          append a dated session summary
    tree.py list                                   every tree under LEARN_HOME with progress
    tree.py path <slug>                            where a tree with this slug lives

Python 3.8+, standard library only.
"""

import argparse
import datetime as dt
import html
import json
import os
import sys
from pathlib import Path

STATES = ("new", "learning", "understood", "verified")
DONE = ("understood", "verified")
SCRIPT_DIR = Path(__file__).resolve().parent
TEMPLATE = SCRIPT_DIR / "template.html"
ICONS = {"locked": "🔒", "available": "◯", "learning": "◐", "understood": "●", "verified": "★"}


class TreeError(Exception):
    pass


def learn_home():
    return Path(os.environ.get("LEARN_HOME") or Path.home() / "learning").expanduser()


def today():
    return dt.date.today().isoformat()


def load(path):
    path = Path(path).expanduser()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise TreeError(f"{path}: not found")
    except json.JSONDecodeError as e:
        raise TreeError(f"{path}: invalid JSON at line {e.lineno} col {e.colno}: {e.msg}")
    validate(data)
    return data


def save(path, data):
    data["updated"] = today()
    validate(data)
    path = Path(path).expanduser()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def validate(data):
    """Raise TreeError naming every problem, so one fix pass is enough."""
    problems = []
    if not isinstance(data, dict):
        raise TreeError("tree must be a JSON object")
    for key in ("topic", "nodes"):
        if key not in data:
            problems.append(f"missing top-level '{key}'")
    nodes = data.get("nodes", [])
    if not isinstance(nodes, list) or not nodes:
        problems.append("'nodes' must be a non-empty list")
        raise TreeError("; ".join(problems))
    ids = set()
    for i, n in enumerate(nodes):
        where = f"nodes[{i}]"
        if not isinstance(n, dict):
            problems.append(f"{where} must be an object")
            continue
        nid = n.get("id")
        if not isinstance(nid, str) or not nid:
            problems.append(f"{where} needs a string 'id'")
            continue
        where = f"node '{nid}'"
        if nid in ids:
            problems.append(f"duplicate id '{nid}'")
        ids.add(nid)
        if not n.get("title"):
            problems.append(f"{where} needs a 'title'")
        state = n.get("state", "new")
        if state not in STATES:
            problems.append(f"{where} has state '{state}' (use one of {', '.join(STATES)})")
        req = n.get("requires", [])
        if not isinstance(req, list):
            problems.append(f"{where}: 'requires' must be a list of ids")
        for list_key in ("refs", "notes", "misconceptions"):
            if list_key in n and not isinstance(n[list_key], list):
                problems.append(f"{where}: '{list_key}' must be a list")
    for n in nodes:
        if not isinstance(n, dict) or not isinstance(n.get("requires", []), list):
            continue
        for r in n.get("requires", []):
            if r == n.get("id"):
                problems.append(f"node '{r}' requires itself")
            elif r not in ids:
                problems.append(f"node '{n.get('id')}' requires unknown id '{r}'")
    if not problems:
        cycle = find_cycle(nodes)
        if cycle:
            problems.append("prerequisite cycle: " + " -> ".join(cycle))
    if problems:
        raise TreeError("; ".join(problems))


def find_cycle(nodes):
    req = {n["id"]: list(n.get("requires", [])) for n in nodes}
    color = {k: 0 for k in req}  # 0 unvisited, 1 on stack, 2 done
    stack = []

    def visit(k):
        color[k] = 1
        stack.append(k)
        for r in req[k]:
            if color[r] == 1:
                return stack[stack.index(r):] + [r]
            if color[r] == 0:
                found = visit(r)
                if found:
                    return found
        stack.pop()
        color[k] = 2
        return None

    for k in req:
        if color[k] == 0:
            found = visit(k)
            if found:
                return found
    return None


def statuses(data):
    """Display status per node: stored state, or locked/available for 'new' nodes."""
    by_id = {n["id"]: n for n in data["nodes"]}
    out = {}
    for n in data["nodes"]:
        state = n.get("state", "new")
        if state != "new":
            out[n["id"]] = state
        elif all(by_id[r].get("state", "new") in DONE for r in n.get("requires", [])):
            out[n["id"]] = "available"
        else:
            out[n["id"]] = "locked"
    return out


def layers(data):
    """Depth of each node: 0 for roots, else 1 + deepest prerequisite."""
    req = {n["id"]: n.get("requires", []) for n in data["nodes"]}
    depth = {}

    def d(k):
        if k not in depth:
            depth[k] = 0 if not req[k] else 1 + max(d(r) for r in req[k])
        return depth[k]

    for k in req:
        d(k)
    return depth


def progress(data):
    st = statuses(data)
    total = len(st)
    done = sum(1 for s in st.values() if s in DONE)
    verified = sum(1 for s in st.values() if s == "verified")
    return done, verified, total


def bar(done, total, width=16):
    filled = round(width * done / total) if total else 0
    return "█" * filled + "░" * (width - filled)


def text_map(data, html_path=None):
    st = statuses(data)
    depth = layers(data)
    titles = {n["id"]: n["title"] for n in data["nodes"]}
    done, verified, total = progress(data)
    lines = [f"{data['topic']}  {bar(done, total)} {done}/{total} done ({verified} ★ verified)"]
    for level in range(max(depth.values()) + 1):
        row = [f"{ICONS[st[k]]} {titles[k]}" for k in titles if depth[k] == level]
        lines.append(f"  L{level}  " + " · ".join(row))
    learning = [titles[k] for k, s in st.items() if s == "learning"]
    available = [titles[k] for k, s in st.items() if s == "available"]
    if learning:
        lines.append("Learning now: " + ", ".join(learning))
    lines.append("Available: " + (", ".join(available) if available else "none"))
    if html_path:
        lines.append(f"Map: {html_path}")
    return "\n".join(lines)


def render_html(data):
    template = TEMPLATE.read_text(encoding="utf-8")
    payload = {
        "tree": data,
        "status": statuses(data),
        "depth": layers(data),
        "generated": dt.datetime.now().strftime("%Y-%m-%d %H:%M"),
    }
    # Keep the JSON inert inside <script>: no "</script>" or "<!--" can end or open anything.
    blob = json.dumps(payload, ensure_ascii=False).replace("<", "\\u003c")
    out = template.replace("/*__TREE_DATA__*/null", blob)
    return out.replace("__TITLE__", html.escape(data["topic"]) + " · skill tree")


def write_html(tree_path, data):
    out = Path(tree_path).expanduser().resolve().with_name("tree.html")
    out.write_text(render_html(data), encoding="utf-8")
    return out


def cmd_render(args):
    data = load(args.tree)
    out = write_html(args.tree, data)
    print(text_map(data, out))


def cmd_set(args):
    data = load(args.tree)
    node = next((n for n in data["nodes"] if n["id"] == args.id), None)
    if node is None:
        raise TreeError(f"no node with id '{args.id}' (ids: {', '.join(n['id'] for n in data['nodes'])})")
    node["state"] = args.state
    node["updated"] = today()
    if args.note:
        node.setdefault("notes", []).append(args.note)
    if args.misconception:
        node.setdefault("misconceptions", []).append(args.misconception)
    save(args.tree, data)
    newly = [n["title"] for n in data["nodes"]
             if statuses(data)[n["id"]] == "available" and args.id in n.get("requires", [])]
    out = write_html(args.tree, data)
    if newly:
        print("Unlocked: " + ", ".join(newly))
    print(text_map(data, out))


def cmd_session(args):
    data = load(args.tree)
    data.setdefault("sessions", []).append({"date": today(), "summary": args.summary})
    save(args.tree, data)
    out = write_html(args.tree, data)
    print(text_map(data, out))


def cmd_list(_args):
    home = learn_home()
    trees = sorted(home.glob("*/tree.json")) if home.is_dir() else []
    if not trees:
        print(f"No trees under {home}")
        return
    for p in trees:
        try:
            data = load(p)
        except TreeError as e:
            print(f"{p.parent.name}: invalid ({e})")
            continue
        done, verified, total = progress(data)
        print(f"{p.parent.name:<32} {bar(done, total, 10)} {done}/{total} ({verified} ★)  "
              f"updated {data.get('updated', '?')}  {p}")


def cmd_path(args):
    slug = args.slug.strip().lower()
    if not slug or "/" in slug or slug.startswith("."):
        raise TreeError(f"bad slug '{args.slug}' (use lowercase words joined by '-')")
    print(learn_home() / slug / "tree.json")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render", help="validate, write tree.html, print the map")
    r.add_argument("tree")
    r.set_defaults(fn=cmd_render)
    s = sub.add_parser("set", help="change one node's state")
    s.add_argument("tree")
    s.add_argument("id")
    s.add_argument("state", choices=STATES)
    s.add_argument("--note")
    s.add_argument("--misconception")
    s.set_defaults(fn=cmd_set)
    se = sub.add_parser("session", help="append a dated session summary")
    se.add_argument("tree")
    se.add_argument("summary")
    se.set_defaults(fn=cmd_session)
    sub.add_parser("list", help="list trees under LEARN_HOME").set_defaults(fn=cmd_list)
    pa = sub.add_parser("path", help="print where a tree with this slug lives")
    pa.add_argument("slug")
    pa.set_defaults(fn=cmd_path)
    args = p.parse_args(argv)
    try:
        args.fn(args)
    except TreeError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
