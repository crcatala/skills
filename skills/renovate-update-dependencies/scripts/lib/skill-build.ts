import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which copy of the skill ran.
 *
 * Installers copy the skill directory, so an install can silently lag the
 * source repo (a dogfood run once exercised a copy from before the fix it was
 * meant to test). The build id is a content hash of everything that shapes
 * behaviour: SKILL.md, references/ and scripts/ (tests excluded). Two copies
 * with the same id behave the same; compare with `cli.ts version`.
 */
export interface SkillBuild {
  /** First 12 hex chars of the content hash. */
  id: string;
  /** Resolved skill directory (shows whether it is a copy or a checkout). */
  path: string;
  files: number;
}

const HASHED_ENTRIES = ["SKILL.md", "references", "scripts"];

export const SKILL_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function listFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) listFiles(path, out);
    else if (st.isFile()) out.push(path);
  }
}

export function computeSkillBuild(root: string = SKILL_ROOT): SkillBuild {
  const resolved = realpathSync(root);
  const files: string[] = [];
  for (const entry of HASHED_ENTRIES) {
    const path = join(resolved, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) listFiles(path, files);
    else if (st.isFile()) files.push(path);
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

/** Never fails a run over the stamp itself. */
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
