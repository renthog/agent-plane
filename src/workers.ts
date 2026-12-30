import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Context, Deferred, Duration, Effect, Layer } from "effect";
import { AgentDb, type JobEventRow, type JobRow, type SessionRow } from "./db.ts";
import {
  HARNESS_IDS,
  HARNESSES,
  type HarnessAdapter,
  type HarnessId,
  type HarnessStreamEvent,
  isHarnessId,
  type JsonObject,
  type JsonValue,
} from "./harnesses/index.ts";
import { toContainerPath, toHostViewPath, WORKSPACES_DIR } from "./paths.ts";

const asJson = (obj: JsonObject): JsonObject => obj;

export interface WorkerSpawnInput {
  readonly prompt: string;
  readonly harness?: HarnessId | undefined;
  readonly cwd?: string | undefined;
  readonly role?: string | undefined;
  readonly model?: string | undefined;
  readonly extra_args?: ReadonlyArray<string> | undefined;
  readonly wait_seconds?: number | undefined;
}

export interface WorkerMessageInput {
  readonly session_id: string;
  readonly prompt: string;
  readonly cwd?: string | undefined;
  readonly fork?: boolean | undefined;
  readonly model?: string | undefined;
  readonly extra_args?: ReadonlyArray<string> | undefined;
  readonly wait_seconds?: number | undefined;
}

export interface WorkerWaitInput {
  readonly job_ids?: ReadonlyArray<string> | undefined;
  readonly mode?: "any" | "all" | undefined;
  readonly wait_seconds?: number | undefined;
}

export interface WorkerManageInput {
  readonly action: "health" | "help" | "list" | "status" | "cancel";
  readonly harness?: HarnessId | undefined;
  readonly target_id?: string | undefined;
}

interface LiveJob {
  readonly jobId: string;
  /** Plane-owned `ses_...` ID. */
  readonly sessionId: string;
  readonly adapter: HarnessAdapter;
  externalSessionId: string | null;
  readonly role: string;
  readonly prompt: string;
  cwd: string;
  model: string | null;
  readonly extraArgs: ReadonlyArray<string>;
  status: "running" | "completed" | "error" | "cancelled";
  readonly startedAtMs: number;
  /** Set once the process is gone. A cancelled job can still be shutting down. */
  finishedAtMs: number | null;
  initialized: boolean;
  resultText: string | null;
  /** Lead text only, used as the result when the harness reports none. */
  responseText: string | null;
  /** Newest text from any agent, for progress display. */
  latestAssistantText: string | null;
  structuredOutput: JsonValue | null;
  failure: string | null;
  authFailed: boolean;
  errorDetail: string | null;
  numTurns: number | null;
  stats: JsonObject | null;
  permissionDenials: ReadonlyArray<JsonValue>;
  readonly filesTouched: Set<string>;
  toolCalls: number;
  subagentToolCalls: number;
  readonly activity: Array<JobEventRow>;
  stderrTail: string;
  child: ChildProcess | null;
  readonly done: Deferred.Deferred<void>;
}

export interface WorkerSupervisorShape {
  readonly spawn: (input: WorkerSpawnInput) => Effect.Effect<JsonObject>;
  readonly message: (input: WorkerMessageInput) => Effect.Effect<JsonObject>;
  readonly wait: (input: WorkerWaitInput) => Effect.Effect<JsonObject>;
  readonly manage: (input: WorkerManageInput) => Effect.Effect<JsonObject>;
}

export const WorkerSupervisor = Context.Service<WorkerSupervisorShape>(
  "agent-plane/WorkerSupervisor"
);

const DEFAULT_HARNESS: HarnessId = "claude";
const DEFAULT_ROLE = "Worker";
const MAX_ACTIVITY = 80;
const MAX_STDERR = 8000;
const MAX_LATEST_TEXT = 600;
/** Keep below Antigravity's 180s MCP HTTP RPC deadline so waits return cleanly. */
const MAX_WAIT_SECONDS = 120;
const KILL_GRACE_MS = 3000;
/** How long to wait for output streams to close once the process has exited. */
const EXIT_DRAIN_MS = 5000;

const newId = (prefix: "job" | "ses"): string => `${prefix}_${randomUUID().slice(0, 8)}`;

const errorJson = (error: string): JsonObject => ({ status: "error", error });

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

