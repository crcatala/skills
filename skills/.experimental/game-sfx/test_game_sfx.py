import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "scripts" / "ensure_lumina_sfx.sh"

REQUIRED_STUDIO_FILES = (
    "SKILL.md",
    "LICENSE",
    "catalog.json",
    "scripts/choose.mjs",
    "scripts/search.mjs",
    "scripts/remix.mjs",
    "scripts/install-sfx.mjs",
)


def make_fake_node(bin_dir: Path, version: str) -> None:
    node = bin_dir / "node"
    node.write_text(f"#!/usr/bin/env bash\necho '{version}'\n", encoding="utf-8")
    node.chmod(node.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def make_fake_studio_repo(repo_dir: Path) -> str:
    subprocess.run(["git", "init", "-q", str(repo_dir)], check=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(repo_dir), "config", "user.name", "Test"], check=True)
    for rel in REQUIRED_STUDIO_FILES:
        path = repo_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"// stub {rel}\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo_dir), "add", "."], check=True)
    subprocess.run(["git", "-C", str(repo_dir), "commit", "-q", "-m", "stub studio"], check=True)
    return subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "HEAD"], text=True).strip()


def make_patched_script(tmp_dir: Path, commit_sha: str) -> Path:
    patched = tmp_dir / "ensure_lumina_sfx.sh"
    body = re.sub(
        r'^LUMINA_SFX_COMMIT="[0-9a-f]{40}"',
        f'LUMINA_SFX_COMMIT="{commit_sha}"',
        SCRIPT.read_text(encoding="utf-8"),
        count=1,
        flags=re.M,
    )
    patched.write_text(body, encoding="utf-8")
    patched.chmod(patched.stat().st_mode | stat.S_IXUSR)
    return patched


