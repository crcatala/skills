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
    if (entry.isDirectory()) out.push(...collectTsFiles(abs));
    else if (entry.name.endsWith(".ts")) {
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

function relativeImports(relFile: string): string[] {
  return extractRelativeImports(relFile, readFileSync(join(SCRIPTS_ROOT, relFile), "utf8"));
}

describe("prune-dependencies architecture and layering boundaries", () => {
  const files = collectTsFiles(SCRIPTS_ROOT);
  const graph = new Map(files.map((f) => [f, relativeImports(f)]));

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

  test("commands/ modules never import from sibling commands/ or cli.ts", () => {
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

  test("every reference linked from SKILL.md exists and SKILL.md stays compact (<= 400 lines)", () => {
    const skillMd = readFileSync(join(SKILL_ROOT, "SKILL.md"), "utf8");
    const lines = skillMd.split("\n").length - 1;
    assert.ok(lines <= 400, `Expected SKILL.md <= 400 lines (got ${lines})`);
    const refs = new Set<string>();
    for (const m of skillMd.matchAll(/references\/[a-z0-9-]+\.md/g)) {
      refs.add(m[0]);
    }
    for (const ref of refs) {
      assert.ok(existsSync(join(SKILL_ROOT, ref)), `Missing referenced doc: ${ref}`);
    }
  });

  test("lib/demo-fixture.ts is only imported lazily via dynamic import()", () => {
    const staticImporters: string[] = [];
    for (const file of files) {
      if (file === "lib/demo-fixture.ts") continue;
      const src = readFileSync(join(SCRIPTS_ROOT, file), "utf8");
      const staticPatterns = [
        /\bfrom\s+["'][^"']*demo-fixture\.ts["']/,
        /(?:^|[;\n])\s*import\s+["'][^"']*demo-fixture\.ts["']/,
      ];
      if (staticPatterns.some((re) => re.test(src))) {
        staticImporters.push(file);
      }
    }
    assert.deepEqual(staticImporters, []);
  });

  test("draft-PR-only guardrail: no safe-merge command exists", () => {
    assert.equal(existsSync(join(SCRIPTS_ROOT, "commands", "safe-merge.ts")), false);
    const cliSrc = readFileSync(join(SCRIPTS_ROOT, "cli.ts"), "utf8");
    assert.doesNotMatch(cliSrc, /\bsafe-merge\b/);
  });
});