const parseExtraArgs = (json: string): ReadonlyArray<string> => {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === "string") : [];
  } catch {
    return [];
  }
};

const killProcessGroup = (child: ChildProcess | null): void => {
  const pid = child?.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, KILL_GRACE_MS).unref();
};

const toJobRow = (job: LiveJob): JobRow => ({
  job_id: job.jobId,
  session_id: job.sessionId,
  harness: job.adapter.id,
  external_session_id: job.externalSessionId,
  role: job.role,
  cwd: job.cwd,
  model: job.model,
  extra_args_json: JSON.stringify(job.extraArgs),
  status: job.status,
  prompt: job.prompt,
  result_text: job.resultText,
  structured_output_json:
    job.structuredOutput !== null ? JSON.stringify(job.structuredOutput) : null,
  error_detail: job.errorDetail,
  num_turns: job.numTurns,
  tool_calls: job.toolCalls,
  subagent_tool_calls: job.subagentToolCalls,
  stats_json: job.stats ? JSON.stringify(job.stats) : null,
  files_touched_json: JSON.stringify(Array.from(job.filesTouched)),
  started_at_ms: job.startedAtMs,
  finished_at_ms: job.finishedAtMs,
});

const toSessionRow = (job: LiveJob): SessionRow => ({
  session_id: job.sessionId,
  harness: job.adapter.id,
  external_session_id: job.externalSessionId,
  role: job.role,
  cwd: job.cwd,
  model: job.model,
  extra_args_json: JSON.stringify(job.extraArgs),
  last_job_id: job.jobId,
  last_status: job.status,
  updated_at_ms: Date.now(),
});

const serializeEvents = (events: ReadonlyArray<JobEventRow>): ReadonlyArray<JsonObject> =>
  events.map((e) => ({
    at_ms: e.at_ms,
    kind: e.kind,
    actor: e.actor,
    tool: e.tool,
    summary: e.summary,
  }));

/** Fields shared by live and persisted jobs. */
const serializeJobRow = (row: JobRow): Record<string, JsonValue> => {
  const files = JSON.parse(row.files_touched_json) as ReadonlyArray<string>;
  const out: Record<string, JsonValue> = {
    status: row.status,
    job_id: row.job_id,
    session_id: row.session_id,
    external_session_id: row.external_session_id,
    harness: row.harness,
    role: row.role,
    container_cwd: row.cwd,
    host_view_cwd: toHostViewPath(row.cwd),
    model: row.model,
    extra_args: parseExtraArgs(row.extra_args_json),
    elapsed_ms: (row.finished_at_ms ?? Date.now()) - row.started_at_ms,
    num_turns: row.num_turns,
    tool_calls: row.tool_calls,
    subagent_tool_calls: row.subagent_tool_calls,
    files_touched: files,
    host_files_touched: files.map(toHostViewPath).filter((f): f is string => f !== null),
  };
  if (row.stats_json) out.stats = JSON.parse(row.stats_json) as JsonValue;
  if (row.status === "completed") {
    out.result = row.result_text ?? "";
    if (row.structured_output_json) {
      out.structured_output = JSON.parse(row.structured_output_json) as JsonValue;
    }
  } else if (row.error_detail !== null) {
    out.error = row.error_detail;
  }
  return out;
};

const serializeLiveJob = (job: LiveJob): JsonObject => {
  const out = serializeJobRow(toJobRow(job));
  if (job.permissionDenials.length > 0) out.permission_denials = job.permissionDenials;
  if (job.status === "running") {
    out.note =
      "Job is running in the background inside agent-plane. Call worker_wait with job_id or worker_manage(action='cancel').";
  }
  if (job.status !== "completed" && job.latestAssistantText) {
    out.latest_assistant_text = job.latestAssistantText;
  }
  const stderr = job.stderrTail.trim();
  if (job.status === "error" && stderr) out.stderr_tail = stderr.slice(-1500);
  out.recent_activity = serializeEvents(job.activity.slice(-15));
  return out;
};

const serializeSession = (row: SessionRow): JsonObject => ({
  session_id: row.session_id,
  external_session_id: row.external_session_id,
  harness: row.harness,
  role: row.role,
  container_cwd: row.cwd,
  host_view_cwd: toHostViewPath(row.cwd),
  model: row.model,
  extra_args: parseExtraArgs(row.extra_args_json),
  last_job_id: row.last_job_id,
  last_status: row.last_status,
  updated_at_ms: row.updated_at_ms,
});

