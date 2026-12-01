import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))
import tree  # noqa: E402


def sample():
    return {
        "topic": "Sample",
        "nodes": [
            {"id": "a", "title": "A", "state": "understood"},
            {"id": "b", "title": "B", "requires": ["a"]},
            {"id": "c", "title": "C", "requires": ["a", "b"]},
            {"id": "d", "title": "D </script><!-- x"},
        ],
    }


def run(*argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = tree.main(list(argv))
    return code, out.getvalue(), err.getvalue()


class ValidateTest(unittest.TestCase):
    def assertInvalid(self, data, fragment):
        with self.assertRaises(tree.TreeError) as ctx:
            tree.validate(data)
        self.assertIn(fragment, str(ctx.exception))

    def test_valid(self):
        tree.validate(sample())

    def test_unknown_prerequisite(self):
        d = sample()
        d["nodes"][1]["requires"] = ["zzz"]
        self.assertInvalid(d, "unknown id 'zzz'")

    def test_cycle(self):
        d = sample()
        d["nodes"][0]["requires"] = ["c"]
        self.assertInvalid(d, "prerequisite cycle")

    def test_duplicate_and_bad_state_reported_together(self):
        d = sample()
        d["nodes"][2]["id"] = "b"
        d["nodes"][3]["state"] = "mastered"
        with self.assertRaises(tree.TreeError) as ctx:
            tree.validate(d)
        self.assertIn("duplicate id 'b'", str(ctx.exception))
        self.assertIn("state 'mastered'", str(ctx.exception))

    def test_empty_nodes(self):
        self.assertInvalid({"topic": "x", "nodes": []}, "non-empty")


class StatusTest(unittest.TestCase):
    def test_locked_and_available(self):
        st = tree.statuses(sample())
        self.assertEqual(st, {"a": "understood", "b": "available", "c": "locked", "d": "available"})

    def test_layers(self):
        self.assertEqual(tree.layers(sample()), {"a": 0, "b": 1, "c": 2, "d": 0})

    def test_text_map(self):
        text = tree.text_map(sample())
        self.assertIn("1/4 done", text)
        self.assertIn("Available: B, D", text)


class CommandTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "sample"
        self.dir.mkdir()
        self.path = self.dir / "tree.json"
        self.path.write_text(json.dumps(sample()))
        self.old_home = os.environ.get("LEARN_HOME")
        os.environ["LEARN_HOME"] = self.tmp.name

    def tearDown(self):
        if self.old_home is None:
            os.environ.pop("LEARN_HOME", None)
        else:
            os.environ["LEARN_HOME"] = self.old_home
        self.tmp.cleanup()

    def test_render_writes_inert_html(self):
        code, out, _ = run("render", str(self.path))
        self.assertEqual(code, 0)
        page = (self.dir / "tree.html").read_text()
        self.assertNotIn("/*__TREE_DATA__*/null", page)
        # Only the template's own closing tag; the node title cannot end the script.
        self.assertEqual(page.count("</script>"), 1)
        self.assertIn("Map: ", out)

    def test_set_unlocks_and_records(self):
        code, out, _ = run("set", str(self.path), "b", "understood", "--note", "covered B",
                           "--misconception", "thought B was A")
        self.assertEqual(code, 0)
        self.assertIn("Unlocked: C", out)
        data = json.loads(self.path.read_text())
        b = data["nodes"][1]
        self.assertEqual(b["state"], "understood")
        self.assertEqual(b["notes"], ["covered B"])
        self.assertEqual(b["misconceptions"], ["thought B was A"])
        self.assertIn("updated", data)

    def test_set_unknown_id(self):
        code, _, err = run("set", str(self.path), "nope", "learning")
        self.assertEqual(code, 1)
        self.assertIn("no node with id 'nope'", err)

    def test_session_and_list(self):
        run("session", str(self.path), "did A")
        self.assertEqual(json.loads(self.path.read_text())["sessions"][0]["summary"], "did A")
        code, out, _ = run("list")
        self.assertEqual(code, 0)
        self.assertIn("sample", out)
        self.assertIn("1/4", out)

    def test_invalid_file_reports_error(self):
        self.path.write_text("{not json")
        code, _, err = run("render", str(self.path))
        self.assertEqual(code, 1)
        self.assertIn("invalid JSON", err)

    def test_path(self):
        code, out, _ = run("path", "postgres-internals")
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), str(Path(self.tmp.name) / "postgres-internals" / "tree.json"))
        self.assertEqual(run("path", "../x")[0], 1)


if __name__ == "__main__":
    unittest.main()
