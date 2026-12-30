import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const migration0001WorkerTables = Effect.gen(function* () {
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
});
