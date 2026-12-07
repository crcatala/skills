#!/usr/bin/env python3
"""Per-direct-dependency weight from a lockfile, without installing or running anything.

For each direct dependency: role, locked version, source (registry, git, path, url),
transitive closure size, exclusive size (packages no other direct dependency pulls in),
and how many packages in its closure have install scripts when the lockfile records it.
Totals include the runtime closure: what a production install, or a user installing the
published package, gets.

Reads files only (never evaluates a Gemfile, setup.py or JS config). Standard library
only; Python 3.11+ (tomllib).

Usage:
  lockweight.py PATH [--workspace DIR] [--go-graph FILE] [--format md|json|osv] [--osv-chunk N]

PATH is a lockfile or a directory containing one. Supported: package-lock.json (v2/v3),
pnpm-lock.yaml (v9), yarn.lock (classic and Berry), bun.lock, uv.lock, poetry.lock,
Gemfile.lock, go.mod (with `go mod graph` output passed via --go-graph).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tomllib
from dataclasses import dataclass, field

LOCKFILES = [
    "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock",
    "uv.lock", "poetry.lock", "Gemfile.lock", "go.mod",
]
RUNTIME_ROLES = {"runtime", "optional", "peer"}


class LockError(Exception):
    pass


def _text(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read()


def _json(path: str):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _toml(path: str):
    with open(path, "rb") as f:
        return tomllib.load(f)


@dataclass
class Graph:
    kind: str
    packages: dict = field(default_factory=dict)  # id -> {"name","version","deps":[ids],"install":bool|None,"source":str}
    direct: list = field(default_factory=list)    # [{"name","role","id","source"}]
    notes: list = field(default_factory=list)

    def add(self, pid, name, version, deps=None, install=None, source="registry"):
        self.packages[pid] = {"name": name, "version": version, "deps": list(deps or []),
                              "install": install, "source": source}


# --------------------------------------------------------------------------- YAML subset

def _unquote(s: str) -> str:
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "'\"":
        inner = s[1:-1]
        return inner.replace("''", "'") if s[0] == "'" else inner.replace('\\"', '"')
    return s


def _split_top(s: str, sep: str = ","):
    parts, depth, quote, cur = [], 0, None, []
    for ch in s:
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in "'\"":
            quote = ch
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
        elif ch == sep and depth == 0:
            parts.append("".join(cur)); cur = []
            continue
        cur.append(ch)
    if "".join(cur).strip():
        parts.append("".join(cur))
    return parts


def _scalar(v: str):
    v = v.strip()
    if v.startswith("{") and v.endswith("}"):
        out = {}
        for part in _split_top(v[1:-1]):
            k, _, val = part.partition(":")
            out[_unquote(k)] = _scalar(val)
        return out
    if v.startswith("[") and v.endswith("]"):
        return [_scalar(p) for p in _split_top(v[1:-1])]
    if v in ("true", "false"):
        return v == "true"
    return _unquote(v)


def _split_key(text: str):
    """'key: value' / "'quoted key': value" -> (key, value or None)."""
    if text[0] in "'\"":
        q = text[0]; i = 1
        while i < len(text):
            if text[i] == q:
                if q == "'" and i + 1 < len(text) and text[i + 1] == "'":
                    i += 2; continue
                break
            i += 1
        key = _unquote(text[: i + 1]); rest = text[i + 1:].lstrip()
        if not rest.startswith(":"):
            raise LockError(f"cannot parse YAML key: {text[:60]}")
        rest = rest[1:].strip()
        return key, (rest if rest else None)
    # The key ends at the first colon followed by whitespace or end of line, so
    # unquoted keys holding URLs (pkg@https://host/x) stay whole.
    m = re.match(r"^(.+?):(?=\s|$)\s*(.*)$", text)
    if not m:
        raise LockError(f"cannot parse YAML line: {text[:60]}")
    return m.group(1).strip(), (m.group(2).strip() or None)


def parse_yaml_docs(text: str):
    """Minimal parser for machine-written lockfile YAML (pnpm v9, Yarn Berry)."""
    docs, lines = [], []
    for raw in text.splitlines():
        if raw.strip() == "---":
            if lines:
                docs.append(lines); lines = []
            continue
        lines.append(raw)
    if lines:
        docs.append(lines)
    return [d for d in (_parse_yaml_lines(ls) for ls in docs) if d]


def _parse_yaml_lines(lines):
    root: dict = {}
    stack = [(-1, root)]  # (indent, container)
    pending = None        # (indent, parent, key) awaiting a container
    for raw in lines:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        text = raw.strip()
        if pending and indent > pending[0]:
            _, parent, key = pending
            parent[key] = [] if text.startswith("- ") or text == "-" else {}
            stack.append((pending[0], parent[key]))
        pending = None
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        container = stack[-1][1]
        if text.startswith("- ") or text == "-":
            if isinstance(container, list):
                container.append(_scalar(text[2:]) if len(text) > 2 else None)
            continue
        if not isinstance(container, dict):
            continue
        key, value = _split_key(text)
        if value is None:
            container[key] = {}
            pending = (indent, container, key)
        else:
            container[key] = _scalar(value)
    return root


# --------------------------------------------------------------------------- npm

def _npm_source(entry: dict) -> str:
    if entry.get("link"):
        return "path"
    r = entry.get("resolved") or ""
    if r.startswith(("git+", "git:", "github:")) or "codeload.github.com" in r:
        return "git"
    if r.startswith("file:"):
        return "path"
    if r and "registry" not in r and not r.startswith("https://registry."):
        return "url"
    return "registry"


def parse_npm(path: str, workspace: str | None) -> Graph:
    data = _json(path)
    P = data.get("packages")
    if P is None:
        raise LockError("package-lock.json v1 (no 'packages' map) is not supported; regenerate with npm 7+")
    g = Graph("npm package-lock v%s" % data.get("lockfileVersion"))
    root_key = workspace.strip("/") if workspace else ""
    if root_key not in P:
        raise LockError(f"workspace '{workspace}' not in lockfile; workspaces: "
                        + ", ".join(k for k in P if k and not k.startswith("node_modules/") and "/node_modules/" not in k))

    def resolve(frm, name):
        d = frm
        while True:
            cand = f"{d}/node_modules/{name}" if d else f"node_modules/{name}"
            if cand in P:
                return cand
            if not d:
                return None
            i = d.rfind("/node_modules/")
            d = d[:i] if i >= 0 else ""

    def target(key):
        e = P.get(key, {})
        return e.get("resolved") if e.get("link") else key

    for key, e in P.items():
        real = target(key) if e.get("link") else key
        entry = P.get(real, e)
        deps = []
        for sect in ("dependencies", "optionalDependencies", "peerDependencies"):
            meta = entry.get("peerDependenciesMeta") or {}
            for n in entry.get(sect) or {}:
                if sect == "peerDependencies" and meta.get(n, {}).get("optional"):
                    continue
                r = resolve(real, n)
                if r:
                    deps.append(target(r) if P.get(r, {}).get("link") else r)
        name = entry.get("name") or key.rsplit("node_modules/", 1)[-1]
        src = "path" if (not key or "node_modules/" not in key) else _npm_source(e)
        g.add(key, name, entry.get("version", ""), deps, bool(entry.get("hasInstallScript")), src)
    root = P[root_key]
    for sect, role in (("dependencies", "runtime"), ("optionalDependencies", "optional"),
                       ("peerDependencies", "peer"), ("devDependencies", "dev")):
        for n in root.get(sect) or {}:
            r = resolve(root_key, n)
            if r:
                g.direct.append({"name": n, "role": role, "id": r, "source": _npm_source(P[r])})
            else:
                g.notes.append(f"{n} ({sect}) is declared but not in the lockfile")
    return g


# --------------------------------------------------------------------------- pnpm

def _pnpm_key(name, version):
    if version.startswith(("link:", "file:")):
        return None
    if version.startswith("npm:"):
        return version[4:]  # alias: npm:real@1.0.0
    head = version.split("(", 1)[0]
    if "@" in head[1:] and not head.startswith(("http", "git")):
        return version  # alias written as real@1.0.0
    return f"{name}@{version}"


def parse_pnpm(path: str, workspace: str | None) -> Graph:
    docs = parse_yaml_docs(_text(path))
    doc = next((d for d in reversed(docs) if "importers" in d), None)
    if doc is None:
        raise LockError("no 'importers' section found in pnpm-lock.yaml")
    ver = str(doc.get("lockfileVersion", ""))
    if not ver.startswith("9"):
        raise LockError(f"pnpm lockfile v{ver} is not supported (v9 only)")
    g = Graph(f"pnpm-lock v{ver}")
    pkgs = doc.get("packages") or {}
    snaps = doc.get("snapshots") or {}

    def base(k):
        i = k.find("(", 1)
        return k[:i] if i > 0 else k

    def source(k):
        res = (pkgs.get(base(k)) or {}).get("resolution") or {}
        if isinstance(res, dict):
            if res.get("type") == "git" or "commit" in res:
                return "git"
            if res.get("tarball"):
                return "url"
            if res.get("directory"):
                return "path"
        return "registry"

    for k, s in snaps.items():
        s = s or {}
        deps = []
        for sect in ("dependencies", "optionalDependencies"):
            for n, v in (s.get(sect) or {}).items():
                ck = _pnpm_key(n, str(v))
                if ck:
                    deps.append(ck)
        name, _, version = base(k)[1:].partition("@")
        name = base(k)[0] + name
        p = pkgs.get(base(k)) or {}
        install = p.get("requiresBuild") if "requiresBuild" in p else None
        g.add(k, name, version, deps, install, source(k))
    imp_key = (workspace or ".").strip("/") or "."
    imp = (doc.get("importers") or {}).get(imp_key)
    if imp is None:
        raise LockError(f"importer '{imp_key}' not found; importers: " + ", ".join(doc.get("importers") or {}))
    for sect, role in (("dependencies", "runtime"), ("optionalDependencies", "optional"),
                       ("devDependencies", "dev")):
        for n, d in (imp.get(sect) or {}).items():
            v = str(d.get("version") if isinstance(d, dict) else d)
            k = _pnpm_key(n, v)
            if k is None:
                g.direct.append({"name": n, "role": role, "id": None, "source": "path"})
            elif k in g.packages:
                g.direct.append({"name": n, "role": role, "id": k, "source": g.packages[k]["source"]})
            else:
                g.notes.append(f"{n}: snapshot {k} not found")
    if all(p["install"] is None for p in g.packages.values()):
        g.notes.append("pnpm v9 lockfiles do not record install scripts; check allowBuilds/onlyBuiltDependencies")
    return g


# --------------------------------------------------------------------------- yarn

def _manifest_roles(pkg_json: str):
    roles = {}
    try:
        m = _json(pkg_json)
    except OSError:
        return roles
    for sect, role in (("devDependencies", "dev"), ("peerDependencies", "peer"),
                       ("optionalDependencies", "optional"), ("dependencies", "runtime")):
        for n in m.get(sect) or {}:
            roles[n] = role
    return roles


def _yarn_name(desc: str) -> str:
    return desc[: desc.index("@", 1)] if "@" in desc[1:] else desc


def parse_yarn(path: str, workspace: str | None) -> Graph:
    text = _text(path)
    pkg_dir = os.path.join(os.path.dirname(path), workspace or "")
    roles = _manifest_roles(os.path.join(pkg_dir, "package.json"))
    if "__metadata:" in text:
        return _parse_yarn_berry(text, roles, workspace)
    g = Graph("yarn.lock v1")
    by_desc, entries = {}, []
    cur = None
    for raw in text.splitlines():
        if not raw.strip() or raw.startswith("#"):
            continue
        if not raw.startswith(" "):
            descs = [_unquote(d) for d in raw.rstrip(":").split(", ")]
            cur = {"descs": descs, "version": "", "deps": [], "resolved": ""}
            entries.append(cur); section = None
            for d in descs:
                by_desc[d] = cur
            continue
        line = raw.strip()
        if raw.startswith("    ") and section in ("dependencies", "optionalDependencies"):
            n, _, rng = line.partition(" ")
            cur["deps"].append(f"{_unquote(n)}@{_unquote(rng)}")
        elif line.endswith(":"):
            section = line[:-1]
        else:
            section = None
            k, _, v = line.partition(" ")
            if k in ("version", "resolved"):
                cur[k] = _unquote(v)
    ids = {id(e): f"{_yarn_name(e['descs'][0])}@{e['version']}" for e in entries}
    for e in entries:
        deps = [ids[id(by_desc[d])] for d in e["deps"] if d in by_desc]
        r = e["resolved"]
        src = "git" if ("codeload" in r or r.startswith("git")) else ("url" if r and "registry" not in r else "registry")
        g.add(ids[id(e)], _yarn_name(e["descs"][0]), e["version"], deps, None, src)
    try:
        m = _json(os.path.join(pkg_dir, "package.json"))
    except OSError:
        raise LockError("yarn.lock v1 needs the package.json next to it to know direct dependencies")
    for sect in ("dependencies", "optionalDependencies", "peerDependencies", "devDependencies"):
        for n, rng in (m.get(sect) or {}).items():
            e = by_desc.get(f"{n}@{rng}")
            if e:
                pid = ids[id(e)]
                g.direct.append({"name": n, "role": roles.get(n, "runtime"), "id": pid, "source": g.packages[pid]["source"]})
            else:
                g.notes.append(f"{n}@{rng} not found in yarn.lock")
    g.notes.append("yarn.lock does not record install scripts")
    return g


def _parse_yarn_berry(text, roles, workspace):
    doc = parse_yaml_docs(text)[0]
    g = Graph("yarn.lock (Berry)")
    by_desc = {}
    for key, e in doc.items():
        if key == "__metadata" or not isinstance(e, dict):
            continue
        for d in key.split(", "):
            by_desc[d.strip()] = e
    for key, e in doc.items():
        if key == "__metadata" or not isinstance(e, dict):
            continue
        res = e.get("resolution", key.split(", ")[0])
        deps = []
        for sect in ("dependencies", "optionalDependencies"):
            for n, rng in (e.get(sect) or {}).items():
                rng = str(rng)
                desc = f"{n}@{rng}" if ":" in rng else f"{n}@npm:{rng}"
                t = by_desc.get(desc)
                if t:
                    deps.append(t.get("resolution"))
        src = "path" if "@workspace:" in res or "@link:" in res or "@portal:" in res else (
            "git" if ("@git" in res or "github" in res or "#commit" in res) else "registry")
        g.add(res, _yarn_name(res), str(e.get("version", "")), deps, None, src)
    ws = f"@workspace:{workspace or '.'}"
    root = next((e for k, e in doc.items() if isinstance(e, dict) and str(e.get("resolution", "")).endswith(ws)), None)
    if root is None:
        raise LockError(f"workspace entry '{ws}' not found in yarn.lock")
    for n, rng in (root.get("dependencies") or {}).items():
        rng = str(rng)
        t = by_desc.get(f"{n}@{rng}" if ":" in rng else f"{n}@npm:{rng}")
        if t:
            pid = t.get("resolution")
            g.direct.append({"name": n, "role": roles.get(n, "runtime"), "id": pid, "source": g.packages[pid]["source"]})
    g.notes.append("yarn.lock does not record install scripts")
    return g


# --------------------------------------------------------------------------- bun

def parse_bun(path: str, workspace: str | None) -> Graph:
    text = _text(path)
    text = re.sub(r",(\s*[}\]])", r"\1", text)  # JSONC trailing commas
    data = json.loads(text)
    g = Graph(f"bun.lock v{data.get('lockfileVersion')}")
    P = data.get("packages") or {}

    def resolve(parent, name):
        p = parent
        while p:
            if f"{p}/{name}" in P:
                return f"{p}/{name}"
            p = p.rsplit("/", 1)[0] if "/" in p else ""
            if p.startswith("@") and "/" not in p:
                p = ""
        return name if name in P else None

    for key, arr in P.items():
        ident = arr[0]
        name = _yarn_name(ident)
        version = ident[len(name) + 1:]
        meta = next((x for x in arr[1:] if isinstance(x, dict)), {})
        deps = []
        for sect in ("dependencies", "optionalDependencies"):
            for n in meta.get(sect) or {}:
                r = resolve(key, n)
                if r:
                    deps.append(r)
        src = "git" if ("github:" in version or "git+" in version) else (
            "path" if version.startswith(("workspace:", "link:", "file:")) else "registry")
        g.add(key, name, version, deps, None, src)
    wss = data.get("workspaces") or {}
    ws = wss.get(workspace or "")
    if ws is None:
        raise LockError("workspace not found in bun.lock; workspaces: " + ", ".join(repr(k) for k in wss))
    for sect, role in (("dependencies", "runtime"), ("optionalDependencies", "optional"),
                       ("peerDependencies", "peer"), ("devDependencies", "dev")):
        for n in ws.get(sect) or {}:
            r = resolve("", n)
            if r:
                g.direct.append({"name": n, "role": role, "id": r, "source": g.packages[r]["source"]})
    g.notes.append("bun.lock does not record install scripts; check trustedDependencies")
    return g


# --------------------------------------------------------------------------- Python

def _norm(n: str) -> str:
    return re.sub(r"[-_.]+", "-", n).lower()


def _py_source(src: dict) -> str:
    if not src:
        return "registry"
    if "git" in src:
        return "git"
    if any(k in src for k in ("path", "editable", "virtual", "directory")):
        return "path"
    if "url" in src:
        return "url"
    return "registry"


def parse_uv(path: str, workspace: str | None) -> Graph:
    lock = _toml(path)
    g = Graph(f"uv.lock v{lock.get('version')}")
    by_name: dict = {}
    for p in lock.get("package", []):
        by_name.setdefault(p["name"], []).append(p)

    def pid(p):
        return f"{p['name']}@{p.get('version', '')}"

    def ref(d):
        cands = by_name.get(d["name"], [])
        if "version" in d:
            cands = [c for c in cands if c.get("version") == d["version"]] or cands
        return pid(cands[0]) if cands else None

    for p in lock.get("package", []):
        deps = list(p.get("dependencies", []))
        ids = []  # an edge that requests extras also pulls in those extras' dependencies
        for d in deps:
            r = ref(d)
            if r:
                ids.append(r)
            for ex in d.get("extra", []):
                for c in by_name.get(d["name"], []):
                    for dd in (c.get("optional-dependencies") or {}).get(ex, []):
                        rr = ref(dd)
                        if rr:
                            ids.append(rr)
        install = bool(p.get("sdist")) and not p.get("wheels") and _py_source(p.get("source", {})) == "registry"
        g.add(pid(p), p["name"], p.get("version", ""), ids, install, _py_source(p.get("source", {})))
    roots = [p for p in lock.get("package", []) if any(k in (p.get("source") or {}) for k in ("editable", "virtual"))
             and (p["source"].get("editable") or p["source"].get("virtual")) in (".", workspace or ".")]
    if workspace:
        roots = [p for p in lock.get("package", []) if _norm(p["name"]) == _norm(workspace)] or roots
    if not roots:
        raise LockError("could not find the project's own package in uv.lock (editable/virtual '.'); pass --workspace NAME")
    root = roots[0]

    def direct(d, role):
        rid = ref(d)
        if rid and d.get("extra"):
            # Requested extras pull in more packages: model them as a synthetic node.
            extra_ids = [ref(dd) for c in by_name.get(d["name"], [])
                         for ex in d["extra"] for dd in (c.get("optional-dependencies") or {}).get(ex, [])]
            node = f"{rid}[{','.join(d['extra'])}]"
            pk = g.packages[rid]
            g.add(node, pk["name"], pk["version"], [rid] + [x for x in extra_ids if x], pk["install"], pk["source"])
            rid = node
        g.direct.append({"name": d["name"], "role": role, "id": rid,
                         "source": g.packages.get(rid, {}).get("source", "?")})

    for d in root.get("dependencies", []):
        direct(d, "runtime")
    for ex, ds in (root.get("optional-dependencies") or {}).items():
        for d in ds:
            direct(d, f"extra:{ex}")
    for grp, ds in (root.get("dev-dependencies") or {}).items():
        for d in ds:
            direct(d, "dev" if grp == "dev" else f"group:{grp}")
    g.notes.append("install scripts = packages with only an sdist (built from source at install time); environment markers are not evaluated, so platform-only packages count")
    return g


def parse_poetry(path: str, workspace: str | None) -> Graph:
    lock = _toml(path)
    g = Graph(f"poetry.lock v{(lock.get('metadata') or {}).get('lock-version', '?')}")
    names = {_norm(p["name"]): p for p in lock.get("package", [])}
    for p in lock.get("package", []):
        deps = [_norm(n) for n in (p.get("dependencies") or {}) if _norm(n) in names]
        src = p.get("source") or {}
        stype = {"git": "git", "directory": "path", "file": "path", "url": "url"}.get(src.get("type"), "registry")
        install = bool(p.get("files")) and all(f["file"].endswith((".tar.gz", ".zip")) for f in p["files"])
        g.add(_norm(p["name"]), p["name"], p.get("version", ""), deps, install, stype)
    pyproject = os.path.join(os.path.dirname(path), workspace or "", "pyproject.toml")
    try:
        pp = _toml(pyproject)
    except OSError:
        raise LockError("poetry.lock needs pyproject.toml next to it to know direct dependencies")

    def add(name, role):
        n = _norm(re.split(r"[\s\[<>=!~;(]", name.strip(), maxsplit=1)[0])
        if n == "python":
            return
        if n in names:
            g.direct.append({"name": names[n]["name"], "role": role, "id": n, "source": g.packages[n]["source"]})
        else:
            g.notes.append(f"{name} ({role}) not in poetry.lock")

    proj = pp.get("project") or {}
    for spec in proj.get("dependencies") or []:
        add(spec, "runtime")
    for ex, specs in (proj.get("optional-dependencies") or {}).items():
        for spec in specs:
            add(spec, f"extra:{ex}")
    tp = (pp.get("tool") or {}).get("poetry") or {}
    for n in tp.get("dependencies") or {}:
        if not proj.get("dependencies"):
            add(n, "runtime")
    for grp, gd in (tp.get("group") or {}).items():
        for n in gd.get("dependencies") or {}:
            add(n, "dev" if grp == "dev" else f"group:{grp}")
    for n in tp.get("dev-dependencies") or {}:
        add(n, "dev")
    for grp, specs in (pp.get("dependency-groups") or {}).items():
        for spec in specs:
            if isinstance(spec, str):
                add(spec, "dev" if grp == "dev" else f"group:{grp}")
    g.notes.append("install scripts = packages with only an sdist (built from source at install time); environment markers are not evaluated, so platform-only packages count")
    return g


# --------------------------------------------------------------------------- Bundler

def _symbols(text: str):
    return [t.strip().lstrip(":").strip("'\"") for t in text.split(",")
            if t.strip() and ":" not in t.strip()[1:] and "=>" not in t]


def _gemfile_groups(gemfile: str):
    """Text-only scan of a Gemfile for each gem's groups. Never evaluates Ruby."""
    groups, stack = {}, []
    try:
        lines = _text(gemfile).splitlines()
    except OSError:
        return groups
    for raw in lines:
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        m = re.match(r"^group\s+(.+?)\s+do(\s*\|.*\|)?$", line)
        if m:
            stack.append(_symbols(m.group(1)))
            continue
        if re.search(r"\bdo(\s*\|.*\|)?$", line) or re.match(r"^(if|unless|case|begin)\b", line):
            stack.append([])
            continue
        if line == "end":
            if stack:
                stack.pop()
            continue
        m = re.match(r"""^gem\s+['"]([^'"]+)['"](.*)$""", line)
        if m:
            name, rest = m.group(1), m.group(2)
            gs = [g for frame in stack for g in frame]
            mm = re.search(r"\bgroups?:\s*(\[[^\]]*\]|:\w+)", rest) or re.search(r":groups?\s*=>\s*(\[[^\]]*\]|:\w+)", rest)
            if mm:
                gs += _symbols(mm.group(1).strip("[]"))
            groups[name] = gs or ["default"]
    return groups


