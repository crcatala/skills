import os
import re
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
