import { execFile } from "node:child_process";
import type { CommandOptions, CommandResult, CommandRunner } from "./types.ts";

export const defaultCommandRunner: CommandRunner = (
  cmd: string,
  args: string[],
  opts: CommandOptions = {},
): Promise<CommandResult> =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        timeout: opts.timeoutMs,
        maxBuffer: 25 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string };
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr || err.message || String(error),
          exitCode,
        });
      },
    );
  });

export function assertCommandOk(
  cmd: string,
  args: string[],
  result: CommandResult,
): string {
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `Command failed (${result.exitCode}): ${cmd} ${args.join(" ")}${detail ? `\n${detail}` : ""}`,
    );
  }
  return result.stdout;
}

/** Runs a `gh` command, retrying once on transient network/server errors. */
export async function runGhWithRetry(
  runner: CommandRunner,
  args: string[],
): Promise<CommandResult> {
  const res = await runner("gh", args);
  if (res.exitCode !== 0 && /HTTP 50[0234]|timeout|EOF|connection reset/i.test(res.stderr)) {
    return runner("gh", args);
  }
  return res;
}
