import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILL_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPTS_ROOT = join(SKILL_ROOT, "scripts");

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(abs));
    } else if (entry.name.endsWith(".ts")) {
      out.push(relative(SCRIPTS_ROOT, abs).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

function extractRelativeImports(relFile: string, src: string): string[] {
  const targets = new Set<string>();
  const patterns = [
    /\bfrom\s+["'](\.[^"']+)["']/g,
    /(?:^|[;\n])\s*import\s+["'](\.[^"']+)["']/g,
    /\bimport\(\s*["'](\.[^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of src.matchAll(re)) {
      const target = normalize(join(dirname(relFile), match[1])).replace(/\\/g, "/");
      targets.add(target);
    }
  }
  return Array.from(targets).sort();
}

function readScript(relFile: string): string {
  return readFileSync(join(SCRIPTS_ROOT, relFile), "utf8");
}

function relativeImports(relFile: string): string[] {
  return extractRelativeImports(relFile, readScript(relFile));
}

describe("architecture and layering boundaries", () => {
  const files = collectTsFiles(SCRIPTS_ROOT);
  const graph = new Map(files.map((f) => [f, relativeImports(f)]));

  test("import scanner detects static, bare side-effect, and dynamic relative imports", () => {
    const sample = [
      'import { foo } from "./a.ts";',
      'import "./side-effect.ts";',
      'export { bar } from "../commands/bar.ts";',
      'const mod = await import("./lazy.ts");',
      'import { readFileSync } from "node:fs";',
    ].join("\n");
    assert.deepEqual(extractRelativeImports("lib/example.ts", sample), [
      "commands/bar.ts",
      "lib/a.ts",
      "lib/lazy.ts",
      "lib/side-effect.ts",
    ]);
  });

  test("lib/ modules never import from commands/ or cli.ts", () => {
    const violations: string[] = [];
    for (const [file, targets] of graph) {
      if (!file.startsWith("lib/")) continue;
      for (const target of targets) {
        if (target.startsWith("commands/") || target === "cli.ts") {
          violations.push(`${file} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  test("commands/ modules never import from other commands/ modules or cli.ts", () => {
    const violations: string[] = [];
    for (const [file, targets] of graph) {
      if (!file.startsWith("commands/")) continue;
      for (const target of targets) {
        if (target.startsWith("commands/") || target === "cli.ts") {
          violations.push(`${file} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  test("lib/types.ts sits at the bottom of the DAG with zero relative imports", () => {
    assert.deepEqual(graph.get("lib/types.ts"), []);
  });

  test("scripts/ import graph has no circular dependencies", () => {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[] = [];

    const dfs = (node: string, stack: string[]) => {
      visiting.add(node);
      for (const next of graph.get(node) ?? []) {
        if (!graph.has(next)) continue;
        if (visiting.has(next)) {
          const start = stack.indexOf(next);
          cycles.push([...stack.slice(start), next].join(" -> "));
        } else if (!visited.has(next)) {
          dfs(next, [...stack, next]);
        }
      }
      visiting.delete(node);
      visited.add(node);
    };

    for (const file of files) {
      if (!visited.has(file)) dfs(file, [file]);
    }
    assert.deepEqual(cycles, []);
  });

  test("remote executor seam: only lib/executors/ imports boat and core layers stay provider-agnostic", () => {
    assert.equal(existsSync(join(SCRIPTS_ROOT, "lib", "boat.ts")), false, "legacy lib/boat.ts must be removed");
    const boatImporters: string[] = [];
    for (const [file, targets] of graph) {
      if (file.startsWith("lib/executors/")) continue;
      for (const target of targets) {
        if (target === "lib/executors/boat.ts" || target.endsWith("/boat.ts")) {
          boatImporters.push(`${file} -> ${target}`);
        }
      }
    }
    assert.deepEqual(boatImporters, []);

    const sandboxSrc = readScript("lib/sandbox.ts");
    assert.doesNotMatch(sandboxSrc, /\bBOAT_HOURLY_USD\b|boat\.dev/);

    const verifierGuardSrc = readScript("lib/verifier-guard.ts");
    assert.doesNotMatch(verifierGuardSrc, /\bboat(\.dev)?\b/i);
  });

  test("PR source seam: only lib/sources/ imports renovate.ts and core transport/commands stay bot-agnostic", () => {
    const renovateImporters: string[] = [];
    for (const [file, targets] of graph) {
      if (file.startsWith("lib/sources/")) continue;
      for (const target of targets) {
        if (target === "lib/sources/renovate.ts") {
          renovateImporters.push(`${file} -> ${target}`);
        }
      }
    }
    assert.deepEqual(renovateImporters, []);

    // lib/action-age.ts stays completely independent of github.ts and sources/.
    for (const target of graph.get("lib/action-age.ts") ?? []) {
      assert.notEqual(target, "lib/github.ts");
      assert.ok(!target.startsWith("lib/sources/"), `lib/action-age.ts must not import ${target}`);
    }

    const githubSrc = readScript("lib/github.ts");
    assert.doesNotMatch(githubSrc, /["']app\/renovate["']|["']renovate\[bot\]["']|["']mend-for-github-com["']/);
    assert.doesNotMatch(githubSrc, /["']renovate\/(stability-days|artifacts|merge-confidence)["']/);
    assert.doesNotMatch(githubSrc, /renovate-debug|parseRenovateUpdateTable/);

    const summarySrc = readScript("commands/summary.ts");
    assert.doesNotMatch(summarySrc, /["']app\/renovate["']/);

    for (const cmd of ["commands/ci-wait.ts", "commands/safe-merge.ts"]) {
      const src = readScript(cmd);
      assert.doesNotMatch(src, /===\s*["']renovate\/|startsWith\(["']renovate\//, `${cmd} must delegate gate checks to lib/sources/`);
    }
  });

  test("every reference linked from SKILL.md exists and SKILL.md stays compact", () => {
    const skillMd = readFileSync(join(SKILL_ROOT, "SKILL.md"), "utf8");
    const lines = skillMd.split("\n").length - 1;
    assert.ok(lines <= 400, `Expected SKILL.md to stay well under 500 lines (got ${lines})`);
    const refs = new Set<string>();
    for (const m of skillMd.matchAll(/references\/[a-z0-9-]+\.md/g)) {
      refs.add(m[0]);
    }
    assert.ok(refs.has("references/orchestrator-recovery.md"));
    for (const ref of refs) {
      assert.ok(existsSync(join(SKILL_ROOT, ref)), `Missing referenced doc: ${ref}`);
    }
  });
});