def parse_gemfile_lock(path: str, workspace: str | None) -> Graph:
    g = Graph("Gemfile.lock")
    sect, cur, src_kind, git_branch = None, None, None, None
    top = []
    deps: dict = {}
    srcs: dict = {}
    for raw in _text(path).splitlines():
        if re.match(r"^[A-Z]", raw):
            sect = raw.strip(); cur = None
            src_kind = {"GEM": "registry", "GIT": "git", "PATH": "path"}.get(sect)
            git_branch = None
            continue
        m4 = re.match(r"^    (\S+) \(([^)]*)\)$", raw)
        m6 = re.match(r"^      (\S+)", raw)
        m2 = re.match(r"^  (\S+)", raw)
        if src_kind and raw.startswith("  branch:"):
            git_branch = raw.split(":", 1)[1].strip()
        if src_kind and m4:
            cur = m4.group(1)
            ver = m4.group(2).split("-", 1)[0] if re.match(r"^\d", m4.group(2)) else m4.group(2)
            if cur not in deps:
                deps[cur] = set()
                srcs[cur] = (src_kind + (f" (branch {git_branch})" if git_branch and src_kind == "git" else ""), ver)
        elif src_kind and m6 and cur:
            deps[cur].add(m6.group(1))
        elif sect == "DEPENDENCIES" and m2:
            top.append(m2.group(1).rstrip("!"))
    for n, ds in deps.items():
        g.add(n, n, srcs[n][1], [d for d in ds if d in deps], None, srcs[n][0])
    groups = _gemfile_groups(os.path.join(os.path.dirname(path), "Gemfile"))
    for n in top:
        gs = groups.get(n, ["default"])
        role = "runtime" if "default" in gs or not gs else ("dev" if set(gs) <= {"development", "test"} else "group:" + "+".join(gs))
        if n in deps:
            g.direct.append({"name": n, "role": role, "id": n, "source": g.packages[n]["source"]})
        else:
            g.notes.append(f"{n} is in DEPENDENCIES but has no spec (platform-specific?)")
    if not groups:
        g.notes.append("no Gemfile next to Gemfile.lock: all gems reported as runtime")
    g.notes.append("Gemfile.lock does not record native extensions")
    return g


