import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RenovateUpdateRow } from "./types.ts";

/**
 * `@types/node` majors that run ahead of the oldest Node a repo supports.
 *
 * The types describe one Node major. Above the repo's floor, typecheck stops
 * catching APIs the oldest supported Node lacks. Nothing changes at runtime,
 * so this is a note on the PR (and a one-time Renovate config suggestion), not
 * a hold. Discovery computes it so it never depends on whether a Verifier ran.
 */
export interface NodeFloor {
  major: number;
  source: "engines.node" | ".nvmrc" | ".node-version";
}

/**
 * Lower bound (major) of a semver range such as `^22.21.0 || >=24`; undefined
 * if none. Comparators inside one set all apply, so the set's floor is the
 * highest lower bound (`>=18 >=22` is 22); alternatives (`||`) take the lowest.
 */
export function minNodeMajorFromRange(range: string): number | undefined {
  let min: number | undefined;
  for (const set of range.split("||")) {
    let setMin: number | undefined;
    const raise = (major: number) => {
      if (setMin === undefined || major > setMin) setMin = major;
    };
    // Hyphen ranges: `18 - 22` → lower bound 18.
    const hyphen = set.match(/^\s*v?(\d+)(?:\.[\dx*]+)*(?:-[\w.]+)?\s+-\s+/);
    // A hyphen range's second number is its upper bound, so only the first counts.
    if (hyphen) raise(Number(hyphen[1]));
    for (const token of hyphen ? [] : set.trim().split(/\s+/)) {
      const m = token.match(/^(\^|~|>=|>|=)?v?(\d+)(?:\.([\dx*]+))?(?:\.([\dx*]+))?(?:-[\w.]+)?$/);
      if (!m) continue;
      const op = m[1] ?? "";
      let major = Number(m[2]);
      // `>22` and `>22.x` exclude all of 22; `>22.1` still allows later 22.x.
      const wildMinor = m[3] === undefined || m[3] === "x" || m[3] === "*";
      if (op === ">" && wildMinor) major += 1;
      raise(major);
    }
    if (setMin !== undefined && (min === undefined || setMin < min)) min = setMin;
  }
  return min;
}

/** Major from a version file (`.nvmrc`, `.node-version`): `v22.11.0`, `22`, `lts/*` (unknown). */
function majorFromVersionFile(text: string | undefined): number | undefined {
  const line = text?.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  const m = line?.match(/^v?(\d+)(?:\.|$)/);
  return m ? Number(m[1]) : undefined;
}

export function detectNodeFloor(files: {
  packageJson?: string;
  nvmrc?: string;
  nodeVersion?: string;
}): NodeFloor | undefined {
  if (files.packageJson) {
    try {
      const pkg = JSON.parse(files.packageJson) as { engines?: { node?: unknown } };
      const range = pkg.engines?.node;
      if (typeof range === "string") {
        const major = minNodeMajorFromRange(range);
        if (major !== undefined) return { major, source: "engines.node" };
      }
    } catch {
      // Unparseable package.json: fall through to version files.
    }
  }
  const nvmrc = majorFromVersionFile(files.nvmrc);
  if (nvmrc !== undefined) return { major: nvmrc, source: ".nvmrc" };
  const nodeVersion = majorFromVersionFile(files.nodeVersion);
  if (nodeVersion !== undefined) return { major: nodeVersion, source: ".node-version" };
  return undefined;
}

function majorOf(version: string | undefined): number | undefined {
  const m = version?.match(/(\d+)/);
  return m ? Number(m[1]) : undefined;
}

/** Every `@types/node` note starts with this; used to replace a stale one. */
export const TYPES_NODE_NOTE_PREFIX = "`@types/node` ";

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The floor as a checkout sees it (a prepared or rebased worktree). */
export function detectNodeFloorInDir(dir: string): NodeFloor | undefined {
  return detectNodeFloor({
    packageJson: readIfPresent(join(dir, "package.json")),
    nvmrc: readIfPresent(join(dir, ".nvmrc")),
    nodeVersion: readIfPresent(join(dir, ".node-version")),
  });
}

/**
 * `notes` with the `@types/node` note recomputed for `floor`: discovery reads
 * the default branch once, but a sibling PR may raise the floor before this
 * one is worked, and the PR may target another branch.
 */
export function refreshTypesNodeNote(
  notes: string[] | undefined,
  updates: RenovateUpdateRow[] | undefined,
  floor: NodeFloor | undefined,
): string[] {
  const kept = (notes ?? []).filter((n) => !n.startsWith(TYPES_NODE_NOTE_PREFIX));
  const fresh = typesNodeAheadNote(updates, floor);
  return fresh ? [...kept, fresh] : kept;
}

/**
 * The note for a PR that moves `@types/node` to a new major above the floor;
 * undefined otherwise. A patch or minor within a major the repo already uses
 * changes nothing about the gap, so it gets no note.
 */
export function typesNodeAheadNote(
  updates: RenovateUpdateRow[] | undefined,
  floor: NodeFloor | undefined,
): string | undefined {
  if (!floor) return undefined;
  const row = updates?.find((u) => u.package.trim() === "@types/node");
  const to = majorOf(row?.to);
  if (to === undefined || to <= floor.major) return undefined;
  const from = majorOf(row?.from);
  if (from !== undefined && from >= to) return undefined;
  const span = to === floor.major + 1 ? `${to}` : `${floor.major + 1}–${to}`;
  // engines.node is a support contract; a version file only says what the repo runs.
  const what = floor.source === "engines.node" ? "the oldest supported Node" : "the repo's Node version";
  return (
    `\`@types/node\` ${to} is newer than ${what} (${floor.major}, from \`${floor.source}\`), ` +
    `so typecheck no longer catches Node ${span} APIs. Nothing changes at runtime. ` +
    `To keep the types on Node ${floor.major}, add a Renovate rule: ` +
    `\`{ "matchPackageNames": ["@types/node"], "allowedVersions": "<${floor.major + 1}" }\`.`
  );
}