const makeWorkerSupervisor = Effect.gen(function* () {
  const db = yield* AgentDb;
  const liveJobs = new Map<string, LiveJob>();

  // Terminate every running worker process tree and drain final SQLite writes before AgentDb closes.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const pending = Array.from(liveJobs.values()).filter((j) => j.finishedAtMs === null);
      for (const job of pending) {
        if (job.status === "running") {
          job.status = "cancelled";
        }
        killProcessGroup(job.child);
      }
      if (pending.length > 0) {
        yield* Effect.raceFirst(
          Effect.all(
            pending.map((j) => Deferred.await(j.done)),
            { concurrency: "unbounded" }
          ).pipe(Effect.asVoid),
          Effect.sleep(Duration.millis(KILL_GRACE_MS + 500))
        );
      }
    })
  );

  const persist = (job: LiveJob): Effect.Effect<void> =>
    Effect.suspend(() => db.updateJob(toJobRow(job))).pipe(
      Effect.andThen(Effect.suspend(() => db.upsertSession(toSessionRow(job))))
    );

  const recordEvent = (job: LiveJob, evt: Omit<JobEventRow, "at_ms">): void => {
    const row: JobEventRow = { at_ms: Date.now() - job.startedAtMs, ...evt };
    job.activity.push(row);
    if (job.activity.length > MAX_ACTIVITY) job.activity.shift();
    Effect.runFork(db.appendJobEvent(job.jobId, row));
  };

  const applyEvent = (job: LiveJob, evt: HarnessStreamEvent): void => {
    if (evt.externalSessionId && evt.externalSessionId !== job.externalSessionId) {
      const authoritative = evt.type === "init" || evt.type === "result";
      if (job.externalSessionId === null || authoritative) {
        job.externalSessionId = evt.externalSessionId;
        // Saved right away so the session stays resumable if the plane restarts.
        Effect.runFork(persist(job));
      }
    }

    switch (evt.type) {
      case "session":
        return;
      case "init": {
        if (evt.cwd) job.cwd = evt.cwd;
        if (evt.model) job.model = evt.model;
        recordEvent(job, {
          kind: job.initialized ? "step" : "init",
          actor: "system",
          tool: null,
          summary: `model=${job.model ?? "default"} cwd=${job.cwd}`,
        });
        if (!job.initialized) Effect.runFork(persist(job));
        job.initialized = true;
        return;
      }
      case "tool_use": {
        job.toolCalls += 1;
        if (evt.isSubagent) job.subagentToolCalls += 1;
        if (evt.fileTouched) job.filesTouched.add(path.resolve(job.cwd, evt.fileTouched));
        recordEvent(job, {
          kind: "tool_use",
          actor: evt.actor,
          tool: evt.tool,
          summary: evt.summary,
        });
        return;
      }
      case "text": {
        job.latestAssistantText =
          evt.text.length > MAX_LATEST_TEXT
            ? `${evt.text.slice(0, MAX_LATEST_TEXT - 3)}...`
            : evt.text;
        if (!evt.isSubagent) {
          job.responseText =
            evt.accumulate && job.responseText !== null
              ? `${job.responseText}\n\n${evt.text}`
              : evt.text;
        }
        return;
      }
      case "auth_failure":
        job.authFailed = true;
        return;
      case "result": {
        if (evt.structuredOutput !== undefined) job.structuredOutput = evt.structuredOutput;
        if (evt.numTurns !== undefined) job.numTurns = evt.numTurns;
        if (evt.stats) job.stats = evt.stats;
        if (evt.permissionDenials) job.permissionDenials = evt.permissionDenials;
        if (evt.isError) {
          // The status changes only when the process exits, so waiters see the final state.
          job.failure = evt.text ?? `${job.adapter.id} reported an error`;
          recordEvent(job, { kind: "error", actor: "system", tool: null, summary: job.failure });
        } else {
          job.failure = null;
          job.resultText = evt.text;
        }
        return;
      }
    }
  };

  const finalize = (
    job: LiveJob,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error
  ): void => {
    if (job.finishedAtMs !== null) return;
    job.finishedAtMs = Date.now();
    job.resultText ??= job.responseText;

    if (job.status !== "cancelled") {
      const { adapter } = job;
      let failure: string | null = null;
      if (spawnError) {
        failure = `Failed to execute ${adapter.id} CLI: ${spawnError.message}`;
      } else if (job.failure !== null) {
        failure = job.failure;
      } else if (code !== 0) {
        failure =
          job.stderrTail.trim() ||
          job.resultText ||
          `${adapter.id} exited with code ${String(code)}${signal ? ` (${signal})` : ""}`;
      } else if (job.authFailed) {
        failure = job.resultText ?? "Authentication failed";
      }

      if (failure === null) {
        job.status = "completed";
      } else {
        job.status = "error";
        const isAuth = !spawnError && (job.authFailed || adapter.isAuthFailureText(failure));
        job.errorDetail = isAuth
          ? `${adapter.authRemediation}\nOriginal error: ${failure}`
          : failure;
      }
    }

    // Waiters resume only after the final state is stored.
    Effect.runFork(persist(job).pipe(Effect.andThen(Deferred.succeed(job.done, undefined))));
  };

  const startProcess = (job: LiveJob, resume: { readonly id?: string; readonly fork: boolean }) => {
    let child: ChildProcess;
    try {
      const spec = job.adapter.buildSpawnSpec({
        prompt: job.prompt,
        cwd: job.cwd,
        role: job.role,
        model: job.model ?? undefined,
        extraArgs: job.extraArgs,
        resumeExternalSessionId: resume.id,
        fork: resume.fork,
      });
      child = spawn(spec.bin, [...spec.args], {
        cwd: job.cwd,
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (cause) {
      // Thrown synchronously for arguments the OS cannot accept, such as NUL bytes.
      finalize(job, null, null, toError(cause));
      return;
    }
    job.child = child;

    if (child.stdout) {
      readline
        .createInterface({ input: child.stdout, crlfDelay: Infinity })
        .on("line", (line) => {
          for (const evt of job.adapter.parseStdoutLine(line)) applyEvent(job, evt);
        });
    }
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      job.stderrTail = (job.stderrTail + chunk).slice(-MAX_STDERR);
    });

    child.on("error", (err) => finalize(job, null, null, err));
    child.on("close", (code, signal) => finalize(job, code, signal));
    // `close` never fires if a detached grandchild keeps the output pipes open.
    child.on("exit", (code, signal) => {
      setTimeout(() => finalize(job, code, signal), EXIT_DRAIN_MS).unref();
    });
  };

  /** Matches a job ID, plane session ID, or harness session ID. */
  const findActive = (id: string): LiveJob | null => {
    for (const job of liveJobs.values()) {
      if (
        job.finishedAtMs === null &&
        (job.jobId === id || job.sessionId === id || job.externalSessionId === id)
      ) {
        return job;
      }
    }
    return null;
  };

  const launch = (opts: {
    readonly adapter: HarnessAdapter;
    readonly sessionId: string;
    readonly prompt: string;
    readonly cwd: string | undefined;
    readonly role: string;
    readonly model: string | null;
    readonly extraArgs: ReadonlyArray<string>;
    readonly resumeExternalSessionId?: string;
    readonly fork?: boolean | undefined;
  }): Effect.Effect<LiveJob, Error> =>
    Effect.gen(function* () {
      const cwd = toContainerPath(opts.cwd);
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
        return yield* Effect.fail(
          new Error(`Working directory does not exist inside agent-plane container: ${cwd}`)
        );
      }

      const done = yield* Deferred.make<void>();
      // No yields between this check and registering the job, so two concurrent
      // messages cannot both resume the same session.
      const active = findActive(opts.sessionId);
      if (active) {
        return yield* Effect.fail(
          new Error(
            `Session ${opts.sessionId} currently has a running job (${active.jobId}). Use worker_wait, cancel it, or pass fork=true.`
          )
        );
      }
      const fork = opts.fork === true;
      const job: LiveJob = {
        jobId: newId("job"),
        sessionId: opts.sessionId,
        adapter: opts.adapter,
        externalSessionId: fork ? null : (opts.resumeExternalSessionId ?? null),
        role: opts.role,
        prompt: opts.prompt,
        cwd,
        model: opts.model,
        extraArgs: opts.extraArgs,
        status: "running",
        startedAtMs: Date.now(),
        finishedAtMs: null,
        initialized: false,
        resultText: null,
        responseText: null,
        latestAssistantText: null,
        structuredOutput: null,
        failure: null,
        authFailed: false,
        errorDetail: null,
        numTurns: null,
        stats: null,
        permissionDenials: [],
        filesTouched: new Set<string>(),
        toolCalls: 0,
        subagentToolCalls: 0,
        activity: [],
        stderrTail: "",
        child: null,
        done,
      };
      liveJobs.set(job.jobId, job);

      yield* db.insertJob(toJobRow(job));
      yield* db.upsertSession(toSessionRow(job));
      if (job.status === "running") {
        startProcess(job, {
          ...(opts.resumeExternalSessionId ? { id: opts.resumeExternalSessionId } : {}),
          fork,
        });
      } else {
        // Cancelled before the process started.
        finalize(job, null, null);
      }
      return job;
    }).pipe(Effect.uninterruptible);

  const awaitJobWindow = (job: LiveJob, waitSeconds = 60): Effect.Effect<JsonObject> => {
    const clamped = Math.max(0, Math.min(MAX_WAIT_SECONDS, waitSeconds));
    const window = clamped === 0 ? Duration.millis(150) : Duration.seconds(clamped);
    return Effect.raceFirst(Deferred.await(job.done), Effect.sleep(window)).pipe(
      Effect.map(() => serializeLiveJob(job))
    );
  };

  /** Resolves a job ID to its session, otherwise a plane or harness session ID. */
  const findSession = (id: string): Effect.Effect<SessionRow | null> =>
    Effect.gen(function* () {
      const session = yield* db.findSessionByIdOrExternal(id);
      if (session) return session;
      const job = yield* db.getJob(id);
      return job?.session_id ? yield* db.getSession(job.session_id) : null;
    });

  const health = (harness: HarnessId | undefined): Effect.Effect<JsonObject> =>
    Effect.promise(async () => {
      const ids = harness ? [harness] : HARNESS_IDS;
      const reports = await Promise.all(
        ids.map(async (id) => [id, await HARNESSES[id].checkHealth()] as const)
      );
      return {
        container: "agent-plane",
        uid: process.getuid?.() ?? null,
        gid: process.getgid?.() ?? null,
        workspaces_container_dir: WORKSPACES_DIR,
        workspaces_host_view: toHostViewPath(WORKSPACES_DIR),
        harnesses: Object.fromEntries(reports),
      };
    });

  const help = (harness: HarnessId): Effect.Effect<JsonObject> =>
    Effect.tryPromise({ try: () => HARNESSES[harness].getCliHelp(), catch: toError }).pipe(
      Effect.map((text) => asJson({ harness, help: text })),
      Effect.catch((err: Error) =>
        Effect.succeed(
          asJson({ ...errorJson(`Could not read ${harness} CLI help: ${err.message}`), harness })
        )
      )
    );

  const list = (harness: HarnessId | undefined): Effect.Effect<JsonObject> =>
    Effect.gen(function* () {
      const jobs = yield* db.listJobs(25, harness);
      const sessions = yield* db.listSessions(25, harness);
      return {
        running_jobs: Array.from(liveJobs.values()).filter(
          (j) => j.status === "running" && (harness === undefined || j.adapter.id === harness)
        ).length,
        recent_jobs: jobs.map((r) => ({
          job_id: r.job_id,
          session_id: r.session_id,
          external_session_id: r.external_session_id,
          harness: r.harness,
          role: r.role,
          status: r.status,
          container_cwd: r.cwd,
          host_view_cwd: toHostViewPath(r.cwd),
          model: r.model,
          tool_calls: r.tool_calls,
          subagent_tool_calls: r.subagent_tool_calls,
          started_at_ms: r.started_at_ms,
          finished_at_ms: r.finished_at_ms,
        })),
        sessions: sessions.map(serializeSession),
      };
    });

  const status = (targetId: string): Effect.Effect<JsonObject> =>
    Effect.gen(function* () {
      const live = liveJobs.get(targetId);
      if (live) return serializeLiveJob(live);
      const row = yield* db.getJob(targetId);
      if (row) {
        const events = yield* db.getJobEvents(row.job_id, 60);
        return { ...serializeJobRow(row), events: serializeEvents(events) };
      }
      const session = yield* db.findSessionByIdOrExternal(targetId);
      return session
        ? serializeSession(session)
        : errorJson(`No job or session found for '${targetId}'.`);
    });

  const cancel = (targetId: string): JsonObject => {
    const job = findActive(targetId);
    if (!job || job.status !== "running") {
      return {
        cancelled: false,
        note: `No active running job found matching '${targetId}'.`,
      };
    }
    job.status = "cancelled";
    killProcessGroup(job.child);
    return {
      cancelled: true,
      job_id: job.jobId,
      session_id: job.sessionId,
      external_session_id: job.externalSessionId,
      harness: job.adapter.id,
      status: job.status,
    };
  };

  const recoverAsJson = (eff: Effect.Effect<JsonObject, Error>): Effect.Effect<JsonObject> =>
    eff.pipe(Effect.catch((err: Error) => Effect.succeed(errorJson(err.message))));

  const service: WorkerSupervisorShape = {
    spawn: (input) =>
      launch({
        adapter: HARNESSES[input.harness ?? DEFAULT_HARNESS],
        sessionId: newId("ses"),
        prompt: input.prompt,
        cwd: input.cwd,
        role: input.role ?? DEFAULT_ROLE,
        model: input.model ?? null,
        extraArgs: input.extra_args ?? [],
      }).pipe(
        Effect.flatMap((job) => awaitJobWindow(job, input.wait_seconds)),
        recoverAsJson
      ),

    message: (input) =>
      Effect.gen(function* () {
        const session = yield* findSession(input.session_id);
        if (!session) return errorJson(`No worker session found for '${input.session_id}'.`);
        if (!isHarnessId(session.harness)) {
          return errorJson(
            `Session ${session.session_id} uses unsupported harness '${session.harness}'.`
          );
        }
        if (!session.external_session_id) {
          return errorJson(
            `Session ${session.session_id} has no ${session.harness} session to resume: its first job has not reported one (last status: ${session.last_status ?? "unknown"}).`
          );
        }
        const job = yield* launch({
          adapter: HARNESSES[session.harness],
          sessionId: input.fork ? newId("ses") : session.session_id,
          prompt: input.prompt,
          cwd: input.cwd ?? session.cwd,
          role: session.role,
          model: input.model ?? session.model,
          extraArgs: input.extra_args ?? parseExtraArgs(session.extra_args_json),
          resumeExternalSessionId: session.external_session_id,
          fork: input.fork,
        });
        return yield* awaitJobWindow(job, input.wait_seconds);
      }).pipe(recoverAsJson),

    wait: (input) =>
      Effect.gen(function* () {
        const targets: ReadonlyArray<LiveJob> =
          input.job_ids && input.job_ids.length > 0
            ? input.job_ids
                .map((id) => liveJobs.get(id))
                .filter((j): j is LiveJob => j !== undefined)
            : Array.from(liveJobs.values()).filter((j) => j.status === "running");

        if (targets.length === 0) {
          return asJson({
            running_count: 0,
            jobs: [],
            note: "No matching in-memory running jobs.",
          });
        }

        const pending = targets.filter((j) => j.status === "running");
        if (pending.length > 0) {
          const waits = pending.map((j) => Deferred.await(j.done));
          const waiter =
            input.mode === "all"
              ? Effect.all(waits, { concurrency: "unbounded" }).pipe(Effect.asVoid)
              : Effect.raceAll(waits);
          const seconds = Math.max(1, Math.min(MAX_WAIT_SECONDS, input.wait_seconds ?? 90));
          yield* Effect.raceFirst(waiter, Effect.sleep(Duration.seconds(seconds)));
        }

        const count = (s: LiveJob["status"]) => targets.filter((j) => j.status === s).length;
        return asJson({
          running_count: count("running"),
          completed_count: count("completed"),
          error_count: count("error"),
          jobs: targets.map(serializeLiveJob),
        });
      }),

    manage: (input) => {
      switch (input.action) {
        case "health":
          return health(input.harness);
        case "help":
          return help(input.harness ?? DEFAULT_HARNESS);
        case "list":
          return list(input.harness);
        case "status":
          return input.target_id
            ? status(input.target_id)
            : Effect.succeed(errorJson("`target_id` is required for status."));
        case "cancel": {
          const targetId = input.target_id;
          return targetId
            ? Effect.sync(() => cancel(targetId))
            : Effect.succeed(errorJson("`target_id` is required for cancel."));
        }
      }
    },
  };

  return service;
});

/** Requires `AgentDb`; `main.ts` provides the one instance shared with the status routes. */
export const WorkerSupervisorLive = Layer.effect(WorkerSupervisor, makeWorkerSupervisor);