# --------------------------------------------------------------------------- Go

def parse_go(path: str, workspace: str | None, graph_file: str | None) -> Graph:
    g = Graph("go.mod + go mod graph")
    text = _text(path)
    main = re.search(r"^module\s+(\S+)", text, re.M)
    main = main.group(1) if main else ""
    reqs, in_block = [], False
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("require ("):
            in_block = True; continue
        if in_block and line == ")":
            in_block = False; continue
        m = re.match(r"^(?:require\s+)?(\S+)\s+(v\S+)(.*)$", line) if (in_block or line.startswith("require ")) else None
        if m:
            reqs.append((m.group(1), m.group(2), "indirect" in m.group(3)))
    tools = set(re.findall(r"^tool\s+(\S+)", text, re.M))
    if not graph_file:
        raise LockError("Go needs the module graph: run `go mod graph > <run-dir>/go-graph.txt` and pass --go-graph")
    edges: dict = {}
    for raw in _text(graph_file).splitlines():
        parts = raw.split()
        if len(parts) != 2:
            continue
        a, b = (p.split("@")[0] for p in parts)
        edges.setdefault(a, set()).add(b)
    selected = {m: v for m, v, _ in reqs}
    for m in set(edges) | {b for bs in edges.values() for b in bs}:
        if m != main:
            g.add(m, m, selected.get(m, ""), sorted(edges.get(m, ())), False, "registry")
    for m, v, indirect in reqs:
        if not indirect:
            role = "dev" if any(t == m or t.startswith(m + "/") for t in tools) else "runtime"
            g.packages.setdefault(m, {"name": m, "version": v, "deps": [], "install": False, "source": "registry"})
            g.direct.append({"name": m, "role": role, "id": m, "source": "registry"})
    g.notes.append("Go closure is module-level and includes every version the graph mentions, so it overstates what is built")
    return g


