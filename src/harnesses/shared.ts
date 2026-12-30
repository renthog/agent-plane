import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

const CLI_TIMEOUT_MS = 15_000;

export interface CliResult {
  /** False when the CLI could not run, timed out, or exited non-zero. */
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

/** Runs a short CLI query. Never rejects, and keeps output from failed runs. */
export const runCli = (bin: string, args: ReadonlyArray<string>): Promise<CliResult> =>
  new Promise((resolve) => {
    const child = execFile(
      bin,
      [...args],
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) =>
        resolve({
          ok: err === null,
          stdout: stripVTControlCharacters(stdout),
          stderr: stripVTControlCharacters(stderr),
          error: err?.message ?? null,
        })
    );
    child.stdin?.end();
  });

/** Some CLIs print help to stderr, so fall back to it. */
export const readCliHelp = async (bin: string, args: ReadonlyArray<string>): Promise<string> => {
  const result = await runCli(bin, args);
  const text = result.stdout.trim() || (result.ok ? result.stderr.trim() : "");
  if (text.length === 0) {
    throw new Error(result.error ?? `\`${bin} ${args.join(" ")}\` printed no help.`);
  }
  return text;
};

/** Matches both `--flag value` and `--flag=value`. */
export const hasFlag = (
  args: ReadonlyArray<string> | undefined,
  ...flags: ReadonlyArray<string>
): boolean =>
  (args ?? []).some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Parses one NDJSON line, returning null for anything but a JSON object. */
export const parseJsonLine = (line: string): Record<string, unknown> | null => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 3)}...` : text;

export const summarizeToolInput = (input: Record<string, unknown>): string => {
  const target =
    asString(input.filePath) ??
    asString(input.file_path) ??
    asString(input.notebook_path) ??
    asString(input.path);
  if (target !== undefined) return target;
  if (typeof input.pattern === "string") return `pattern=${input.pattern}`;
  if (typeof input.command === "string") return truncate(input.command, 100);
  if (typeof input.description === "string") {
    const sub = typeof input.subagent_type === "string" ? `[${input.subagent_type}] ` : "";
    return `${sub}${input.description}`;
  }
  return typeof input.prompt === "string" ? truncate(input.prompt, 90) : "";
};
