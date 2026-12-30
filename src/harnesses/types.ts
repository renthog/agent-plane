import type { Schema } from "effect";

export type JsonValue = Schema.Json;
export type JsonObject = { readonly [key: string]: JsonValue };

export const HARNESS_IDS = ["claude", "opencode"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

interface StreamEventBase {
  /** The harness's own session ID, when the source line carried one. */
  readonly externalSessionId?: string | undefined;
}

/** Start of a session, turn or step. A single run may emit several. */
export interface HarnessInitEvent extends StreamEventBase {
  readonly type: "init";
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
}

/** A line whose only useful content is its session ID. */
export interface HarnessSessionEvent extends StreamEventBase {
  readonly type: "session";
  readonly externalSessionId: string;
}

export interface HarnessToolUseEvent extends StreamEventBase {
  readonly type: "tool_use";
  /** `lead`, or `subagent:<suffix>` for a nested agent. */
  readonly actor: string;
  readonly isSubagent: boolean;
  readonly tool: string;
  readonly summary: string;
  /** Path as the tool reported it, only for tools that modify files. */
  readonly fileTouched?: string | undefined;
}

export interface HarnessTextEvent extends StreamEventBase {
  readonly type: "text";
  readonly actor: string;
  readonly isSubagent: boolean;
  readonly text: string;
  /**
   * True when the harness emits no final result, so the response is the
   * concatenation of its text events. False when the latest text supersedes.
   */
  readonly accumulate: boolean;
}

export interface HarnessAuthFailureEvent extends StreamEventBase {
  readonly type: "auth_failure";
}

/** Outcome of a run. The last one before the process exits wins. */
export interface HarnessResultEvent extends StreamEventBase {
  readonly type: "result";
  readonly isError: boolean;
  /** Response text, or the error message when `isError`. */
  readonly text: string | null;
  readonly structuredOutput?: JsonValue | undefined;
  readonly numTurns?: number | undefined;
  readonly stats?: JsonObject | undefined;
  readonly permissionDenials?: ReadonlyArray<JsonValue> | undefined;
}

export type HarnessStreamEvent =
  | HarnessInitEvent
  | HarnessSessionEvent
  | HarnessToolUseEvent
  | HarnessTextEvent
  | HarnessAuthFailureEvent
  | HarnessResultEvent;

export interface HarnessSpawnOptions {
  readonly prompt: string;
  readonly cwd: string;
  readonly role: string;
  readonly model?: string | undefined;
  /** Passed to the CLI verbatim; the plane never translates flags. */
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly resumeExternalSessionId?: string | undefined;
  readonly fork?: boolean | undefined;
}

export interface HarnessSpawnSpec {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly resolveBin: () => string;
  readonly buildSpawnSpec: (opts: HarnessSpawnOptions) => HarnessSpawnSpec;
  /** Stateless. Returns no events for lines that are not recognised. */
  readonly parseStdoutLine: (line: string) => ReadonlyArray<HarnessStreamEvent>;
  /** Never rejects; an unusable CLI is reported as `installed: false`. */
  readonly checkHealth: () => Promise<JsonObject>;
  /** Rejects when the CLI cannot be executed. */
  readonly getCliHelp: () => Promise<string>;
  /** Only meaningful for text from a failed run. */
  readonly isAuthFailureText: (text: string) => boolean;
  readonly authRemediation: string;
}