# --------------------------------------------------------------------------- analysis

def _distinct(g: Graph, ids) -> set:
    """name@version pairs, so synthetic and peer-variant nodes are not double counted."""
    return {g.packages[p]["name"] + "@" + g.packages[p]["version"] for p in ids if p in g.packages}


def _osv_ecosystem(kind: str) -> str:
    k = kind.lower()
    if k.startswith(("npm ", "pnpm-", "yarn.lock", "bun.lock")):
        return "npm"
    if k.startswith(("uv.lock", "poetry.lock")):
        return "PyPI"
    if k.startswith("gemfile.lock"):
        return "RubyGems"
    if k.startswith("go.mod"):
        return "Go"
    return ""


def osv_queries(g: Graph, *, scoped: bool = False) -> tuple[dict, int]:
    """Build an OSV /v1/querybatch payload for queryable packages in the lockfile.

    When `scoped` is False (whole-lockfile scan), inspects every package in `g.packages`
    so monorepo workspaces are included even when the root importer has no dependencies.
    When `scoped` is True (explicit `--workspace`), walks only packages reachable from
    `g.direct`. Skips local (`path`) and `git` sources; retains `url` sources so private
    registry mirrors (Artifactory, GitHub Packages, etc.) are still scanned.
    """
    eco = _osv_ecosystem(g.kind)
    if scoped:
        pids: set = set()
        stack = [d["id"] for d in g.direct if d.get("id") is not None]
        while stack:
            pid = stack.pop()
            if pid in pids:
                continue
            pids.add(pid)
            stack.extend(g.packages.get(pid, {}).get("deps", []))
        pkg_iter = (g.packages[pid] for pid in pids if pid in g.packages)
    else:
        pkg_iter = g.packages.values()

    seen: set[tuple[str, str]] = set()
    skipped_seen: set[tuple[str, str]] = set()
    queries = []
    for pkg in pkg_iter:
        src = (pkg.get("source") or "registry").strip()
        name = (pkg.get("name") or "").strip()
        version = (pkg.get("version") or "").strip()
        if src == "path":
            continue
        if src == "git" or src.startswith("git ") or not name or not version:
            if name:
                skipped_seen.add((name, src))
            continue
        if eco == "Go" and version.startswith("v"):
            version = version[1:]
        key = (name, version)
        if key in seen:
            continue
        seen.add(key)
        entry = {"package": {"name": name}, "version": version}
        if eco:
            entry["package"]["ecosystem"] = eco
        queries.append(entry)
    queries.sort(key=lambda q: (q["package"]["name"], q["version"]))
    return {"queries": queries}, len(skipped_seen)


