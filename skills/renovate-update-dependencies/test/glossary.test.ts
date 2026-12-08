import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { PRIORITY_RANK } from "../scripts/lib/sources/source.ts";
import { TERMINAL_PR_PHASES } from "../scripts/lib/types.ts";

const html = readFileSync(new URL("../scripts/assets/dashboard.html", import.meta.url), "utf8");
const typesSrc = readFileSync(new URL("../scripts/lib/types.ts", import.meta.url), "utf8");
const runViewSrc = readFileSync(new URL("../scripts/lib/run-view.ts", import.meta.url), "utf8");

type Glossary = Array<{ id: string; ranked?: boolean; terms: Array<{ key: string; label: string; text: string; tone?: string }> }>;

/** Runs a slice of the dashboard script between two markers and returns `names`. */
function slice(from: string, to: string, names: string): Record<string, unknown> {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  assert.ok(start > 0 && end > start, `dashboard markers moved: ${from} … ${to}`);
  const sandbox: { out?: Record<string, unknown> } = {};
  runInNewContext(`${html.slice(start, end)}\nthis.out = { ${names} };`, sandbox, { timeout: 1000 });
  // Results come from another VM realm; JSON gives plain objects for deepEqual.
  return JSON.parse(JSON.stringify(sandbox.out));
}

