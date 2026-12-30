import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { JsonObject, JsonValue } from "../harnesses/types.ts";

// Source of truth for the SQLite schema. After changing it, run `pnpm run db:generate`.

export const workerSessions = sqliteTable(
  "worker_sessions",
  {
    /** Plane-owned `ses_<8hex>` ID. */
    session_id: text("session_id").primaryKey(),
    harness: text("harness").notNull(),
    /** The harness's own session ID, null until its first event reports one. */
    external_session_id: text("external_session_id"),
    role: text("role").notNull(),
    cwd: text("cwd").notNull(),
    model: text("model"),
    extra_args_json: text("extra_args_json", { mode: "json" })
      .$type<ReadonlyArray<string>>()
      .notNull()
      .default([]),
    last_job_id: text("last_job_id"),
    last_status: text("last_status"),
    updated_at_ms: integer("updated_at_ms").notNull(),
  },
  (table) => [index("idx_worker_sessions_external").on(table.harness, table.external_session_id)]
);

export const workerJobs = sqliteTable("worker_jobs", {
  job_id: text("job_id").primaryKey(),
  session_id: text("session_id"),
  harness: text("harness").notNull(),
  external_session_id: text("external_session_id"),
  role: text("role").notNull(),
  cwd: text("cwd").notNull(),
  model: text("model"),
  extra_args_json: text("extra_args_json", { mode: "json" })
    .$type<ReadonlyArray<string>>()
    .notNull()
    .default([]),
  status: text("status").notNull(),
  prompt: text("prompt").notNull(),
  result_text: text("result_text"),
  structured_output_json: text("structured_output_json", {
    mode: "json",
  }).$type<JsonValue | null>(),
  error_detail: text("error_detail"),
  num_turns: integer("num_turns"),
  tool_calls: integer("tool_calls").notNull().default(0),
  subagent_tool_calls: integer("subagent_tool_calls").notNull().default(0),
  stats_json: text("stats_json", { mode: "json" }).$type<JsonObject | null>(),
  files_touched_json: text("files_touched_json", { mode: "json" })
    .$type<ReadonlyArray<string>>()
    .notNull()
    .default([]),
  started_at_ms: integer("started_at_ms").notNull(),
  finished_at_ms: integer("finished_at_ms"),
});

export const workerJobEvents = sqliteTable(
  "worker_job_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    job_id: text("job_id").notNull(),
    at_ms: integer("at_ms").notNull(),
    kind: text("kind").notNull(),
    actor: text("actor"),
    tool: text("tool"),
    summary: text("summary"),
  },
  (table) => [index("idx_worker_job_events_job_id").on(table.job_id, table.id)]
);

export type SessionRow = typeof workerSessions.$inferSelect;
export type NewSessionRow = typeof workerSessions.$inferInsert;
export type JobRow = typeof workerJobs.$inferSelect;
export type NewJobRow = typeof workerJobs.$inferInsert;
/** An event as callers see it; the storage key and owning job are implied by the query. */
export type JobEventRow = Omit<typeof workerJobEvents.$inferSelect, "id" | "job_id">;
export type NewJobEventRow = typeof workerJobEvents.$inferInsert;