def analyze(g: Graph) -> dict:
    memo: dict = {}

    def closure(pid):
        if pid is None:
            return frozenset()
        if pid in memo:
            return memo[pid]
        seen, stack = set(), [pid]
        while stack:
            c = stack.pop()
            if c in seen:
                continue
            seen.add(c)
            stack.extend(g.packages.get(c, {}).get("deps", []))
        memo[pid] = frozenset(seen)
        return memo[pid]

    cls = [closure(d["id"]) for d in g.direct]
    everything = frozenset().union(*cls) if cls else frozenset()
    runtime = frozenset().union(*(c for d, c in zip(g.direct, cls) if d["role"] in RUNTIME_ROLES)) if cls else frozenset()
    runtime_total = len(_distinct(g, runtime))
    rows = []
    for i, (d, c) in enumerate(zip(g.direct, cls)):
        others = frozenset().union(*(x for j, x in enumerate(cls) if j != i)) if len(cls) > 1 else frozenset()
        excl = c - others
        if d["role"] in RUNTIME_ROLES:
            other_rt = frozenset().union(
                *(x for j, (od, x) in enumerate(zip(g.direct, cls)) if j != i and od["role"] in RUNTIME_ROLES)
            )
            runtime_delta = len(_distinct(g, other_rt)) - runtime_total
        else:
            runtime_delta = 0
        inst = [g.packages[p]["install"] for p in c if p in g.packages]
        rows.append({
            "name": d["name"], "role": d["role"],
            "version": g.packages.get(d["id"], {}).get("version", "") if d["id"] else "",
            "source": d["source"],
            "closure": len({g.packages[p]["name"] + "@" + g.packages[p]["version"] for p in c if p in g.packages}) - 1 if c else 0,
            "exclusive": len({g.packages[p]["name"] for p in excl if p in g.packages} - {d["name"]}),
            "runtime_delta": runtime_delta,
            "install_scripts": (sum(1 for x in inst if x) if any(x is not None for x in inst) else None),
        })
    rows.sort(key=lambda r: (-r["closure"], r["name"]))
    return {
        "lockfile": g.kind,
        "packages_in_tree": len(_distinct(g, everything)),
        "runtime_closure": runtime_total,
        "direct": len(g.direct),
        "rows": rows,
        "notes": g.notes,
    }


