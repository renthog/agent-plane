import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  asString,
  hasFlag,
  isRecord,
  parseJsonLine,
  readCliHelp,
  runCli,
  summarizeToolInput,
} from "./shared.ts";
import type { HarnessAdapter, HarnessStreamEvent, JsonObject } from "./types.ts";

const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch", "multiedit"]);

const resolveBin = (): string => process.env.OPENCODE_BIN ?? "opencode";

const errorMessage = (error: unknown): string => {
  if (isRecord(error)) {
    const nested = isRecord(error.data) ? asString(error.data.message) : undefined;
    const message = nested ?? asString(error.message);
    if (message !== undefined) return message;
  }
  return JSON.stringify(error) ?? "OpenCode reported an unspecified error.";
};

const countStoredCredentials = (): number => {
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(dataHome, "opencode", "auth.json"), "utf8")
    );
    return isRecord(parsed) ? Object.keys(parsed).length : 0;
  } catch {
    return 0;
  }
};

/** `auth list` ends each section with a count, e.g. `0 credentials` or `1 environment variable`. */
const hasListedCredentials = (summary: string): boolean =>
  Array.from(summary.matchAll(/(\d+)\s+(?:credential|environment variable)s?\b/gi)).some(
    (match) => Number(match[1]) > 0
  );

export const opencodeAdapter: HarnessAdapter = {
  id: "opencode",
  resolveBin,

  buildSpawnSpec: (opts) => {
    const args = ["run", "--format", "json"];
    // Auto-approval is safe inside the isolated no-host-mount container.
    if (!hasFlag(opts.extraArgs, "--auto", "--no-auto")) args.push("--auto");
    if (opts.resumeExternalSessionId) {
      args.push("--session", opts.resumeExternalSessionId);
      if (opts.fork) args.push("--fork");
    }
    // Ignored by OpenCode when it continues an existing session.
    if (opts.role) args.push("--title", opts.role);
    if (opts.model) args.push("--model", opts.model);
    args.push(...(opts.extraArgs ?? []), "--", opts.prompt);
    // OpenCode takes its project directory from $PWD in preference to the real
    // working directory, and spawn's `cwd` option does not update $PWD.
    return { bin: resolveBin(), args, env: { ...process.env, PWD: opts.cwd } };
  },

  parseStdoutLine: (line): ReadonlyArray<HarnessStreamEvent> => {
    const evt = parseJsonLine(line);
    if (!evt) return [];
    const externalSessionId = asString(evt.sessionID);
    const part = isRecord(evt.part) ? evt.part : {};

    if (evt.type === "step_start") return [{ type: "init", externalSessionId }];

    if (evt.type === "tool_use" && typeof part.tool === "string") {
      const state = isRecord(part.state) ? part.state : {};
      const input = isRecord(state.input) ? state.input : {};
      return [
        {
          type: "tool_use",
          externalSessionId,
          actor: "lead",
          isSubagent: false,
          tool: part.tool,
          summary: summarizeToolInput(input),
          fileTouched:
            FILE_TOOLS.has(part.tool) && state.status !== "error"
              ? (asString(input.filePath) ?? asString(input.file_path) ?? asString(input.path))
              : undefined,
        },
      ];
    }

    if (evt.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      return [
        {
          type: "text",
          externalSessionId,
          actor: "lead",
          isSubagent: false,
          text: part.text,
          accumulate: true,
        },
      ];
    }

    if (evt.type === "error") {
      return [
        { type: "result", externalSessionId, isError: true, text: errorMessage(evt.error) },
      ];
    }

    return externalSessionId === undefined ? [] : [{ type: "session", externalSessionId }];
  },

  checkHealth: async (): Promise<JsonObject> => {
    const bin = resolveBin();
    const loginHint =
      "Run `docker exec -it agent-plane opencode auth login` in a terminal to sign in.";
    const version = await runCli(bin, ["--version"]);
    if (!version.ok) {
      return {
        harness: "opencode",
        bin,
        installed: false,
        version: null,
        logged_in: false,
        auth_summary: null,
        login_hint: loginHint,
        error: `Could not execute the opencode CLI: ${version.error ?? "unknown error"}`,
      };
    }
    const list = await runCli(bin, ["auth", "list"]);
    const summary = `${list.stdout}\n${list.stderr}`.trim();
    const loggedIn = hasListedCredentials(summary) || countStoredCredentials() > 0;
    return {
      harness: "opencode",
      bin,
      installed: true,
      version: version.stdout.trim(),
      logged_in: loggedIn,
      auth_summary: summary,
      login_hint: loggedIn ? null : loginHint,
    };
  },

  getCliHelp: () => readCliHelp(resolveBin(), ["run", "--help"]),

  isAuthFailureText: (text) =>
    /ProviderAuthError|invalid (?:x-)?api[- ]key|incorrect api key|api key is missing|missing api key|unauthorized|authentication[_ ](?:failed|error)/i.test(
      text
    ),

  authRemediation:
    "OpenCode inside agent-plane has no valid credentials for the selected provider. Run `docker exec -it agent-plane opencode auth login` on your Mac terminal once to authenticate it inside the container.",
};
