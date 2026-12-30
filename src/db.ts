import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { desc, eq, or, sql } from "drizzle-orm";
import * as SQLiteNodeDrizzle from "drizzle-orm/effect-sqlite-node";
import { migrate } from "drizzle-orm/effect-sqlite-node/migrator";
import { Context, Effect, Layer } from "effect";
import {
  type JobEventRow,
  type JobRow,
  type SessionRow,
  workerJobEvents,
  workerJobs,
  workerSessions,
} from "./db/schema.ts";

export type {
  JobEventRow,
  JobRow,
  NewJobEventRow,
  NewJobRow,
  NewSessionRow,
  SessionRow,
} from "./db/schema.ts";

const DATA_DIR = process.env.DATA_DIR ?? "/data";
const DB_PATH = process.env.SQLITE_PATH ?? path.join(DATA_DIR, "agent-plane.sqlite");
/** Resolved from this file so migrations are found whatever the working directory is. */
const MIGRATIONS_DIR = fileURLToPath(new URL("../drizzle", import.meta.url));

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
  const db = yield* SQLiteNodeDrizzle.makeWithDefaults();
  yield* migrate(db, { migrationsFolder: MIGRATIONS_DIR });

  // Mark any leftover in-flight jobs from a previous container restart as interrupted.
  yield* db
    .update(workerJobs)
    .set({
      status: "interrupted",
      error_detail: sql`COALESCE(${workerJobs.error_detail}, 'Container restarted while job was running')`,
      finished_at_ms: sql`COALESCE(${workerJobs.finished_at_ms}, ${Date.now()})`,
    })
    .where(eq(workerJobs.status, "running"));
  yield* db
    .update(workerSessions)
    .set({ last_status: "interrupted" })
    .where(eq(workerSessions.last_status, "running"));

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
    upsertSession: (row) => {
      const { session_id: _, ...updates } = row;
      return ignoreSqlError(
        db
          .insert(workerSessions)
          .values(row)
          .onConflictDoUpdate({
            target: workerSessions.session_id,
            set: {
              ...updates,
              // Drizzle skips undefined, so a missing value keeps the stored one.
              external_session_id: row.external_session_id ?? undefined,
              model: row.model ?? undefined,
            },
          })
      );
    },

    getSession: (sessionId) =>
      db
        .select()
        .from(workerSessions)
        .where(eq(workerSessions.session_id, sessionId))
        .limit(1)
        .pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orElseSucceed(() => null)
        ),

    findSessionByIdOrExternal: (id) =>
      db
        .select()
        .from(workerSessions)
        .where(or(eq(workerSessions.session_id, id), eq(workerSessions.external_session_id, id)))
        .orderBy(desc(eq(workerSessions.session_id, id)), desc(workerSessions.updated_at_ms))
        .limit(1)
        .pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orElseSucceed(() => null)
        ),

    listSessions: (limit = 30, harness) =>
      db
        .select()
        .from(workerSessions)
        .where(harness === undefined ? undefined : eq(workerSessions.harness, harness))
        .orderBy(desc(workerSessions.updated_at_ms))
        .limit(limit)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<SessionRow> => [])),

    insertJob: (row) => ignoreSqlError(db.insert(workerJobs).values(row)),

    updateJob: (row) =>
      ignoreSqlError(
        db
          .update(workerJobs)
          .set({
            session_id: row.session_id,
            external_session_id: row.external_session_id,
            cwd: row.cwd,
            model: row.model,
            status: row.status,
            result_text: row.result_text,
            structured_output_json: row.structured_output_json,
            error_detail: row.error_detail,
            num_turns: row.num_turns,
            tool_calls: row.tool_calls,
            subagent_tool_calls: row.subagent_tool_calls,
            stats_json: row.stats_json,
            files_touched_json: row.files_touched_json,
            finished_at_ms: row.finished_at_ms,
          })
          .where(eq(workerJobs.job_id, row.job_id))
      ),

    getJob: (jobId) =>
      db
        .select()
        .from(workerJobs)
        .where(eq(workerJobs.job_id, jobId))
        .limit(1)
        .pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orElseSucceed(() => null)
        ),

    listJobs: (limit = 30, harness) =>
      db
        .select()
        .from(workerJobs)
        .where(harness === undefined ? undefined : eq(workerJobs.harness, harness))
        .orderBy(desc(workerJobs.started_at_ms))
        .limit(limit)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<JobRow> => [])),

    appendJobEvent: (jobId, evt) =>
      ignoreSqlError(db.insert(workerJobEvents).values({ ...evt, job_id: jobId })),

    getJobEvents: (jobId, limit = 60) =>
      db
        .select({
          at_ms: workerJobEvents.at_ms,
          kind: workerJobEvents.kind,
          actor: workerJobEvents.actor,
          tool: workerJobEvents.tool,
          summary: workerJobEvents.summary,
        })
        .from(workerJobEvents)
        .where(eq(workerJobEvents.job_id, jobId))
        .orderBy(desc(workerJobEvents.id))
        .limit(limit)
        .pipe(
          Effect.map((rows): ReadonlyArray<JobEventRow> => rows.reverse()),
          Effect.orElseSucceed((): ReadonlyArray<JobEventRow> => [])
        ),
  };

  return service;
});

export const makeAgentDbLayer = (filename: string) =>
  Layer.effect(AgentDb, makeAgentDb).pipe(Layer.provide(makeSqliteLayer(filename)));

export const AgentDbLive = makeAgentDbLayer(DB_PATH);