def to_markdown(r: dict, path: str) -> str:
    out = [f"Lockfile: {path} ({r['lockfile']})",
           f"Direct dependencies: {r['direct']} · packages in tree: {r['packages_in_tree']} · "
           f"runtime closure (production install / published package): {r['runtime_closure']}",
           "",
           "| Package | Role | Version | Source | Closure | Exclusive | Runtime Δ | Install scripts |",
           "|---|---|---|---|---|---|---|---|"]
    for x in r["rows"]:
        inst = "?" if x["install_scripts"] is None else str(x["install_scripts"])
        out.append(
            f"| {x['name']} | {x['role']} | {x['version']} | {x['source']} | {x['closure']} | {x['exclusive']} | {x['runtime_delta']} | {inst} |"
        )
    if r["notes"]:
        out += ["", "Notes:"] + [f"- {n}" for n in r["notes"]]
    out += ["", "Closure: packages this dependency pulls in. Exclusive: of those, packages no other direct "
                "dependency pulls in (what removing it would drop from the repo tree). Runtime Δ: change to "
                "the published runtime closure (including the package itself) if this dependency is removed."]
    return "\n".join(out)


def load(path: str, workspace: str | None = None, go_graph: str | None = None) -> Graph:
    if os.path.isdir(path):
        found = [f for f in LOCKFILES if os.path.exists(os.path.join(path, f))]
        if not found:
            raise LockError(f"no supported lockfile in {path} (looked for {', '.join(LOCKFILES)})")
        if len(found) > 1:
            print(f"lockweight: several lockfiles found ({', '.join(found)}); using {found[0]}", file=sys.stderr)
        path = os.path.join(path, found[0])
    base = os.path.basename(path)
    parsers = {
        "package-lock.json": parse_npm, "npm-shrinkwrap.json": parse_npm,
        "pnpm-lock.yaml": parse_pnpm, "yarn.lock": parse_yarn, "bun.lock": parse_bun,
        "uv.lock": parse_uv, "poetry.lock": parse_poetry, "Gemfile.lock": parse_gemfile_lock,
        "gems.locked": parse_gemfile_lock,
    }
    if base == "go.mod":
        return parse_go(path, workspace, go_graph)
    if base == "bun.lockb":
        raise LockError("bun.lockb is binary; run `bun install --save-text-lockfile` to produce bun.lock")
    if base not in parsers:
        raise LockError(f"unsupported lockfile: {base}")
    return parsers[base](path, workspace)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("path", help="lockfile, or a directory containing one")
    ap.add_argument("--workspace", help="workspace/importer path (npm, pnpm, yarn, bun) or project name (uv)")
    ap.add_argument("--go-graph", help="file with `go mod graph` output (Go only)")
    ap.add_argument("--format", choices=("md", "json", "osv"), default="md")
    ap.add_argument("--osv-chunk", type=int, default=0,
                    help="with --format osv, emit one compact JSON batch per line of at most N queries (e.g. 1000)")
    a = ap.parse_args(argv)
    if a.osv_chunk < 0:
        print("lockweight: --osv-chunk must be a positive integer", file=sys.stderr)
        return 2
    try:
        g = load(a.path, a.workspace, a.go_graph)
        if a.format == "osv":
            payload, skipped = osv_queries(g, scoped=bool(a.workspace))
            if skipped:
                print(f"lockweight: skipped {skipped} git/unversioned package(s) from OSV querybatch", file=sys.stderr)
            qs = payload["queries"]
            if a.osv_chunk:
                for i in range(0, len(qs), a.osv_chunk):
                    print(json.dumps({"queries": qs[i:i + a.osv_chunk]}))
            else:
                if len(qs) > 1000:
                    print(
                        f"lockweight: {len(qs)} queries exceed OSV's 1,000-query batch limit; pass --osv-chunk 1000",
                        file=sys.stderr,
                    )
                print(json.dumps(payload))
            return 0
        r = analyze(g)
    except (LockError, OSError, ValueError, KeyError) as e:
        print(f"lockweight: {e}", file=sys.stderr)
        return 2
    print(json.dumps(r, indent=2) if a.format == "json" else to_markdown(r, a.path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
