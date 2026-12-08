import contextlib
import io
import json
import os
import sys
import tempfile
import textwrap
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "scripts"))

import lockweight  # noqa: E402


def write(dir_, name, text):
    path = os.path.join(dir_, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(textwrap.dedent(text).lstrip("\n") if isinstance(text, str) else json.dumps(text))
    return path


def rows(report):
    return {r["name"]: r for r in report["rows"]}


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def run_on(self, path, **kw):
        return lockweight.analyze(lockweight.load(path, **kw))


class YamlSubsetTests(unittest.TestCase):
    def test_quoted_keys_flow_maps_lists_and_documents(self):
        docs = lockweight.parse_yaml_docs(textwrap.dedent("""
            ---
            first: 1
            ---
            lockfileVersion: '9.0'
            packages:
              '@scope/a@1.0.0':
                resolution: {integrity: sha512-x==, tarball: https://example.com/a.tgz}
                cpu: [x64, arm64]
              b@https://codeload.github.com/o/b/tar.gz/abc:
                resolution: {commit: abc, repo: https://github.com/o/b, type: git}
              c@1.0.0:
                list:
                  - one
                  - 'two'
        """))
        self.assertEqual(len(docs), 2)
        pk = docs[1]["packages"]
        self.assertEqual(pk["@scope/a@1.0.0"]["resolution"]["tarball"], "https://example.com/a.tgz")
        self.assertEqual(pk["@scope/a@1.0.0"]["cpu"], ["x64", "arm64"])
        self.assertEqual(pk["b@https://codeload.github.com/o/b/tar.gz/abc"]["resolution"]["type"], "git")
        self.assertEqual(pk["c@1.0.0"]["list"], ["one", "two"])


class NpmTests(Base):
    def lock(self):
        return {
            "lockfileVersion": 3,
            "packages": {
                "": {"name": "app", "dependencies": {"ora": "^9", "local": "*"},
                     "devDependencies": {"vitest": "^4"}},
                "node_modules/ora": {"version": "9.0.0", "resolved": "https://registry.npmjs.org/ora/-/ora-9.0.0.tgz",
                                     "dependencies": {"chalk": "^5", "strip-ansi": "^7"}},
                "node_modules/chalk": {"version": "5.0.0", "resolved": "https://registry.npmjs.org/chalk/-/chalk-5.0.0.tgz"},
                "node_modules/strip-ansi": {"version": "7.0.0", "resolved": "https://registry.npmjs.org/s/-/s.tgz",
                                            "dependencies": {"ansi-regex": "^6"}},
                "node_modules/ansi-regex": {"version": "6.0.0", "resolved": "https://registry.npmjs.org/a/-/a.tgz"},
                "node_modules/vitest": {"version": "4.0.0", "resolved": "https://registry.npmjs.org/v/-/v.tgz",
                                        "dependencies": {"chalk": "^5", "esbuild": "^0.25", "ansi-regex": "^5"},
                                        "peerDependencies": {"jsdom": "*"},
                                        "peerDependenciesMeta": {"jsdom": {"optional": True}}},
                "node_modules/vitest/node_modules/ansi-regex": {"version": "5.0.0", "resolved": "https://registry.npmjs.org/a/-/a5.tgz"},
                "node_modules/esbuild": {"version": "0.25.0", "hasInstallScript": True,
                                         "resolved": "https://registry.npmjs.org/e/-/e.tgz"},
                "node_modules/jsdom": {"version": "1.0.0", "resolved": "https://registry.npmjs.org/j/-/j.tgz", "dev": True},
                "node_modules/local": {"resolved": "packages/local", "link": True},
                "packages/local": {"name": "local", "version": "0.0.1", "dependencies": {"chalk": "^5"}},
                "node_modules/gitdep": {"version": "1.0.0", "resolved": "git+ssh://git@github.com/o/gitdep.git#abc"},
            },
        }

    def test_closure_exclusive_runtime_and_install_scripts(self):
        r = self.run_on(write(self.dir, "package-lock.json", self.lock()))
        by = rows(r)
        self.assertEqual(by["ora"]["closure"], 3)          # chalk, strip-ansi, ansi-regex@6
        self.assertEqual(by["ora"]["exclusive"], 2)        # chalk is shared with vitest and local
        self.assertEqual(by["ora"]["runtime_delta"], -3)   # drops ora, strip-ansi, ansi-regex@6 from runtime closure
        self.assertEqual(by["local"]["runtime_delta"], -1) # chalk stays via ora
        self.assertEqual(by["vitest"]["runtime_delta"], 0) # dev dep does not change runtime closure
        self.assertEqual(by["vitest"]["closure"], 3)       # chalk, esbuild, nested ansi-regex@5; optional peer skipped
        self.assertEqual(by["vitest"]["install_scripts"], 1)
        self.assertEqual(by["local"]["source"], "path")
        self.assertEqual(by["local"]["closure"], 1)
        self.assertEqual(r["runtime_closure"], 5)          # ora, chalk, strip-ansi, ansi-regex@6, local
        self.assertEqual(by["ora"]["role"], "runtime")
        self.assertEqual(by["vitest"]["role"], "dev")

    def test_git_source_and_v1_rejected(self):
        lock = self.lock()
        lock["packages"][""]["dependencies"]["gitdep"] = "github:o/gitdep"
        by = rows(self.run_on(write(self.dir, "package-lock.json", lock)))
        self.assertEqual(by["gitdep"]["source"], "git")
        with self.assertRaises(lockweight.LockError):
            self.run_on(write(self.dir, "v1/package-lock.json", {"lockfileVersion": 1, "dependencies": {}}))

    def test_workspace_root(self):
        by = rows(self.run_on(write(self.dir, "package-lock.json", self.lock()), workspace="packages/local"))
        self.assertEqual(list(by), ["chalk"])


class PnpmTests(Base):
    LOCK = """
        ---
        lockfileVersion: '9.0'
        importers:
          .:
            dependencies:
              ora:
                specifier: ^9.0.0
                version: 9.0.0
              aliased:
                specifier: npm:real@^1
                version: real@1.0.0
            devDependencies:
              vitest:
                specifier: ^4.0.0
                version: 4.0.0(@types/node@22.0.0)
          packages/web:
            dependencies:
              ora:
                specifier: ^9.0.0
                version: 9.0.0
        packages:
          ora@9.0.0:
            resolution: {integrity: sha512-a==}
          chalk@5.0.0:
            resolution: {integrity: sha512-b==}
          real@1.0.0:
            resolution: {tarball: https://example.com/real-1.0.0.tgz}
          vitest@4.0.0:
            resolution: {integrity: sha512-c==}
          '@types/node@22.0.0':
            resolution: {integrity: sha512-d==}
        snapshots:
          ora@9.0.0:
            dependencies:
              chalk: 5.0.0
          chalk@5.0.0: {}
          real@1.0.0: {}
          '@types/node@22.0.0': {}
          vitest@4.0.0(@types/node@22.0.0):
            dependencies:
              chalk: 5.0.0
              '@types/node': 22.0.0
        """

    def test_peer_suffixed_snapshot_and_alias(self):
        path = write(self.dir, "pnpm-lock.yaml", "---\nlockfileVersion: '9.0'\npackageManagerDependencies: {}\n" + textwrap.dedent(self.LOCK))
        r = self.run_on(path)
        by = rows(r)
        self.assertEqual(by["vitest"]["closure"], 2)
        self.assertEqual(by["ora"]["closure"], 1)
        self.assertEqual(by["ora"]["exclusive"], 0)
        self.assertEqual(by["aliased"]["source"], "url")
        self.assertIsNone(by["ora"]["install_scripts"])
        self.assertEqual(r["runtime_closure"], 3)  # ora, chalk, real

    def test_importer_selection(self):
        path = write(self.dir, "pnpm-lock.yaml", self.LOCK)
        self.assertEqual(list(rows(self.run_on(path, workspace="packages/web"))), ["ora"])
        with self.assertRaises(lockweight.LockError):
            self.run_on(path, workspace="nope")


class YarnTests(Base):
    def test_classic(self):
        write(self.dir, "package.json", {"dependencies": {"ora": "^9.0.0"}, "devDependencies": {"chalk": "^5.0.0"}})
        path = write(self.dir, "yarn.lock", """
            # yarn lockfile v1


            chalk@^5.0.0, chalk@^5.1.0:
              version "5.1.0"
              resolved "https://registry.yarnpkg.com/chalk/-/chalk-5.1.0.tgz"

            ora@^9.0.0:
              version "9.0.0"
              resolved "https://registry.yarnpkg.com/ora/-/ora-9.0.0.tgz"
              dependencies:
                chalk "^5.1.0"
                "@scope/x" "^1.0.0"

            "@scope/x@^1.0.0":
              version "1.0.0"
              resolved "https://codeload.github.com/o/x/tar.gz/abc"
        """)
        by = rows(self.run_on(path))
        self.assertEqual(by["ora"]["closure"], 2)
        self.assertEqual(by["chalk"]["role"], "dev")
        self.assertEqual(by["ora"]["exclusive"], 1)

    def test_berry(self):
        write(self.dir, "package.json", {"dependencies": {"ora": "^9.0.0"}, "devDependencies": {"chalk": "^5.0.0"}})
        path = write(self.dir, "yarn.lock", """
            __metadata:
              version: 8
              cacheKey: 10c0

            "app@workspace:.":
              version: 0.0.0-use.local
              resolution: "app@workspace:."
              dependencies:
                chalk: "npm:^5.0.0"
                ora: "npm:^9.0.0"
              languageName: unknown
              linkType: soft

            "chalk@npm:^5.0.0, chalk@npm:^5.1.0":
              version: 5.1.0
              resolution: "chalk@npm:5.1.0"
              languageName: node
              linkType: hard

            "ora@npm:^9.0.0":
              version: 9.0.0
              resolution: "ora@npm:9.0.0"
              dependencies:
                chalk: "npm:^5.1.0"
              languageName: node
              linkType: hard
        """)
        by = rows(self.run_on(path))
        self.assertEqual(by["ora"]["closure"], 1)
        self.assertEqual(by["chalk"]["role"], "dev")
        self.assertEqual(by["ora"]["role"], "runtime")


class BunTests(Base):
    def test_text_lockfile_with_trailing_commas_and_nesting(self):
        path = write(self.dir, "bun.lock", """
            {
              "lockfileVersion": 1,
              "workspaces": {
                "": {
                  "name": "app",
                  "dependencies": { "ora": "^9.0.0", },
                  "devDependencies": { "vitest": "^4.0.0", },
                },
              },
              "packages": {
                "ora": ["ora@9.0.0", "", { "dependencies": { "chalk": "^5.0.0" } }, "sha512-a"],
                "chalk": ["chalk@5.0.0", "", {}, "sha512-b"],
                "vitest": ["vitest@4.0.0", "", { "dependencies": { "chalk": "^4.0.0" } }, "sha512-c"],
                "vitest/chalk": ["chalk@4.0.0", "", {}, "sha512-d"],
              },
            }
        """)
        by = rows(self.run_on(path))
        self.assertEqual(by["ora"]["closure"], 1)
        self.assertEqual(by["ora"]["exclusive"], 1)   # vitest uses its own nested chalk@4
        self.assertEqual(by["vitest"]["role"], "dev")


class UvTests(Base):
    def test_roles_extras_and_sdist_only(self):
        path = write(self.dir, "uv.lock", """
            version = 1
            requires-python = ">=3.12"

            [[package]]
            name = "app"
            version = "0.1.0"
            source = { editable = "." }
            dependencies = [{ name = "typer" }]

            [package.optional-dependencies]
            dev = [{ name = "readme-renderer", extra = ["md"] }]

            [package.dev-dependencies]
            dev = [{ name = "pytest" }]
            docs = [{ name = "mkdocs" }]

            [[package]]
            name = "typer"
            version = "0.27.0"
            source = { registry = "https://pypi.org/simple" }
            dependencies = [{ name = "click" }]
            wheels = [{ url = "https://x/typer.whl" }]

            [[package]]
            name = "click"
            version = "8.0.0"
            source = { registry = "https://pypi.org/simple" }
            sdist = { url = "https://x/click.tar.gz" }

            [[package]]
            name = "readme-renderer"
            version = "46.0"
            source = { registry = "https://pypi.org/simple" }
            wheels = [{ url = "https://x/rr.whl" }]

            [package.optional-dependencies]
            md = [{ name = "cmarkgfm" }]

            [[package]]
            name = "cmarkgfm"
            version = "1.0"
            source = { git = "https://github.com/o/cmarkgfm?rev=abc#abc" }

            [[package]]
            name = "pytest"
            version = "9.0"
            source = { registry = "https://pypi.org/simple" }
            wheels = [{ url = "https://x/p.whl" }]

            [[package]]
            name = "mkdocs"
            version = "1.0"
            source = { registry = "https://pypi.org/simple" }
            wheels = [{ url = "https://x/m.whl" }]
        """)
        r = self.run_on(path)
        by = rows(r)
        self.assertEqual(by["typer"]["role"], "runtime")
        self.assertEqual(by["typer"]["install_scripts"], 1)  # click is sdist-only
        self.assertEqual(by["readme-renderer"]["role"], "extra:dev")
        self.assertEqual(by["readme-renderer"]["closure"], 1)  # the md extra pulls cmarkgfm
        self.assertEqual(by["pytest"]["role"], "dev")
        self.assertEqual(by["mkdocs"]["role"], "group:docs")
        self.assertEqual(r["runtime_closure"], 2)


class PoetryTests(Base):
    def test_pep621_project_and_groups(self):
        write(self.dir, "pyproject.toml", """
            [project]
            name = "app"
            dependencies = ["Requests>=2", "python-dateutil (>=2.8)"]

            [tool.poetry.group.dev.dependencies]
            pytest = "^8"
        """)
        path = write(self.dir, "poetry.lock", """
            [[package]]
            name = "requests"
            version = "2.32.0"
            files = [{file = "requests-2.32.0-py3-none-any.whl", hash = "sha256:a"}]

            [package.dependencies]
            urllib3 = ">=1.21"

            [[package]]
            name = "urllib3"
            version = "2.0.0"
            files = [{file = "urllib3-2.0.0.tar.gz", hash = "sha256:b"}]

            [[package]]
            name = "python-dateutil"
            version = "2.9.0"
            files = [{file = "python_dateutil-2.9.0-py2.py3-none-any.whl", hash = "sha256:c"}]

            [[package]]
            name = "pytest"
            version = "8.0.0"
            files = []

            [package.source]
            type = "git"
            url = "https://github.com/pytest-dev/pytest.git"

            [metadata]
            lock-version = "2.1"
        """)
        by = rows(self.run_on(path))
        self.assertEqual(by["requests"]["closure"], 1)
        self.assertEqual(by["requests"]["install_scripts"], 1)
        self.assertEqual(by["python-dateutil"]["role"], "runtime")
        self.assertEqual(by["pytest"]["role"], "dev")
        self.assertEqual(by["pytest"]["source"], "git")


class BundlerTests(Base):
    def test_groups_git_branch_and_closure(self):
        write(self.dir, "Gemfile", """
            source "https://rubygems.org"
            gem "rails", "~> 8.1"
            gem "kamal", require: false # deploy
            gem "debug", group: :development
            group :development, :test do
              gem "rubocop", require: false
            end
            group :ci, optional: true do
              gem "audit-tool"
            end
            gem "inertia_rails", github: "inertiajs/inertia-rails", branch: "master"
        """)
        path = write(self.dir, "Gemfile.lock", """
            GIT
              remote: https://github.com/inertiajs/inertia-rails.git
              revision: d74f3b96b556a23dd62e7949b8911946d8341db5
              branch: master
              specs:
                inertia_rails (3.22.0)
                  railties (>= 6)

            GEM
              remote: https://rubygems.org/
              specs:
                audit-tool (1.0)
                debug (1.11.0)
                kamal (2.12.0)
                  net-ssh (~> 7)
                net-ssh (7.3.0)
                nokogiri (1.19.4-x86_64-linux-gnu)
                rails (8.1.4)
                  railties (= 8.1.4)
                railties (8.1.4)
                  nokogiri (>= 1.6)
                rubocop (1.90.0)

            PLATFORMS
              x86_64-linux

            DEPENDENCIES
              audit-tool
              debug
              inertia_rails!
              kamal
              rails (~> 8.1)
              rubocop

            BUNDLED WITH
               2.6.0
        """)
        r = self.run_on(path)
        by = rows(r)
        self.assertEqual(by["inertia_rails"]["source"], "git (branch master)")
        self.assertEqual(by["inertia_rails"]["exclusive"], 0)
        self.assertEqual(by["rails"]["closure"], 2)
        self.assertEqual(by["rails"]["version"], "8.1.4")
        self.assertEqual(by["kamal"]["role"], "runtime")
        self.assertEqual(by["debug"]["role"], "dev")
        self.assertEqual(by["rubocop"]["role"], "dev")
        self.assertEqual(by["audit-tool"]["role"], "group:ci")
        self.assertEqual(r["runtime_closure"], 6)  # rails, railties, nokogiri, kamal, net-ssh, inertia_rails


class GoTests(Base):
    def test_requires_graph_and_tools(self):
        mod = write(self.dir, "go.mod", """
            module example.com/app

            go 1.24

            require (
            \tgithub.com/spf13/cobra v1.8.0
            \tgithub.com/spf13/pflag v1.0.5 // indirect
            \tgolang.org/x/tools v0.30.0
            )

            tool golang.org/x/tools/cmd/stringer
        """)
        graph = write(self.dir, "graph.txt", """
            example.com/app github.com/spf13/cobra@v1.8.0
            example.com/app github.com/spf13/pflag@v1.0.5
            example.com/app golang.org/x/tools@v0.30.0
            github.com/spf13/cobra@v1.8.0 github.com/spf13/pflag@v1.0.5
            golang.org/x/tools@v0.30.0 golang.org/x/mod@v0.20.0
        """)
        by = rows(self.run_on(mod, go_graph=graph))
        self.assertEqual(set(by), {"github.com/spf13/cobra", "golang.org/x/tools"})
        self.assertEqual(by["github.com/spf13/cobra"]["closure"], 1)
        self.assertEqual(by["golang.org/x/tools"]["role"], "dev")
        with self.assertRaises(lockweight.LockError):
            lockweight.load(mod)


class CliTests(Base):
    def test_directory_detection_json_and_errors(self):
        write(self.dir, "package-lock.json", {"lockfileVersion": 3, "packages": {"": {"dependencies": {"a": "1"}},
                                                                                "node_modules/a": {"version": "1.0.0"}}})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(lockweight.main([self.dir, "--format", "json"]), 0)
        self.assertEqual(json.loads(out.getvalue())["rows"][0]["name"], "a")
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(lockweight.main([os.path.join(self.dir, "missing")]), 2)
            empty = os.path.join(self.dir, "empty")
            os.makedirs(empty)
            self.assertEqual(lockweight.main([empty]), 2)
        self.assertIn("no supported lockfile", err.getvalue())

    def test_osv_format_emits_registry_queries_and_strips_go_v_prefix(self):
        write(self.dir, "package-lock.json", {
            "lockfileVersion": 3,
            "packages": {
                "": {"dependencies": {"ora": "^9", "local": "*"}},
                "node_modules/ora": {"version": "9.0.0", "resolved": "https://registry.npmjs.org/ora/-/ora-9.0.0.tgz"},
                "node_modules/local": {"resolved": "packages/local", "link": True},
                "packages/local": {"name": "local", "version": "0.0.1"},
            },
        })
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(lockweight.main([self.dir, "--format", "osv"]), 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload, {
            "queries": [{"package": {"name": "ora", "ecosystem": "npm"}, "version": "9.0.0"}]
        })

        go_dir = os.path.join(self.dir, "go")
        mod = write(go_dir, "go.mod", "module example.com/app\ngo 1.24\nrequire github.com/spf13/cobra v1.8.0\n")
        graph = write(go_dir, "graph.txt", "example.com/app github.com/spf13/cobra@v1.8.0\n")
        go_out = io.StringIO()
        with contextlib.redirect_stdout(go_out):
            self.assertEqual(lockweight.main([mod, "--go-graph", graph, "--format", "osv"]), 0)
        self.assertEqual(json.loads(go_out.getvalue()), {
            "queries": [{"package": {"name": "github.com/spf13/cobra", "ecosystem": "Go"}, "version": "1.8.0"}]
        })

    def test_osv_format_covers_monorepo_workspaces_mirrors_and_chunking(self):
        # 1. pnpm monorepo with empty root importer still scans workspace packages
        pnpm_dir = os.path.join(self.dir, "pnpm-mono")
        write(pnpm_dir, "pnpm-lock.yaml", """
            lockfileVersion: '9.0'
            importers:
              .: {}
              packages/api:
                dependencies:
                  lodash:
                    specifier: ^4.17.21
                    version: 4.17.21
            packages:
              lodash@4.17.21:
                resolution: {integrity: sha512-x==}
            snapshots:
              lodash@4.17.21: {}
        """)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(lockweight.main([pnpm_dir, "--format", "osv"]), 0)
        self.assertEqual(json.loads(out.getvalue()), {
            "queries": [{"package": {"name": "lodash", "ecosystem": "npm"}, "version": "4.17.21"}]
        })

        # 2. Mirrored npm lockfile (non-"registry" URL) + git dep + chunking
        mirror_dir = os.path.join(self.dir, "mirror")
        write(mirror_dir, "package-lock.json", {
            "lockfileVersion": 3,
            "packages": {
                "": {"dependencies": {"a": "1", "b": "1", "c": "1", "gitdep": "github:o/g"}},
                "node_modules/a": {"version": "1.0.0", "resolved": "https://artifactory.corp.example/npm/a/-/a-1.0.0.tgz"},
                "node_modules/b": {"version": "2.0.0", "resolved": "https://npm.pkg.github.com/download/b/2.0.0/b.tgz"},
                "node_modules/c": {"version": "3.0.0", "resolved": "https://registry.npmjs.org/c/-/c-3.0.0.tgz"},
                "node_modules/gitdep": {"version": "0.1.0", "resolved": "git+ssh://git@github.com/o/g.git#abc"},
            },
        })
        m_out, m_err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(m_out), contextlib.redirect_stderr(m_err):
            self.assertEqual(lockweight.main([mirror_dir, "--format", "osv", "--osv-chunk", "2"]), 0)
        batches = [json.loads(line)["queries"] for line in m_out.getvalue().strip().splitlines()]
        self.assertEqual([len(b) for b in batches], [2, 1])
        self.assertEqual([q["package"]["name"] for b in batches for q in b], ["a", "b", "c"])
        self.assertIn("skipped 1 git/unversioned", m_err.getvalue())


if __name__ == "__main__":
    unittest.main()