class PackagingTests(unittest.TestCase):
    def test_shell_script_parses_and_is_executable(self):
        self.assertTrue(os.access(SCRIPT, os.X_OK), "ensure_lumina_sfx.sh must be executable")
        result = subprocess.run(["bash", "-n", str(SCRIPT)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_pinned_version_and_commit_are_consistent_across_files(self):
        script_text = SCRIPT.read_text(encoding="utf-8")
        version_match = re.search(r'^LUMINA_SFX_VERSION="(v[\d.]+)"', script_text, re.M)
        commit_match = re.search(r'^LUMINA_SFX_COMMIT="([0-9a-f]{40})"', script_text, re.M)
        self.assertIsNotNone(version_match, "missing LUMINA_SFX_VERSION pin")
        self.assertIsNotNone(commit_match, "missing 40-char LUMINA_SFX_COMMIT pin")
        version = version_match.group(1)
        commit = commit_match.group(1)
        for doc_rel in ("SKILL.md", "references/install.md"):
            doc = (HERE / doc_rel).read_text(encoding="utf-8")
            self.assertIn(version, doc, f"{doc_rel} missing version pin {version}")
            self.assertIn(commit, doc, f"{doc_rel} missing commit pin {commit}")


class EnvAndCheckoutTests(unittest.TestCase):
    def _env_with_fake_node(self, tmp_dir: Path, node_version: str) -> dict[str, str]:
        fake_bin = tmp_dir / "bin"
        fake_bin.mkdir(exist_ok=True)
        make_fake_node(fake_bin, node_version)
        env = os.environ.copy()
        env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
        return env

    def test_check_only_reports_host_specs_and_accepts_node_22_20(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_DIR"] = str(tmp / "cache" / "lumina-sfx")
            res = subprocess.run(["bash", str(SCRIPT), "--check-only"], capture_output=True, text=True, env=env)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), "")
            self.assertIn("host=", res.stderr)
            self.assertIn("node=v22.20.0", res.stderr)
            self.assertFalse((tmp / "cache" / "lumina-sfx").exists())

    def test_check_only_notes_floor_between_22_12_and_22_20(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            env = self._env_with_fake_node(tmp, "v22.12.0")
            env["LUMINA_SFX_DIR"] = str(tmp / "cache" / "lumina-sfx")
            res = subprocess.run(["bash", str(SCRIPT), "--check-only"], capture_output=True, text=True, env=env)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("recommended upstream", res.stderr)

    def test_check_only_rejects_old_node(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            env = self._env_with_fake_node(tmp, "v20.11.0")
            env["LUMINA_SFX_DIR"] = str(tmp / "cache" / "lumina-sfx")
            res = subprocess.run(["bash", str(SCRIPT), "--check-only"], capture_output=True, text=True, env=env)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("Node.js >= 22.12 is required", res.stderr)

    def test_offline_clone_verifies_pin_is_idempotent_and_fails_closed_when_dirty(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            upstream = tmp / "upstream"
            pinned_sha = make_fake_studio_repo(upstream)
            script = make_patched_script(tmp, pinned_sha)

            target = tmp / "cache" / "lumina-sfx"
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_REPO"] = str(upstream)
            env["LUMINA_SFX_DIR"] = str(target)

            first = subprocess.run(["bash", str(script)], capture_output=True, text=True, env=env)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(first.stdout.strip(), str(target))
            self.assertTrue((target / "SKILL.md").is_file())

            # Second run is a verified no-op.
            second = subprocess.run(["bash", str(script)], capture_output=True, text=True, env=env)
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(second.stdout.strip(), str(target))
            self.assertIn("verified", second.stderr)

            # Local tampering must fail closed.
            (target / "SKILL.md").write_text("tampered\n", encoding="utf-8")
            dirty = subprocess.run(["bash", str(script)], capture_output=True, text=True, env=env)
            self.assertNotEqual(dirty.returncode, 0)
            self.assertIn("local modifications", dirty.stderr)

    def _installed_cache(self, tmp: Path):
        """Clone a fake pinned studio into a cache; return (script, env, target, upstream, sha)."""
        upstream = tmp / "upstream"
        pinned_sha = make_fake_studio_repo(upstream)
        script = make_patched_script(tmp, pinned_sha)
        target = tmp / "cache" / "lumina-sfx"
        env = self._env_with_fake_node(tmp, "v22.20.0")
        env["LUMINA_SFX_REPO"] = str(upstream)
        env["LUMINA_SFX_DIR"] = str(target)
        res = subprocess.run(["bash", str(script)], capture_output=True, text=True, env=env)
        self.assertEqual(res.returncode, 0, res.stderr)
        return script, env, target, upstream, pinned_sha

    def _run(self, script: Path, env: dict[str, str], *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(script), *args], capture_output=True, text=True, env=env)

    def test_rejects_extra_files_in_code_dirs(self):
        for rel in ("adapters/unity/Extra.cs", "recipes/new.ts", "scripts/extra.mjs", "engine/x.ts"):
            with self.subTest(rel=rel), tempfile.TemporaryDirectory() as td:
                script, env, target, _, _ = self._installed_cache(Path(td))
                extra = target / rel
                extra.parent.mkdir(parents=True, exist_ok=True)
                extra.write_text("// not reviewed\n", encoding="utf-8")
                res = self._run(script, env)
                self.assertNotEqual(res.returncode, 0)
                self.assertIn("not in the pinned commit", res.stderr)
                self.assertIn(rel, res.stderr)
                self.assertTrue(extra.exists(), "must not delete files it refuses")

    def test_rejects_gitignored_files_in_code_dirs(self):
        with tempfile.TemporaryDirectory() as td:
            script, env, target, _, _ = self._installed_cache(Path(td))
            (target / ".git" / "info" / "exclude").write_text("*.cs\n", encoding="utf-8")
            (target / "adapters").mkdir()
            (target / "adapters" / "Hidden.cs").write_text("// ignored\n", encoding="utf-8")
            res = self._run(script, env)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("adapters/Hidden.cs", res.stderr)

    def test_rejects_node_modules(self):
        with tempfile.TemporaryDirectory() as td:
            script, env, target, _, _ = self._installed_cache(Path(td))
            (target / ".git" / "info" / "exclude").write_text("node_modules\n", encoding="utf-8")
            (target / "node_modules" / "pkg").mkdir(parents=True)
            res = self._run(script, env)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("node_modules", res.stderr)

    def test_allows_upstream_output_outside_code_dirs(self):
        with tempfile.TemporaryDirectory() as td:
            script, env, target, _, _ = self._installed_cache(Path(td))
            (target / "qa" / "output").mkdir(parents=True)
            (target / "qa" / "output" / "report.json").write_text("{}\n", encoding="utf-8")
            res = self._run(script, env)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), str(target))

    def test_updates_cache_from_older_pin_in_place(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            _, env, target, upstream, old_sha = self._installed_cache(tmp)
            (upstream / "catalog.json").write_text("// v2\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(upstream), "commit", "-qam", "v2"], check=True)
            new_sha = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
            new_script = make_patched_script(tmp / "bin", new_sha)

            check = self._run(new_script, env, "--check-only")
            self.assertEqual(check.returncode, 0, check.stderr)
            self.assertIn("next run will update it", check.stderr)

            res = self._run(new_script, env)
            self.assertEqual(res.returncode, 0, res.stderr)
            head = subprocess.check_output(["git", "-C", str(target), "rev-parse", "HEAD"], text=True).strip()
            self.assertEqual(head, new_sha)
            self.assertNotEqual(head, old_sha)

    def test_refuses_unrelated_repo_on_another_commit(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            upstream = tmp / "upstream"
            pinned_sha = make_fake_studio_repo(upstream)
            script = make_patched_script(tmp, pinned_sha)
            unrelated = tmp / "my-game"
            make_fake_studio_repo(unrelated)
            # Same files, author and message as upstream: commits made in the
            # same second would share a SHA, so give this repo its own commit.
            (unrelated / "game.txt").write_text("my game\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(unrelated), "add", "game.txt"], check=True)
            subprocess.run(["git", "-C", str(unrelated), "commit", "-q", "-m", "my game"], check=True)
            unrelated_sha = subprocess.check_output(["git", "-C", str(unrelated), "rev-parse", "HEAD"], text=True).strip()
            self.assertNotEqual(unrelated_sha, pinned_sha)
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_REPO"] = str(upstream)
            env["LUMINA_SFX_DIR"] = str(unrelated)

            for args in (("--check-only",), ()):
                with self.subTest(args=args):
                    res = self._run(script, env, *args)
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("origin is not", res.stderr)
                    self.assertEqual(res.stdout.strip(), "")
            head = subprocess.check_output(["git", "-C", str(unrelated), "rev-parse", "HEAD"], text=True).strip()
            self.assertEqual(head, unrelated_sha, "must not move an unrelated repo")

    def test_refuses_non_git_directory(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            upstream = tmp / "upstream"
            script = make_patched_script(tmp, make_fake_studio_repo(upstream))
            target = tmp / "cache" / "lumina-sfx"
            target.mkdir(parents=True)
            (target / "keep.txt").write_text("mine\n", encoding="utf-8")
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_REPO"] = str(upstream)
            env["LUMINA_SFX_DIR"] = str(target)
            for args in (("--check-only",), ()):
                with self.subTest(args=args):
                    res = self._run(script, env, *args)
                    self.assertNotEqual(res.returncode, 0)
                    self.assertIn("is not a git checkout", res.stderr)
            self.assertEqual((target / "keep.txt").read_text(encoding="utf-8"), "mine\n")

    def test_check_only_reports_verified_and_broken_caches(self):
        with tempfile.TemporaryDirectory() as td:
            script, env, target, _, _ = self._installed_cache(Path(td))
            ok = self._run(script, env, "--check-only")
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn("pinned checkout verified", ok.stderr)

            (target / "SKILL.md").write_text("tampered\n", encoding="utf-8")
            bad = self._run(script, env, "--check-only")
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("local modifications", bad.stderr)
            self.assertNotIn("not yet installed", bad.stderr)

    def test_uses_cache_installed_by_concurrent_run(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            upstream = tmp / "upstream"
            script = make_patched_script(tmp, make_fake_studio_repo(upstream))
            target = tmp / "cache" / "lumina-sfx"
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_REPO"] = str(upstream)
            env["LUMINA_SFX_DIR"] = str(target)
            # A git wrapper that, right after this run checks out its staging
            # copy, installs a finished copy at the target as another run would.
            env["REAL_GIT"] = shutil.which("git")
            env["RACE_TARGET"] = str(target)
            shim = tmp / "bin" / "git"
            shim.write_text(
                '#!/usr/bin/env bash\n'
                '"$REAL_GIT" "$@" || exit $?\n'
                'dir=""; prev=""; is_checkout=0\n'
                'for a in "$@"; do\n'
                '  [ "$prev" = "-C" ] && dir="$a"\n'
                '  [ "$a" = "checkout" ] && is_checkout=1\n'
                '  prev="$a"\n'
                'done\n'
                'if [ "$is_checkout" = 1 ] && [ -n "$dir" ] && [ ! -e "$RACE_TARGET" ]; then\n'
                '  cp -a "$dir" "$RACE_TARGET"\n'
                'fi\n',
                encoding="utf-8",
            )
            shim.chmod(shim.stat().st_mode | stat.S_IXUSR)

            res = self._run(script, env)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), str(target))
            self.assertIn("another run installed", res.stderr)
            leftovers = [p.name for p in (tmp / "cache").iterdir() if p.name.startswith(".lumina-sfx-stage")]
            leftovers += [p.name for p in target.iterdir() if p.name.startswith(".lumina-sfx-stage")]
            self.assertEqual(leftovers, [])

    def test_fails_when_pinned_commit_does_not_exist_upstream(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            upstream = tmp / "upstream"
            make_fake_studio_repo(upstream)
            bad_sha = "0" * 40
            script = make_patched_script(tmp, bad_sha)

            target = tmp / "cache" / "lumina-sfx"
            env = self._env_with_fake_node(tmp, "v22.20.0")
            env["LUMINA_SFX_REPO"] = str(upstream)
            env["LUMINA_SFX_DIR"] = str(target)

            res = subprocess.run(["bash", str(script)], capture_output=True, text=True, env=env)
            self.assertNotEqual(res.returncode, 0)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
