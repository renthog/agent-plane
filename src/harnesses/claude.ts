import {
  asString,
  hasFlag,
  isRecord,
  parseJsonLine,
  readCliHelp,
  runCli,
  summarizeToolInput,
} from "./shared.ts";
import type { HarnessAdapter, HarnessStreamEvent, JsonObject, JsonValue } from "./types.ts";

const FILE_TOOLS: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

const resolveBin = (): string => process.env.CLAUDE_BIN ?? "claude";

const parseAssistant = (
  evt: Record<string, unknown>,
  externalSessionId: string | undefined
): ReadonlyArray<HarnessStreamEvent> => {
  const events: Array<HarnessStreamEvent> = [];
  const parentId = asString(evt.parent_tool_use_id);
  const isSubagent = parentId !== undefined;
  const actor = isSubagent ? `subagent:${parentId.slice(-6)}` : "lead";

  if (evt.error === "authentication_failed") {
    events.push({ type: "auth_failure", externalSessionId });
  }
  const content = isRecord(evt.message) ? evt.message.content : undefined;
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block)) continue;
    if (block.type === "tool_use" && typeof block.name === "string") {
      const input = isRecord(block.input) ? block.input : {};
      events.push({
        type: "tool_use",
        externalSessionId,
        actor,
        isSubagent,
        tool: block.name,
        summary: summarizeToolInput(input),
        fileTouched: FILE_TOOLS.has(block.name)
          ? (asString(input.file_path) ?? asString(input.notebook_path))
          : undefined,
      });
    } else if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim().length > 0
    ) {
      events.push({
        type: "text",
        externalSessionId,
        actor,
        isSubagent,
        text: block.text,
        accumulate: false,
      });
    }
  }
  return events;
};

const parseResult = (
  evt: Record<string, unknown>,
  externalSessionId: string | undefined
): HarnessStreamEvent => {
  const isError = evt.is_error === true;
  const stats = isRecord(evt.subagent_stats) ? evt.subagent_stats : null;
  return {
    type: "result",
    externalSessionId,
    isError,
    text:
      asString(evt.result) ??
      (isError ? `Claude failed (${String(evt.terminal_reason ?? evt.subtype ?? "error")})` : null),
    structuredOutput: evt.structured_output as JsonValue | undefined,
    numTurns: typeof evt.num_turns === "number" ? evt.num_turns : undefined,
    stats: stats
      ? {
          spawned: Number(stats.spawned ?? 0),
          completed: Number(stats.completed ?? 0),
          failed: Number(stats.failed ?? 0),
          by_type: (stats.by_type ?? {}) as JsonObject,
        }
      : undefined,
    permissionDenials: Array.isArray(evt.permission_denials)
      ? (evt.permission_denials as ReadonlyArray<JsonValue>)
      : undefined,
  };
};

export const claudeAdapter: HarnessAdapter = {
  id: "claude",
  resolveBin,

  buildSpawnSpec: (opts) => {
    const args = [
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      "--forward-subagent-text",
    ];
    if (opts.resumeExternalSessionId) {
      args.push("--resume", opts.resumeExternalSessionId);
      if (opts.fork) args.push("--fork-session");
    }
    if (opts.role) args.push("--name", opts.role);
    if (opts.model) args.push("--model", opts.model);
    // Bypassing permissions is safe inside the isolated no-host-mount container.
    if (
      !hasFlag(
        opts.extraArgs,
        "--permission-mode",
        "--dangerously-skip-permissions",
        "--restricted"
      )
    ) {
      args.push("--permission-mode", "bypassPermissions", "--dangerously-skip-permissions");
    }
    args.push(...(opts.extraArgs ?? []), "--", opts.prompt);

    const env: NodeJS.ProcessEnv = { ...process.env, PWD: opts.cwd };
    if (process.env.CLAUDE_SUBAGENT_ALLOW_API_KEY !== "1") {
      delete env.ANTHROPIC_API_KEY;
    }
    return { bin: resolveBin(), args, env };
  },

  parseStdoutLine: (line) => {
    const evt = parseJsonLine(line);
    if (!evt) return [];
    const externalSessionId = asString(evt.session_id);

    if (evt.type === "system" && evt.subtype === "init") {
      return [
        { type: "init", externalSessionId, cwd: asString(evt.cwd), model: asString(evt.model) },
      ];
    }
    if (evt.type === "result") return [parseResult(evt, externalSessionId)];
    if (evt.type === "assistant") {
      const events = parseAssistant(evt, externalSessionId);
      if (events.length > 0) return events;
    }
    return externalSessionId === undefined ? [] : [{ type: "session", externalSessionId }];
  },

  checkHealth: async (): Promise<JsonObject> => {
    const bin = resolveBin();
    const loginHint =
      "Run `docker exec -it agent-plane claude auth login` in a terminal to sign in with your Claude Max subscription.";
    const version = await runCli(bin, ["--version"]);
    if (!version.ok) {
      return {
        harness: "claude",
        bin,
        installed: false,
        version: null,
        logged_in: false,
        auth: null,
        login_hint: loginHint,
        error: `Could not execute the claude CLI: ${version.error ?? "unknown error"}`,
      };
    }

    // Exits non-zero when signed out but still prints its JSON.
    const { stdout } = await runCli(bin, ["auth", "status"]);
    let auth: JsonValue = stdout.trim() || null;
    const json = /\{[\s\S]*\}/.exec(stdout)?.[0];
    if (json !== undefined) {
      try {
        auth = JSON.parse(json) as JsonValue;
      } catch {
        // Keep the raw text.
      }
    }
    const loggedIn = isRecord(auth) && auth.loggedIn === true;
    return {
      harness: "claude",
      bin,
      installed: true,
      version: version.stdout.trim(),
      logged_in: loggedIn,
      auth,
      login_hint: loggedIn ? null : loginHint,
    };
  },

  getCliHelp: () => readCliHelp(resolveBin(), ["--help"]),

  isAuthFailureText: (text) =>
    /OAuth session expired|OAuth token (?:has )?expired|Failed to authenticate|Not logged in|authentication_failed/i.test(
      text
    ),

  authRemediation:
    "Claude Code inside agent-plane is not logged in or its OAuth token expired. Run `docker exec -it agent-plane claude auth login` on your Mac terminal once to authenticate your Claude Max subscription inside the container.",
};
