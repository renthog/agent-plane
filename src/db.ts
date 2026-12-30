import fs from "node:fs";
import path from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

const DATA_DIR = process.env.DATA_DIR ?? "/data";
const DB_PATH = process.env.SQLITE_PATH ?? path.join(DATA_DIR, "agent-plane.sqlite");

export interface SessionRow {
  /** Plane-owned `ses_<8hex>` ID. */
  readonly session_id: string;
  readonly harness: string;
  /** The harness's own session ID, null until its first event reports one. */
  readonly external_session_id: string | null;
  readonly role: string;
  readonly cwd: string;
  readonly model: string | null;
  readonly extra_args_json: string;
  readonly last_job_id: string | null;
  readonly last_status: string | null;
  readonly updated_at_ms: number;
}

export interface JobRow {
  readonly job_id: string;
  readonly session_id: string | null;
  readonly harness: string;
  readonly external_session_id: string | null;
  readonly role: string;
  readonly cwd: string;
  readonly model: string | null;
  readonly extra_args_json: string;
  readonly status: string;
  readonly prompt: string;
  readonly result_text: string | null;
  readonly structured_output_json: string | null;
  readonly error_detail: string | null;
  readonly num_turns: number | null;
  readonly tool_calls: number;
  readonly subagent_tool_calls: number;
  readonly stats_json: string | null;
  readonly files_touched_json: string;
  readonly started_at_ms: number;
  readonly finished_at_ms: number | null;
}

export interface JobEventRow {
  readonly at_ms: number;
  readonly kind: string;
  readonly actor: string | null;
  readonly tool: string | null;
  readonly summary: string | null;
}

export interface AgentDbShape {
  readonly upsertSession: (row: SessionRow) => Effect.Effect<void>;
  readonly getSession: (sessionId: string) => Effect.Effect<SessionRow | null>;
  /** Accepts a plane-owned ID or a raw harness session ID; the plane-owned match wins. */
  readonly findSessionByIdOrExternal: (id: string) => Effect.Effect<SessionRow | null>;
  readonly listSessions: (
    limit?: number,
    harness?: string | undefined
  ) => Effect.Effect<ReadonlyArray<SessionRow>>;
  readonly insertJob: (row: JobRow) => Effect.Effect<void>;
  readonly updateJob: (row: JobRow) => Effect.Effect<void>;
  readonly getJob: (jobId: string) => Effect.Effect<JobRow | null>;
  readonly listJobs: (
    limit?: number,
    harness?: string | undefined
  ) => Effect.Effect<ReadonlyArray<JobRow>>;
  readonly appendJobEvent: (jobId: string, evt: JobEventRow) => Effect.Effect<void>;
  readonly getJobEvents: (jobId: string, limit?: number) => Effect.Effect<ReadonlyArray<JobEventRow>>;
}

export const AgentDb = Context.Service<AgentDbShape>("agent-plane/AgentDb");

const makeSqliteLayer = (filename: string) =>
  Layer.unwrap(
    Effect.sync(() => {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      return SqliteClient.layer({ filename });
    })
  );

const makeAgentDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS worker_sessions (
      session_id TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      external_session_id TEXT,
      role TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model TEXT,
      extra_args_json TEXT NOT NULL DEFAULT '[]',
      last_job_id TEXT,
      last_status TEXT,
      updated_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS worker_jobs (
      job_id TEXT PRIMARY KEY,
      session_id TEXT,
      harness TEXT NOT NULL,
      external_session_id TEXT,
      role TEXT NOT NULL,
      cwd TEXT NOT NULL,
      model TEXT,
      extra_args_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      result_text TEXT,
      structured_output_json TEXT,
      error_detail TEXT,
      num_turns INTEGER,
      tool_calls INTEGER NOT NULL DEFAULT 0,
      subagent_tool_calls INTEGER NOT NULL DEFAULT 0,
      stats_json TEXT,
      files_touched_json TEXT NOT NULL DEFAULT '[]',
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS worker_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT,
      tool TEXT,
      summary TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_worker_sessions_external
    ON worker_sessions (harness, external_session_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_worker_job_events_job_id
    ON worker_job_events (job_id, id)
  `;

  // Mark any leftover in-flight jobs from a previous container restart as interrupted.
  const now = Date.now();
  yield* sql`
    UPDATE worker_jobs
    SET status = 'interrupted',
        error_detail = COALESCE(error_detail, 'Container restarted while job was running'),
        finished_at_ms = COALESCE(finished_at_ms, ${now})
    WHERE status = 'running'
  `;
  yield* sql`
    UPDATE worker_sessions SET last_status = 'interrupted' WHERE last_status = 'running'
  `;

  const ignoreSqlError = <A>(eff: Effect.Effect<A, unknown>): Effect.Effect<void> =>
    eff.pipe(
      Effect.asVoid,
      Effect.catch((err: unknown) =>
        Effect.sync(() => {
          console.error("[AgentDb] SQLite write error:", err);
        })
      )
    );

  const service: AgentDbShape = {
    upsertSession: (row) =>
      ignoreSqlError(sql`
        INSERT INTO worker_sessions (
          session_id, harness, external_session_id, role, cwd, model, extra_args_json,
          last_job_id, last_status, updated_at_ms
        ) VALUES (
          ${row.session_id}, ${row.harness}, ${row.external_session_id}, ${row.role}, ${row.cwd},
          ${row.model}, ${row.extra_args_json}, ${row.last_job_id},
          ${row.last_status}, ${row.updated_at_ms}
        )
        ON CONFLICT(session_id) DO UPDATE SET
          harness = excluded.harness,
          external_session_id = COALESCE(
            excluded.external_session_id, worker_sessions.external_session_id
          ),
          role = excluded.role,
          cwd = excluded.cwd,
          model = COALESCE(excluded.model, worker_sessions.model),
          extra_args_json = excluded.extra_args_json,
          last_job_id = excluded.last_job_id,
          last_status = excluded.last_status,
          updated_at_ms = excluded.updated_at_ms
      `),

    getSession: (sessionId) =>
      sql<SessionRow>`
        SELECT * FROM worker_sessions
        WHERE session_id = ${sessionId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orElseSucceed(() => null)
      ),

    findSessionByIdOrExternal: (id) =>
      sql<SessionRow>`
        SELECT * FROM worker_sessions
        WHERE session_id = ${id} OR external_session_id = ${id}
        ORDER BY (session_id = ${id}) DESC, updated_at_ms DESC
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orElseSucceed(() => null)
      ),

    listSessions: (limit = 30, harness) =>
      sql<SessionRow>`
        SELECT * FROM worker_sessions
        WHERE ${harness ?? null} IS NULL OR harness = ${harness ?? null}
        ORDER BY updated_at_ms DESC
        LIMIT ${limit}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SessionRow>)),

    insertJob: (row) =>
      ignoreSqlError(sql`
        INSERT INTO worker_jobs (
          job_id, session_id, harness, external_session_id, role, cwd, model, extra_args_json,
          status, prompt,
          result_text, structured_output_json, error_detail, num_turns, tool_calls,
          subagent_tool_calls, stats_json, files_touched_json, started_at_ms, finished_at_ms
        ) VALUES (
          ${row.job_id}, ${row.session_id}, ${row.harness}, ${row.external_session_id},
          ${row.role}, ${row.cwd}, ${row.model}, ${row.extra_args_json},
          ${row.status}, ${row.prompt}, ${row.result_text},
          ${row.structured_output_json}, ${row.error_detail}, ${row.num_turns},
          ${row.tool_calls}, ${row.subagent_tool_calls}, ${row.stats_json},
          ${row.files_touched_json}, ${row.started_at_ms}, ${row.finished_at_ms}
        )
      `),

    updateJob: (row) =>
      ignoreSqlError(sql`
        UPDATE worker_jobs
        SET session_id = ${row.session_id},
            external_session_id = ${row.external_session_id},
            cwd = ${row.cwd},
            model = ${row.model},
            status = ${row.status},
            result_text = ${row.result_text},
            structured_output_json = ${row.structured_output_json},
            error_detail = ${row.error_detail},
            num_turns = ${row.num_turns},
            tool_calls = ${row.tool_calls},
            subagent_tool_calls = ${row.subagent_tool_calls},
            stats_json = ${row.stats_json},
            files_touched_json = ${row.files_touched_json},
            finished_at_ms = ${row.finished_at_ms}
        WHERE job_id = ${row.job_id}
      `),

    getJob: (jobId) =>
      sql<JobRow>`
        SELECT * FROM worker_jobs WHERE job_id = ${jobId} LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orElseSucceed(() => null)
      ),

    listJobs: (limit = 30, harness) =>
      sql<JobRow>`
        SELECT * FROM worker_jobs
        WHERE ${harness ?? null} IS NULL OR harness = ${harness ?? null}
        ORDER BY started_at_ms DESC
        LIMIT ${limit}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<JobRow>)),

    appendJobEvent: (jobId, evt) =>
      ignoreSqlError(sql`
        INSERT INTO worker_job_events (job_id, at_ms, kind, actor, tool, summary)
        VALUES (${jobId}, ${evt.at_ms}, ${evt.kind}, ${evt.actor}, ${evt.tool}, ${evt.summary})
      `),

    getJobEvents: (jobId, limit = 60) =>
      sql<JobEventRow>`
        SELECT at_ms, kind, actor, tool, summary
        FROM worker_job_events
        WHERE job_id = ${jobId}
        ORDER BY id DESC
        LIMIT ${limit}
      `.pipe(
        Effect.map((rows) => [...rows].reverse()),
        Effect.orElseSucceed(() => [] as ReadonlyArray<JobEventRow>)
      ),
  };

  return service;
});

export const makeAgentDbLayer = (filename: string) =>
  Layer.effect(AgentDb, makeAgentDb).pipe(Layer.provide(makeSqliteLayer(filename)));

export const AgentDbLive = makeAgentDbLayer(DB_PATH);