/** String members of a TypeScript union, `export type Name = "a" | "b";`. */
function union(src: string, re: RegExp): string[] {
  const m = src.match(re);
  assert.ok(m, `union not found: ${re}`);
  return [...m[1].replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

const { GLOSSARY } = slice("const GLOSSARY = [", "const GLOSS_INDEX", "GLOSSARY") as { GLOSSARY: Glossary };
const domain = slice("const STEPS = [", "const NEED_RANK", "STEPS, OUTCOMES, WOULD, PRIORITY") as {
  STEPS: Array<{ id: string }>;
  OUTCOMES: Record<string, unknown>;
  WOULD: Record<string, string>;
  PRIORITY: Record<string, string>;
};
const group = (id: string) => {
  const g = GLOSSARY.find((x) => x.id === id);
  assert.ok(g, `glossary has no "${id}" group`);
  return g;
};
const keys = (id: string) => group(id).terms.map((t) => t.key);
const expectKeys = (id: string, wanted: Iterable<string>) => {
  const have = new Set(keys(id));
  for (const k of wanted) assert.ok(have.has(k), `glossary group "${id}" is missing "${k}"`);
};

describe("glossary in the web monitor and report.html", () => {
  test("every term has a label and a plain-language description; keys are unique per group", () => {
    for (const g of GLOSSARY) {
      assert.equal(new Set(g.terms.map((t) => t.key)).size, g.terms.length, `duplicate key in "${g.id}"`);
      for (const t of g.terms) {
        assert.ok(t.label, `${g.id}:${t.key} needs a label`);
        assert.ok(t.text.length > 10 && t.text.length < 400, `${g.id}:${t.key} needs a short description`);
      }
    }
    assert.equal(new Set(GLOSSARY.map((g) => g.id)).size, GLOSSARY.length, "duplicate group id");
  });

  test("covers every outcome, step, step state and priority the page can show", () => {
    expectKeys("outcome", [...Object.keys(domain.OUTCOMES), ...TERMINAL_PR_PHASES, "in-progress", "queued", "merged"]);
    expectKeys("would", Object.keys(domain.WOULD));
    expectKeys("step", [...domain.STEPS.map((s) => s.id), "discover", "work", "report", "lease"]);
    // Every status deriveSteps can give a step (stepIcon's map lists them all).
    const icons = html.match(/const stepIcon = \(st\) => \(\{([^}]*)\}\)/);
    assert.ok(icons, "stepIcon moved");
    expectKeys("state", [...icons[1].matchAll(/(\w+):/g)].map((m) => m[1]));
    // Priority entries are ranked in the order discovery works them.
    const ranked = Object.entries(PRIORITY_RANK).sort((a, b) => a[1] - b[1]).map(([k]) => k);
    assert.deepEqual(keys("priority"), ranked);
    assert.ok(group("priority").ranked);
    expectKeys("priority", Object.keys(domain.PRIORITY));
  });

  test("covers every run mode, track, skip reason, CI state and sandbox status in the types", () => {
    expectKeys("mode", union(typesSrc, /export type ExecutionMode =([^;]+);/));
    expectKeys("track", union(typesSrc, /export type PrTrack =([^;]+);/));
    expectKeys("skip", union(typesSrc, /export type SkipReason =([^;]+);/));
    expectKeys("ci", union(typesSrc, /ciState\?:([^;]+);/));
    expectKeys("sandbox", union(runViewSrc, /status: ("running"[^;]+);/).map((s) => s.replace(/ /g, "-")));
    expectKeys("verifier", ["blind", "approve", "changes", "no-edits", "os-sandbox", "blocking", "warning", "note"]);
  });

  test("the six hold boundaries are numbered in hold-policy order and parsed from a decision brief", () => {
    assert.equal(keys("hold").length, 6);
    assert.ok(group("hold").ranked);
    const fns = slice("const HOLD_BOUNDARY = [", "/** data-term attributes", "HOLD_BOUNDARY") as { HOLD_BOUNDARY: string[] };
    assert.deepEqual(fns.HOLD_BOUNDARY, keys("hold"));
    const fn = html.match(/(function holdBoundary\([\s\S]*?\n {6}\})/);
    assert.ok(fn, "holdBoundary moved");
    const sandbox: { holdBoundary?: (md: string) => unknown } = {};
    runInNewContext(`const HOLD_BOUNDARY = ${JSON.stringify(fns.HOLD_BOUNDARY)};\n${fn[1]}\nthis.holdBoundary = holdBoundary;`, sandbox, { timeout: 1000 });
    const parse = (md: string) => JSON.parse(JSON.stringify(sandbox.holdBoundary!(md) ?? null));
    assert.deepEqual(parse("- **Hold Boundary:** 2 (out-of-repo infrastructure contract)"), { n: 2, key: "infra" });
    assert.deepEqual(parse("- **Hold Boundary:** #3 supply chain"), { n: 3, key: "supply-chain" });
    assert.deepEqual(parse("- **Hold Boundary:** <1–6 category from Hold Policy>"), null);
    assert.deepEqual(parse("## Exact Risk\nnothing numbered"), null);
  });

  test("every data-term the page sets points at a real entry", () => {
    const index = new Set(GLOSSARY.flatMap((g) => g.terms.map((t) => `${g.id}:${t.key}`)));
    const literal = [...html.matchAll(/(?:term|focusTerm)\("([a-z]+)", "([a-z0-9-]+)"/g)];
    assert.ok(literal.length > 20, "expected many literal data-terms");
    for (const m of literal) assert.ok(index.has(`${m[1]}:${m[2]}`), `data-term ${m[1]}:${m[2]} has no glossary entry`);
    // Keys built at runtime from fixed lists in the page.
    const found = (re: RegExp, src = html) => [...src.matchAll(re)].map((m) => m[1]);
    const usageColumns = html.match(/const USAGE_COLUMNS = (\[[^\n]*\]);/);
    assert.ok(usageColumns, "USAGE_COLUMNS moved");
    expectKeys("usage", (JSON.parse(usageColumns[1]) as Array<[string, string]>).map(([, k]) => k));
    const facts = html.match(/function factsBlock\(p\) \{([\s\S]*?)\n {6}\}/);
    assert.ok(facts, "factsBlock moved");
    const factKeys = found(/, "([a-z-]+)"(?:, [^\n]*)?\],$/gm, facts[1]);
    assert.ok(factKeys.length >= 9, `expected the detail keys in factsBlock, found ${factKeys.join()}`);
    expectKeys("detail", factKeys);
    const cols = found(/\{ id: "([a-z]+)", label: "[^"]+", dot:/g);
    assert.equal(cols.length, 6, "board columns moved");
    expectKeys("column", cols);
    expectKeys("step", found(/\brs\("([a-z]+)",/g));
    expectKeys("detail", found(/lazyDetails\("[^"]+", "[^"]+", "[^"]+", "([a-z-]+)"\)/g));
    const summary = found(/add\(c\.\w+, "[^"]*", "[^"]*", "([a-z-]+)"\)/g);
    assert.ok(summary.length >= 8, "summary-line counts moved");
    expectKeys("outcome", summary);
    expectKeys("verifier", union(typesSrc, /severity\?:([^;]+);/));
    // Any other dynamic key uses a group that exists.
    const groups = new Set(GLOSSARY.map((g) => g.id));
    for (const m of html.matchAll(/(?:term|focusTerm)\("([a-z]+)", [^"]/g)) assert.ok(groups.has(m[1]), `no glossary group "${m[1]}"`);
    // Every help link opens an existing group.
    for (const m of html.matchAll(/(?:helpLink|openGlossary|sheetButtons)\("([a-z-]+)"/g)) assert.ok(groups.has(m[1]), `no glossary group "${m[1]}"`);
  });
});
