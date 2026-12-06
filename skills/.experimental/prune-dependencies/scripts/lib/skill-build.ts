import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { SkillBuild } from "./types.ts";

/**
 * Content hash across SKILL.md, references/, and scripts/ (tests excluded)
 * so stale installed copies are immediately visible via `cli.ts version` and
 * in every run's `run.json`.
 */
const HASHED_ENTRIES = ["SKILL.md", "references", "scripts"];

export const SKILL_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function listFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules" || name === "__pycache__") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) listFiles(p, out);
    else if (st.isFile() && !name.endsWith(".pyc")) out.push(p);
  }
}

export function computeSkillBuild(root: string = SKILL_ROOT): SkillBuild {
  const resolved = realpathSync(root);
  const files: string[] = [];
  for (const entry of HASHED_ENTRIES) {
    const p = join(resolved, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) listFiles(p, files);
    else if (st.isFile()) files.push(p);
  }
  const rels = files
    .map((f) => relative(resolved, f).split(sep).join("/"))
    .sort();
  const hash = createHash("sha256");
  for (const rel of rels) {
    const content = readFileSync(join(resolved, rel));
    hash.update(`${rel}\0${content.length}\0`);
    hash.update(content);
  }
  return { id: hash.digest("hex").slice(0, 12), path: resolved, files: rels.length };
}

export function tryComputeSkillBuild(root?: string): SkillBuild | undefined {
  try {
    return computeSkillBuild(root);
  } catch {
    return undefined;
  }
}

export function formatSkillBuild(build: SkillBuild | undefined): string | null {
  return build ? `build ${build.id} (${build.path})` : null;
}
