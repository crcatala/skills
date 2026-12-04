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

/** Lower bound (major) of a semver range such as `^22.21.0 || >=24`; undefined if none. */
export function minNodeMajorFromRange(range: string): number | undefined {
  let min: number | undefined;
  for (const set of range.split("||")) {
    let setMin: number | undefined;
    // Hyphen ranges: `18 - 22` → lower bound 18.
    const hyphen = set.match(/^\s*v?(\d+)(?:\.[\dx*]+)*\s+-\s+/);
    if (hyphen) setMin = Number(hyphen[1]);
    for (const token of set.trim().split(/\s+/)) {
      const m = token.match(/^(\^|~|>=|>|=)?v?(\d+)(?:\.([\dx*]+))?(?:\.([\dx*]+))?$/);
      if (!m) continue;
      const op = m[1] ?? "";
      let major = Number(m[2]);
      // `>22` excludes 22.x only when written as a bare major (`>22`); `>22.1` still allows 22.
      if (op === ">" && m[3] === undefined) major += 1;
      if (setMin === undefined || major < setMin) setMin = major;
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

/** The note for a PR that moves `@types/node` above the floor; undefined otherwise. */
export function typesNodeAheadNote(
  updates: RenovateUpdateRow[] | undefined,
  floor: NodeFloor | undefined,
): string | undefined {
  if (!floor) return undefined;
  const row = updates?.find((u) => u.package.trim() === "@types/node");
  const to = majorOf(row?.to);
  if (to === undefined || to <= floor.major) return undefined;
  const span = to === floor.major + 1 ? `${to}` : `${floor.major + 1}–${to}`;
  return (
    `\`@types/node\` ${to} is newer than the oldest supported Node (${floor.major}, from \`${floor.source}\`), ` +
    `so typecheck no longer catches Node ${span} APIs. Nothing changes at runtime. ` +
    `To keep the types on Node ${floor.major}, add a Renovate rule: ` +
    `\`{ "matchPackageNames": ["@types/node"], "allowedVersions": "<${floor.major + 1}" }\`.`
  );
}
