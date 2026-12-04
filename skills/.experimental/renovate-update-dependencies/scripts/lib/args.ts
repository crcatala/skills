/** Raised for invalid command-line usage; the CLI exits with status 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

/**
 * Minimal zero-dependency CLI argument parser.
 * Supports:
 * - `--flag value` and `--flag=value`
 * - boolean `--flag` and `--no-flag`
 * - repeated flags (collected as string[] when listed in `multiFlags`)
 * - `--` sentinel to stop flag parsing
 *
 * When `valueFlags` is given, parsing is strict: every flag must be listed in
 * `booleanFlags`, `multiFlags` or `valueFlags`, and value flags must have a
 * value. Anything else throws a `UsageError`, so a mistyped safety flag (for
 * example `--dry_run`) can never be silently ignored.
 */
export function parseArgs(
  argv: string[],
  options: {
    booleanFlags?: Iterable<string>;
    multiFlags?: Iterable<string>;
    valueFlags?: Iterable<string>;
  } = {},
): ParsedArgs {
  const booleans = new Set(options.booleanFlags ?? []);
  const multi = new Set(options.multiFlags ?? []);
  const strict = options.valueFlags !== undefined;
  const values = new Set(options.valueFlags ?? []);
  const assertKnown = (key: string): void => {
    if (strict && !booleans.has(key) && !multi.has(key) && !values.has(key)) {
      throw new UsageError(`Unknown option --${key}`);
    }
  };
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  const setMulti = (key: string, value: string): void => {
    const existing = flags[key];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else if (typeof existing === "string") {
      flags[key] = [existing, value];
    } else {
      flags[key] = [value];
    }
  };

  let stopFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (stopFlags) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopFlags = true;
      continue;
    }
    if (!token.startsWith("--") || token.length === 2) {
      positionals.push(token);
      continue;
    }

    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      const val = token.slice(eqIndex + 1);
      assertKnown(key);
      if (booleans.has(key)) {
        flags[key] = val !== "false" && val !== "0";
      } else if (multi.has(key)) {
        setMulti(key, val);
      } else {
        flags[key] = val;
      }
      continue;
    }

    const rawKey = token.slice(2);
    if (rawKey.startsWith("no-") && booleans.has(rawKey.slice(3))) {
      flags[rawKey.slice(3)] = false;
      continue;
    }
    if (booleans.has(rawKey)) {
      flags[rawKey] = true;
      continue;
    }
    assertKnown(rawKey);

    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      if (strict) throw new UsageError(`Option --${rawKey} requires a value`);
      flags[rawKey] = true;
      continue;
    }

    i += 1;
    if (multi.has(rawKey)) {
      setMulti(rawKey, next);
    } else {
      flags[rawKey] = next;
    }
  }

  return { positionals, flags };
}

export function getStringFlag(
  flags: ParsedArgs["flags"],
  name: string,
): string | undefined {
  const val = flags[name];
  if (typeof val === "string") return val;
  if (Array.isArray(val) && val.length > 0) return val[val.length - 1];
  return undefined;
}

export function getBoolFlag(
  flags: ParsedArgs["flags"],
  name: string,
): boolean | undefined {
  const val = flags[name];
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    if (val === "true" || val === "1") return true;
    if (val === "false" || val === "0") return false;
  }
  return undefined;
}

export function getNumberFlag(
  flags: ParsedArgs["flags"],
  name: string,
): number | undefined {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}

export function getListFlag(
  flags: ParsedArgs["flags"],
  name: string,
): string[] {
  const val = flags[name];
  if (val === undefined || typeof val === "boolean") return [];
  const items = Array.isArray(val) ? val : [val];
  return items
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Every value of a repeatable flag, unsplit (values may contain commas). */
export function getMultiFlag(
  flags: ParsedArgs["flags"],
  name: string,
): string[] {
  const val = flags[name];
  if (val === undefined || typeof val === "boolean") return [];
  return Array.isArray(val) ? [...val] : [val];
}
