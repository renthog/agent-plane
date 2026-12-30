import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { AgentDb, type JobEventRow, type JobRow, makeAgentDbLayer, type SessionRow } from "../src/db.ts";
import { claudeAdapter, opencodeAdapter } from "../src/harnesses/index.ts";
import { HOST_WORKSPACES_VIEW, toContainerPath, toHostViewPath, WORKSPACES_DIR } from "../src/paths.ts";
import { SERVICE_VERSION, StatusRoutesLive } from "../src/status.ts";
import { WorkerSupervisor, WorkerSupervisorLive } from "../src/workers.ts";
import { makeWorkspaceManagerLayer, WorkspaceManager } from "../src/workspaces.ts";

const makeTempDir = (t: TestContext): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-plane-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();

/** Creates `<base>/demo` on branch `main` with one commit and returns its HEAD SHA. */
const initRepo = (base: string): string => {
  const repo = path.join(base, "demo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "initial");
  return git(repo, "rev-parse", "HEAD");
};

const makeJob = (overrides: Partial<JobRow> = {}): JobRow => ({
  job_id: "job_1",
  session_id: null,
  harness: "claude",
  external_session_id: null,
  role: "worker",
  cwd: "/workspaces/demo",
  model: null,
  extra_args_json: [],
  status: "running",
  prompt: "do the thing",
  result_text: null,
  structured_output_json: null,
  error_detail: null,
  num_turns: null,
  tool_calls: 0,
  subagent_tool_calls: 0,
  stats_json: null,
  files_touched_json: [],
  started_at_ms: 1_000,
  finished_at_ms: null,
  ...overrides,
});

const makeSession = (overrides: Partial<SessionRow> = {}): SessionRow => ({
  session_id: "ses_00000001",
  harness: "claude",
  external_session_id: "native-1",
  role: "worker",
  cwd: "/workspaces/demo",
  model: "opus",
  extra_args_json: [],
  last_job_id: "job_1",
  last_status: "running",
  updated_at_ms: 1_000,
  ...overrides,
});

describe("paths", () => {
  it("round-trips container and host view paths", () => {
    const container = path.join(WORKSPACES_DIR, "demo/src/main.ts");
    const host = `${HOST_WORKSPACES_VIEW}/demo/src/main.ts`;
    assert.equal(toHostViewPath(container), host);
    assert.equal(toContainerPath(host), container);
    assert.equal(toHostViewPath(WORKSPACES_DIR), HOST_WORKSPACES_VIEW);
    assert.equal(toContainerPath(HOST_WORKSPACES_VIEW), WORKSPACES_DIR);
  });

  it("resolves relative and empty input, and has no host view outside the workspaces dir", () => {
    assert.equal(toContainerPath("demo"), path.join(WORKSPACES_DIR, "demo"));
    assert.equal(toContainerPath("  "), WORKSPACES_DIR);
    assert.equal(toContainerPath(undefined), WORKSPACES_DIR);
    assert.equal(toHostViewPath("/etc/hosts"), null);
    assert.equal(toHostViewPath(`${WORKSPACES_DIR}-other/demo`), null);
  });
});

const MIGRATIONS_DIR = new URL("../drizzle", import.meta.url);

/** Schema exactly as the releases before Drizzle created it. */
const LEGACY_SCHEMA = `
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
  );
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
  );
  CREATE TABLE IF NOT EXISTS worker_job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT,
    tool TEXT,
    summary TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_worker_sessions_external
  ON worker_sessions (harness, external_session_id);
  CREATE INDEX IF NOT EXISTS idx_worker_job_events_job_id
  ON worker_job_events (job_id, id);
`;

const readSchema = (file: string) => {
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    const names = (type: string) =>
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name LIKE '%worker_%' ORDER BY name")
        .all(type)
        .map((row) => row.name);
    return {
      tables: names("table"),
      indexes: names("index").filter((name) => String(name).startsWith("idx_")),
      migrations: raw.prepare("SELECT name, hash FROM __drizzle_migrations").all().map((row) => ({ ...row })),
    };
  } finally {
    raw.close();
  }
};

describe("AgentDb", () => {
  it("persists jobs, events, and sessions", async (t) => {
    const layer = makeAgentDbLayer(path.join(makeTempDir(t), "nested", "test.sqlite"));

    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;

        const job = makeJob({ extra_args_json: ["--effort", "high"] });
        yield* db.insertJob(job);
        assert.deepEqual({ ...(yield* db.getJob(job.job_id)) }, job);

        const finished = makeJob({
          extra_args_json: job.extra_args_json,
          session_id: "ses_00000001",
          external_session_id: "native-1",
          structured_output_json: { ok: true, items: [1, "two", null] },
          stats_json: { spawned: 1 },
          status: "completed",
          result_text: "done",
          num_turns: 3,
          tool_calls: 7,
          files_touched_json: ["/workspaces/demo/a.ts"],
          finished_at_ms: 2_000,
        });
        yield* db.updateJob(finished);
        assert.deepEqual({ ...(yield* db.getJob(job.job_id)) }, finished);
        assert.equal(yield* db.getJob("missing"), null);

        const events: ReadonlyArray<JobEventRow> = [1, 2, 3].map((n) => ({
          at_ms: n,
          kind: "tool_use",
          actor: "main",
          tool: "Bash",
          summary: `call ${n}`,
        }));
        for (const evt of events) {
          yield* db.appendJobEvent(job.job_id, evt);
        }
        yield* db.appendJobEvent("job_other", { ...events[0]!, summary: "unrelated" });
        const plain = (rows: ReadonlyArray<JobEventRow>) => rows.map((row) => ({ ...row }));
        assert.deepEqual(plain(yield* db.getJobEvents(job.job_id)), events);
        // A limit keeps the newest events, still oldest first.
        assert.deepEqual(plain(yield* db.getJobEvents(job.job_id, 2)), events.slice(1));

        const session = makeSession();
        yield* db.upsertSession(session);
        assert.deepEqual({ ...(yield* db.getSession(session.session_id)) }, session);

        // Upserting without a model or harness session ID keeps the stored ones.
        yield* db.upsertSession(
          makeSession({ model: null, external_session_id: null, last_status: "completed", updated_at_ms: 2_000 })
        );
        assert.deepEqual(
          { ...(yield* db.getSession(session.session_id)) },
          makeSession({ last_status: "completed", updated_at_ms: 2_000 })
        );
        assert.equal((yield* db.listSessions()).length, 1);
        assert.equal(yield* db.getSession("missing"), null);
      }).pipe(Effect.provide(layer))
    );
  });

  it("finds sessions by either ID and filters by harness", async (t) => {
    const layer = makeAgentDbLayer(path.join(makeTempDir(t), "test.sqlite"));

    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        yield* db.upsertSession(makeSession());
        yield* db.upsertSession(
          makeSession({
            session_id: "ses_00000002",
            harness: "opencode",
            external_session_id: "ses_native2",
          })
        );
        yield* db.insertJob(makeJob());
        yield* db.insertJob(makeJob({ job_id: "job_2", harness: "opencode" }));

        const find = (id: string) =>
          db.findSessionByIdOrExternal(id).pipe(Effect.map((row) => row?.session_id ?? null));
        assert.equal(yield* find("ses_00000001"), "ses_00000001");
        assert.equal(yield* find("native-1"), "ses_00000001");
        assert.equal(yield* find("ses_native2"), "ses_00000002");
        assert.equal(yield* find("missing"), null);

        const sessions = yield* db.listSessions(10, "opencode");
        assert.deepEqual(sessions.map((s) => s.session_id), ["ses_00000002"]);
        const jobs = yield* db.listJobs(10, "claude");
        assert.deepEqual(jobs.map((j) => j.job_id), ["job_1"]);
        assert.equal((yield* db.listSessions()).length, 2);
        assert.equal((yield* db.listJobs()).length, 2);
      }).pipe(Effect.provide(layer))
    );
  });

  it("marks running jobs and sessions interrupted when reopened", async (t) => {
    const file = path.join(makeTempDir(t), "test.sqlite");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        yield* db.insertJob(makeJob());
        yield* db.upsertSession(makeSession());
      }).pipe(Effect.provide(makeAgentDbLayer(file)))
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        assert.equal((yield* db.getJob("job_1"))?.status, "interrupted");
        assert.equal((yield* db.getSession("ses_00000001"))?.last_status, "interrupted");
      }).pipe(Effect.provide(makeAgentDbLayer(file)))
    );
  });

  it("applies the Drizzle migrations once to a new database", async (t) => {
    const file = path.join(makeTempDir(t), "test.sqlite");
    const open = () =>
      Effect.runPromise(Effect.asVoid(AgentDb).pipe(Effect.provide(makeAgentDbLayer(file))));
    await open();
    const first = readSchema(file);
    assert.deepEqual(first.tables, ["worker_job_events", "worker_jobs", "worker_sessions"]);
    assert.deepEqual(first.indexes, ["idx_worker_job_events_job_id", "idx_worker_sessions_external"]);
    assert.equal(first.migrations.length, fs.readdirSync(MIGRATIONS_DIR).length);

    await open();
    assert.deepEqual(readSchema(file), first);
  });

  it("stores absent JSON as SQL NULL and keeps falsy JSON values", async (t) => {
    const file = path.join(makeTempDir(t), "test.sqlite");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        yield* db.insertJob(makeJob());
        yield* db.updateJob(makeJob());
        yield* db.insertJob(makeJob({ job_id: "job_2", structured_output_json: false }));
        assert.equal((yield* db.getJob("job_1"))?.structured_output_json, null);
        assert.equal((yield* db.getJob("job_2"))?.structured_output_json, false);
      }).pipe(Effect.provide(makeAgentDbLayer(file)))
    );
    const raw = new DatabaseSync(file);
    t.after(() => raw.close());
    const row = raw
      .prepare("SELECT structured_output_json AS output, stats_json AS stats FROM worker_jobs WHERE job_id = ?")
      .get("job_1");
    assert.deepEqual({ ...row }, { output: null, stats: null });
  });

  it("upgrades a database created before Drizzle without losing rows", async (t) => {
    const file = path.join(makeTempDir(t), "legacy.sqlite");
    const legacy = new DatabaseSync(file);
    legacy.exec(LEGACY_SCHEMA);
    legacy.exec(`
      INSERT INTO worker_sessions VALUES
        ('ses_00000001', 'claude', 'native-1', 'worker', '/workspaces/demo', 'opus',
         '["--effort","high"]', 'job_1', 'completed', 1000);
      INSERT INTO worker_jobs VALUES
        ('job_1', 'ses_00000001', 'claude', 'native-1', 'worker', '/workspaces/demo', 'opus',
         '["--effort","high"]', 'completed', 'do the thing', 'done', '{"ok":true}', NULL, 3, 7, 1,
         '{"spawned":1}', '["/workspaces/demo/a.ts"]', 1000, 2000);
      INSERT INTO worker_job_events (job_id, at_ms, kind, actor, tool, summary) VALUES
        ('job_1', 5, 'tool_use', 'lead', 'Bash', 'ls');
    `);
    legacy.close();

    const event: JobEventRow = { at_ms: 6, kind: "step", actor: null, tool: null, summary: null };
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        const job = yield* db.getJob("job_1");
        assert.deepEqual(
          job,
          makeJob({
            session_id: "ses_00000001",
            external_session_id: "native-1",
            model: "opus",
            extra_args_json: ["--effort", "high"],
            status: "completed",
            result_text: "done",
            structured_output_json: { ok: true },
            num_turns: 3,
            tool_calls: 7,
            subagent_tool_calls: 1,
            stats_json: { spawned: 1 },
            files_touched_json: ["/workspaces/demo/a.ts"],
            finished_at_ms: 2_000,
          })
        );
        assert.deepEqual(
          yield* db.getSession("ses_00000001"),
          makeSession({ extra_args_json: ["--effort", "high"], last_status: "completed" })
        );

        yield* db.insertJob(makeJob({ job_id: "job_2", started_at_ms: 3_000 }));
        yield* db.upsertSession(makeSession({ last_job_id: "job_2", updated_at_ms: 3_000 }));
        yield* db.appendJobEvent("job_1", event);
        assert.deepEqual((yield* db.listJobs()).map((j) => j.job_id), ["job_2", "job_1"]);
        assert.equal((yield* db.getSession("ses_00000001"))?.last_job_id, "job_2");
        assert.deepEqual((yield* db.getJobEvents("job_1")).map((e) => e.at_ms), [5, 6]);
      }).pipe(Effect.provide(makeAgentDbLayer(file)))
    );
    assert.equal(readSchema(file).migrations.length, fs.readdirSync(MIGRATIONS_DIR).length);
  });
});

describe("WorkspaceManager", () => {
  it("lists repos and adds, lists, and removes a worktree", async (t) => {
    const base = makeTempDir(t);
    const sha = initRepo(base);
    fs.mkdirSync(path.join(base, "not-a-repo"));
    const repoPath = path.join(base, "demo");
    const worktreePath = path.join(base, ".worktrees", "demo", "feature");
    const target = { repo_name: "demo", worktree_name: "feature" };

    await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* WorkspaceManager;

        const initial = yield* manager.list;
        assert.equal(initial.length, 1);
        assert.deepEqual(initial[0], {
          name: "demo",
          kind: "repo",
          branch: "main",
          head_sha: sha,
          dirty_count: 0,
          container_path: repoPath,
          host_view_path: toHostViewPath(repoPath),
        });

        const added = yield* manager.manage({ action: "worktree_add", ...target });
        assert.equal(added.ok, true, JSON.stringify(added));
        assert.equal(added.container_path, worktreePath);
        assert.equal(added.branch, "feature");
        assert.ok(fs.existsSync(path.join(worktreePath, "README.md")));

        fs.writeFileSync(path.join(worktreePath, "scratch.txt"), "uncommitted\n");
        const withWorktree = yield* manager.list;
        assert.equal(withWorktree.length, 2);
        const worktree = withWorktree.find((entry) => entry.kind === "worktree");
        assert.ok(worktree);
        assert.equal(worktree.name, "feature");
        assert.equal(worktree.branch, "feature");
        assert.equal(worktree.head_sha, sha);
        assert.equal(worktree.dirty_count, 1);
        assert.equal(worktree.container_path, worktreePath);

        const removed = yield* manager.manage({ action: "worktree_remove", ...target });
        assert.equal(removed.ok, true, JSON.stringify(removed));
        assert.equal(fs.existsSync(worktreePath), false);
        assert.deepEqual((yield* manager.list).map((entry) => entry.kind), ["repo"]);

        // The branch outlives the worktree, so adding again checks it out.
        const readded = yield* manager.manage({ action: "worktree_add", ...target });
        assert.equal(readded.ok, true, JSON.stringify(readded));
        assert.equal(git(worktreePath, "branch", "--show-current"), "feature");
      }).pipe(Effect.provide(makeWorkspaceManagerLayer(base)))
    );
  });

  it("rejects names that escape the workspaces dir", async (t) => {
    const base = makeTempDir(t);
    initRepo(base);

    await Effect.runPromise(
      Effect.gen(function* () {
        const manager = yield* WorkspaceManager;
        const attempts = [
          { repo_name: "demo", worktree_name: "../../escape" },
          { repo_name: "demo", worktree_name: ".." },
          { repo_name: "../demo", worktree_name: "feature" },
        ];
        for (const attempt of attempts) {
          for (const action of ["worktree_add", "worktree_remove"] as const) {
            const result = yield* manager.manage({ action, ...attempt });
            assert.equal(result.ok, false, `${action} ${JSON.stringify(attempt)}`);
            assert.equal(typeof result.error, "string");
          }
        }
      }).pipe(Effect.provide(makeWorkspaceManagerLayer(base)))
    );
    assert.deepEqual(fs.readdirSync(base).filter((name) => name !== ".worktrees"), ["demo"]);
  });
});

describe("status routes", () => {
  it("serves /status JSON and the HTML dashboard", async (t) => {
    const base = makeTempDir(t);
    const sha = initRepo(base);
    const dbLayer = makeAgentDbLayer(path.join(makeTempDir(t), "status.sqlite"));
    const seed = Layer.effectDiscard(
      Effect.gen(function* () {
        const db = yield* AgentDb;
        yield* db.insertJob(makeJob());
        yield* db.upsertSession(makeSession());
      })
    );
    const app = HttpRouter.toWebHandler(
      Layer.mergeAll(StatusRoutesLive, seed).pipe(
        Layer.provide(Layer.mergeAll(dbLayer, makeWorkspaceManagerLayer(base)))
      ),
      { disableLogger: true }
    );
    try {
      await app.ready();

      const statusRes = await app.handler(new Request("http://localhost/status"));
      assert.equal(statusRes.status, 200);
      const body = await statusRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.service, "agent-plane");
      assert.equal(body.version, SERVICE_VERSION);
      assert.equal(body.version, "3.0.0");
      assert.equal(typeof body.uptime_seconds, "number");
      assert.equal(body.workspaces.length, 1);
      assert.equal(body.workspaces[0].head_sha, sha);
      assert.deepEqual(body.recent_jobs, [makeJob()]);
      assert.deepEqual(body.sessions, [makeSession()]);

      const pageRes = await app.handler(new Request("http://localhost/"));
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get("content-type"), "text/html; charset=utf-8");
      const html = await pageRes.text();
      assert.match(html, /^<!doctype html>/);
      assert.match(html, /<h2>Worker jobs<\/h2>/);
      assert.match(html, /<h2>Worker sessions<\/h2>/);
      assert.equal(html.match(/\["Harness", /g)?.length, 2);
      assert.doesNotMatch(html, /innerHTML/);
      // Catches syntax errors in the inline script, which tsc cannot see.
      const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
      assert.ok(script);
      assert.doesNotThrow(() => new Function(script));
    } finally {
      await app.dispose();
    }
  });
});

/** Sets environment variables for one test; `undefined` unsets. */
const setEnv = (t: TestContext, vars: Readonly<Record<string, string | undefined>>): void => {
  const apply = (values: Readonly<Record<string, string | undefined>>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  apply(vars);
  t.after(() => apply(previous));
};

const CLAUDE_BASE = ["-p", "--verbose", "--output-format", "stream-json", "--forward-subagent-text"];
const CLAUDE_BYPASS = ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"];

describe("claudeAdapter", () => {
  const base = { prompt: "--do it", cwd: "/workspaces/demo", role: "lead" };

  it("builds default, resumed, and forked commands", (t) => {
    setEnv(t, { CLAUDE_BIN: undefined });
    const spec = claudeAdapter.buildSpawnSpec({ ...base, model: "opus" });
    assert.equal(spec.bin, "claude");
    assert.equal(spec.env.PWD, base.cwd);
    assert.deepEqual(spec.args, [
      ...CLAUDE_BASE, "--name", "lead", "--model", "opus", ...CLAUDE_BYPASS, "--", "--do it",
    ]);

    const resume = { ...base, resumeExternalSessionId: "abc" };
    assert.deepEqual(claudeAdapter.buildSpawnSpec(resume).args, [
      ...CLAUDE_BASE, "--resume", "abc", "--name", "lead", ...CLAUDE_BYPASS, "--", "--do it",
    ]);
    assert.deepEqual(claudeAdapter.buildSpawnSpec({ ...resume, fork: true }).args, [
      ...CLAUDE_BASE, "--resume", "abc", "--fork-session", "--name", "lead", ...CLAUDE_BYPASS,
      "--", "--do it",
    ]);
  });

  it("passes extraArgs verbatim and yields to their permission flags", () => {
    const argsFor = (extraArgs: ReadonlyArray<string>) =>
      claudeAdapter.buildSpawnSpec({ ...base, extraArgs }).args;
    assert.deepEqual(argsFor(["--effort", "high"]), [
      ...CLAUDE_BASE, "--name", "lead", ...CLAUDE_BYPASS, "--effort", "high", "--", "--do it",
    ]);
    for (const extra of [
      ["--permission-mode", "plan"],
      ["--permission-mode=plan"],
      ["--dangerously-skip-permissions"],
      ["--restricted"],
    ]) {
      assert.deepEqual(argsFor(extra), [
        ...CLAUDE_BASE, "--name", "lead", ...extra, "--", "--do it",
      ]);
    }
  });

  it("strips ANTHROPIC_API_KEY unless allowed", (t) => {
    setEnv(t, { ANTHROPIC_API_KEY: "test-key", CLAUDE_SUBAGENT_ALLOW_API_KEY: undefined });
    assert.equal(claudeAdapter.buildSpawnSpec(base).env.ANTHROPIC_API_KEY, undefined);
    process.env.CLAUDE_SUBAGENT_ALLOW_API_KEY = "1";
    assert.equal(claudeAdapter.buildSpawnSpec(base).env.ANTHROPIC_API_KEY, "test-key");
  });

  it("parses stream-json events", () => {
    const parse = (evt: unknown) => claudeAdapter.parseStdoutLine(JSON.stringify(evt));
    assert.deepEqual(claudeAdapter.parseStdoutLine("not json"), []);
    assert.deepEqual(claudeAdapter.parseStdoutLine("{broken"), []);
    assert.deepEqual(
      parse({ type: "system", subtype: "init", session_id: "s", cwd: "/w", model: "m" }),
      [{ type: "init", externalSessionId: "s", cwd: "/w", model: "m" }]
    );

    const [tool, text] = parse({
      type: "assistant",
      session_id: "s",
      parent_tool_use_id: "toolu_abcdef",
      message: {
        content: [
          { type: "tool_use", name: "Edit", input: { file_path: "/w/a.ts" } },
          { type: "text", text: "hello" },
        ],
      },
    });
    assert.deepEqual(tool, {
      type: "tool_use",
      externalSessionId: "s",
      actor: "subagent:abcdef",
      isSubagent: true,
      tool: "Edit",
      summary: "/w/a.ts",
      fileTouched: "/w/a.ts",
    });
    assert.ok(text?.type === "text" && text.text === "hello" && !text.accumulate);

    const [read] = parse({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/a.ts" } }] },
    });
    assert.ok(read?.type === "tool_use" && read.actor === "lead");
    assert.equal(read.fileTouched, undefined);

    assert.deepEqual(
      parse({ type: "assistant", session_id: "s", error: "authentication_failed" }),
      [{ type: "auth_failure", externalSessionId: "s" }]
    );

    assert.deepEqual(
      parse({
        type: "result",
        session_id: "s",
        is_error: false,
        result: "done",
        num_turns: 4,
        structured_output: { a: 1 },
        subagent_stats: { spawned: 2, completed: 1, failed: 1, by_type: { x: 2 } },
        permission_denials: [{ tool_name: "Bash" }],
      }),
      [
        {
          type: "result",
          externalSessionId: "s",
          isError: false,
          text: "done",
          structuredOutput: { a: 1 },
          numTurns: 4,
          stats: { spawned: 2, completed: 1, failed: 1, by_type: { x: 2 } },
          permissionDenials: [{ tool_name: "Bash" }],
        },
      ]
    );
    const [failed] = parse({ type: "result", is_error: true, subtype: "error_max_turns" });
    assert.ok(failed?.type === "result" && failed.isError);
    assert.equal(failed.text, "Claude failed (error_max_turns)");
  });
});

describe("opencodeAdapter", () => {
  const base = { prompt: "--do it", cwd: "/workspaces/demo", role: "lead" };
  const parse = (evt: unknown) => opencodeAdapter.parseStdoutLine(JSON.stringify(evt));

  it("builds default, resumed, and forked commands", (t) => {
    setEnv(t, { OPENCODE_BIN: undefined });
    const spec = opencodeAdapter.buildSpawnSpec({ ...base, model: "p/m" });
    assert.equal(spec.bin, "opencode");
    // OpenCode picks its project directory from $PWD, not the process cwd.
    assert.equal(spec.env.PWD, base.cwd);
    assert.deepEqual(spec.args, [
      "run", "--format", "json", "--auto", "--title", "lead", "--model", "p/m", "--", "--do it",
    ]);

    const resume = { ...base, resumeExternalSessionId: "ses_x" };
    assert.deepEqual(opencodeAdapter.buildSpawnSpec(resume).args, [
      "run", "--format", "json", "--auto", "--session", "ses_x", "--title", "lead", "--", "--do it",
    ]);
    assert.deepEqual(opencodeAdapter.buildSpawnSpec({ ...resume, fork: true }).args, [
      "run", "--format", "json", "--auto", "--session", "ses_x", "--fork", "--title", "lead",
      "--", "--do it",
    ]);
  });

  it("passes extraArgs verbatim and never duplicates --auto", () => {
    const argsFor = (extraArgs: ReadonlyArray<string>) =>
      opencodeAdapter.buildSpawnSpec({ ...base, extraArgs }).args;
    assert.deepEqual(argsFor(["--variant", "high"]), [
      "run", "--format", "json", "--auto", "--title", "lead", "--variant", "high", "--", "--do it",
    ]);
    for (const flag of ["--auto", "--no-auto"]) {
      assert.deepEqual(argsFor([flag]), [
        "run", "--format", "json", "--title", "lead", flag, "--", "--do it",
      ]);
    }
  });

  it("parses NDJSON events", () => {
    const sessionID = "ses_native";
    assert.deepEqual(opencodeAdapter.parseStdoutLine("plain output"), []);
    assert.deepEqual(parse({ type: "step_start", sessionID, part: { type: "step-start" } }), [
      { type: "init", externalSessionId: sessionID },
    ]);
    assert.deepEqual(parse({ type: "step_finish", sessionID, part: {} }), [
      { type: "session", externalSessionId: sessionID },
    ]);

    const tool = (name: string, input: unknown, status = "completed") => {
      const [evt] = parse({
        type: "tool_use",
        sessionID,
        part: { tool: name, state: { status, input } },
      });
      assert.ok(evt?.type === "tool_use" && evt.externalSessionId === sessionID);
      assert.equal(evt.tool, name);
      return [evt.summary, evt.fileTouched];
    };
    assert.deepEqual(tool("write", { filePath: "/w/a.ts" }), ["/w/a.ts", "/w/a.ts"]);
    assert.deepEqual(tool("edit", { file_path: "/w/a.ts" }), ["/w/a.ts", "/w/a.ts"]);
    assert.deepEqual(tool("edit", { filePath: "/w/a.ts" }, "error"), ["/w/a.ts", undefined]);
    assert.deepEqual(tool("read", { filePath: "/w/a.ts" }), ["/w/a.ts", undefined]);
    assert.deepEqual(tool("bash", { command: "ls" }), ["ls", undefined]);

    const [text] = parse({ type: "text", sessionID, part: { text: "hi" } });
    assert.ok(text?.type === "text" && text.text === "hi" && text.accumulate);

    const errorText = (error: unknown) => {
      const [evt] = parse({ type: "error", sessionID, error });
      assert.ok(evt?.type === "result" && evt.isError && evt.externalSessionId === sessionID);
      return evt.text;
    };
    assert.equal(errorText({ name: "E", data: { message: "nested" } }), "nested");
    assert.equal(errorText({ message: "flat" }), "flat");
    assert.equal(errorText({ name: "E" }), '{"name":"E"}');
  });
});

// Each mock reports its own argv as the response. Prompts select behaviour:
// "slow" delays the exit, "hang" never exits, "fail" reports an error.
const MOCK_CLAUDE = String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("9.9.9 (Mock Claude)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }
if (args[0] === "--help") { console.log("mock claude help"); process.exit(0); }
const emit = (evt) => console.log(JSON.stringify(evt));
const prompt = args.at(-1);
const resumed = args.indexOf("--resume");
const session_id =
  resumed >= 0 && !args.includes("--fork-session") ? args[resumed + 1] : "claude-" + process.pid;
emit({ type: "system", subtype: "init", session_id, cwd: process.cwd(), model: "mock-model" });
if (prompt === "hang") setInterval(() => {}, 1000);
else setTimeout(() => {
  emit({ type: "assistant", session_id, message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "a.txt" } }] } });
  emit({ type: "result", session_id, is_error: prompt === "fail", num_turns: 1,
    result: prompt === "fail" ? "Not logged in" : JSON.stringify(args) });
}, prompt === "slow" ? 400 : 0);
`;

const MOCK_OPENCODE = String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("8.8.8"); process.exit(0); }
if (args[0] === "auth") { console.log("\u001b[90mCredentials\u001b[0m\n1 credentials"); process.exit(0); }
if (args[1] === "--help") { console.error("mock opencode help"); process.exit(0); }
const emit = (evt) => console.log(JSON.stringify(evt));
const prompt = args.at(-1);
const resumed = args.indexOf("--session");
const sessionID =
  resumed >= 0 && !args.includes("--fork") ? args[resumed + 1] : "ses_opencode" + process.pid;
emit({ type: "step_start", sessionID, part: {} });
setTimeout(() => {
  if (prompt === "fail") {
    emit({ type: "error", sessionID, error: { data: { message: "model exploded" } } });
    return;
  }
  emit({ type: "text", sessionID, part: { text: "PWD=" + process.env.PWD } });
  emit({ type: "step_start", sessionID, part: {} });
  emit({ type: "text", sessionID, part: { text: JSON.stringify(args) } });
}, prompt === "slow" ? 400 : 0);
`;

describe("WorkerSupervisor", () => {
  /** Runs `body` against mock CLIs, a temp database, and a temp working directory. */
  const withSupervisor = async (
    t: TestContext,
    body: (
      cwd: string
    ) => Effect.Effect<void, never, Effect.Services<typeof WorkerSupervisor> | Effect.Services<typeof AgentDb>>
  ): Promise<void> => {
    const bin = makeTempDir(t);
    const cwd = makeTempDir(t);
    const install = (name: string, source: string): string => {
      const file = path.join(bin, name);
      fs.writeFileSync(file, source, { mode: 0o755 });
      return file;
    };
    setEnv(t, {
      CLAUDE_BIN: install("claude.cjs", MOCK_CLAUDE),
      OPENCODE_BIN: install("opencode.cjs", MOCK_OPENCODE),
      XDG_DATA_HOME: bin,
    });
    const db = makeAgentDbLayer(path.join(bin, "test.sqlite"));
    await Effect.runPromise(
      body(cwd).pipe(Effect.provide(WorkerSupervisorLive.pipe(Layer.provideMerge(db))))
    );
  };

  const PLANE_ID = /^ses_[0-9a-f]{8}$/;

  it("persists plane and harness session IDs and resumes on the recorded harness", (t) =>
    withSupervisor(t, (cwd) =>
      Effect.gen(function* () {
        const workers = yield* WorkerSupervisor;
        const db = yield* AgentDb;
        const resumeFlags = {
          claude: ["--resume", "--fork-session"],
          opencode: ["--session", "--fork"],
        } as const;

        for (const harness of ["claude", "opencode"] as const) {
          const [resumeFlag, forkFlag] = resumeFlags[harness];
          const spawned = yield* workers.spawn({
            harness,
            prompt: "go",
            cwd,
            role: "tester",
            extra_args: ["--custom", "x y"],
          });
          assert.equal(spawned.status, "completed", JSON.stringify(spawned));
          assert.equal(spawned.harness, harness);
          const sessionId = String(spawned.session_id);
          const externalId = String(spawned.external_session_id);
          assert.match(sessionId, PLANE_ID);
          assert.ok(externalId.includes(harness));
          assert.ok(String(spawned.result).includes(JSON.stringify(["--custom", "x y"]).slice(1, -1)));

          const session = yield* db.getSession(sessionId);
          assert.equal(session?.external_session_id, externalId);
          assert.equal(session?.harness, harness);
          assert.equal(session?.last_status, "completed");
          const job = yield* db.getJob(String(spawned.job_id));
          assert.equal(job?.session_id, sessionId);
          assert.equal(job?.external_session_id, externalId);

          // Both kinds of ID resume the same plane session, with its stored extra_args.
          for (const id of [sessionId, externalId]) {
            const reply = yield* workers.message({ session_id: id, prompt: "more" });
            assert.equal(reply.status, "completed", JSON.stringify(reply));
            assert.equal(reply.session_id, sessionId);
            assert.equal(reply.external_session_id, externalId);
            assert.ok(String(reply.result).includes(`"${resumeFlag}","${externalId}"`));
            assert.ok(String(reply.result).includes('"--custom"'));
            assert.ok(!String(reply.result).includes(`"${forkFlag}"`));
          }

          const forked = yield* workers.message({
            session_id: sessionId,
            prompt: "branch",
            fork: true,
            extra_args: [],
          });
          assert.equal(forked.status, "completed", JSON.stringify(forked));
          assert.match(String(forked.session_id), PLANE_ID);
          assert.notEqual(forked.session_id, sessionId);
          assert.notEqual(forked.external_session_id, externalId);
          assert.ok(String(forked.result).includes(`"${resumeFlag}","${externalId}","${forkFlag}"`));
          assert.ok(!String(forked.result).includes('"--custom"'));
          assert.equal((yield* db.getSession(sessionId))?.external_session_id, externalId);

          const listed = yield* workers.manage({ action: "list", harness });
          assert.ok(Array.isArray(listed.sessions));
          assert.equal(listed.sessions.length, 2);
        }

        const missing = yield* workers.message({ session_id: "ses_missing", prompt: "x" });
        assert.equal(missing.status, "error");
      })
    ));

  it("waits on parallel jobs across harnesses", (t) =>
    withSupervisor(t, (cwd) =>
      Effect.gen(function* () {
        const workers = yield* WorkerSupervisor;
        const spawned = yield* Effect.all(
          (["claude", "opencode"] as const).map((harness) =>
            workers.spawn({ harness, prompt: "slow", cwd, wait_seconds: 0 })
          ),
          { concurrency: "unbounded" }
        );
        assert.deepEqual(spawned.map((j) => j.status), ["running", "running"]);

        const waited = yield* workers.wait({
          job_ids: spawned.map((j) => String(j.job_id)),
          mode: "all",
          wait_seconds: 20,
        });
        assert.equal(waited.completed_count, 2, JSON.stringify(waited));
        assert.equal(waited.running_count, 0);
        assert.ok(Array.isArray(waited.jobs));
        const [claude, opencode] = waited.jobs as ReadonlyArray<Record<string, unknown>>;
        assert.equal(claude?.harness, "claude");
        assert.equal(claude?.model, "mock-model");
        assert.deepEqual(claude?.files_touched, [path.join(cwd, "a.txt")]);
        assert.equal(opencode?.harness, "opencode");
        // Text from every step is kept, and $PWD follows the requested cwd.
        assert.match(String(opencode?.result), /^PWD=.*\n\n\["run","--format","json"/);
        assert.ok(String(opencode?.result).startsWith(`PWD=${cwd}\n`));
      })
    ));

  it("reports failures, rejects busy sessions, and cancels", (t) =>
    withSupervisor(t, (cwd) =>
      Effect.gen(function* () {
        const workers = yield* WorkerSupervisor;

        const auth = yield* workers.spawn({ prompt: "fail", cwd });
        assert.equal(auth.status, "error");
        assert.ok(String(auth.error).startsWith(claudeAdapter.authRemediation));
        // Exits 0, so only the error event marks it as failed.
        const exploded = yield* workers.spawn({ harness: "opencode", prompt: "fail", cwd });
        assert.equal(exploded.status, "error");
        assert.equal(exploded.error, "model exploded");
        const noDir = yield* workers.spawn({ prompt: "x", cwd: path.join(cwd, "nope") });
        assert.equal(noDir.status, "error");
        const badArg = yield* workers.spawn({ prompt: "nul\0byte", cwd });
        assert.equal(badArg.status, "error");

        let hung = yield* workers.spawn({ prompt: "hang", cwd, wait_seconds: 0 });
        const jobId = String(hung.job_id);
        for (let i = 0; i < 100 && hung.external_session_id === null; i++) {
          yield* Effect.sleep(50);
          hung = yield* workers.manage({ action: "status", target_id: jobId });
        }
        const sessionId = String(hung.session_id);
        const busy = yield* workers.message({ session_id: sessionId, prompt: "x" });
        assert.match(String(busy.error), /currently has a running job/);

        const cancelled = yield* workers.manage({ action: "cancel", target_id: sessionId });
        assert.equal(cancelled.cancelled, true, JSON.stringify(cancelled));
        assert.equal(cancelled.job_id, jobId);
        const after = yield* workers.manage({ action: "status", target_id: jobId });
        assert.equal(after.status, "cancelled");
        const again = yield* workers.manage({ action: "cancel", target_id: jobId });
        assert.equal(again.cancelled, false);
      })
    ));

  it("reports health and live CLI help per harness", (t) =>
    withSupervisor(t, (cwd) =>
      Effect.gen(function* () {
        const workers = yield* WorkerSupervisor;
        const all = yield* workers.manage({ action: "health" });
        const harnesses = all.harnesses as Record<string, Record<string, unknown>>;
        assert.deepEqual(Object.keys(harnesses), ["claude", "opencode"]);
        assert.equal(harnesses.claude?.version, "9.9.9 (Mock Claude)");
        assert.deepEqual(harnesses.claude?.auth, { loggedIn: false });
        assert.equal(harnesses.claude?.logged_in, false);
        assert.equal(harnesses.opencode?.logged_in, true);
        assert.equal(harnesses.opencode?.auth_summary, "Credentials\n1 credentials");
        assert.equal(harnesses.opencode?.login_hint, null);

        assert.deepEqual(yield* workers.manage({ action: "help" }), {
          harness: "claude",
          help: "mock claude help",
        });
        assert.deepEqual(yield* workers.manage({ action: "help", harness: "opencode" }), {
          harness: "opencode",
          help: "mock opencode help",
        });

        process.env.OPENCODE_BIN = "/nonexistent/opencode";
        const one = yield* workers.manage({ action: "health", harness: "opencode" });
        const report = (one.harnesses as Record<string, Record<string, unknown>>).opencode;
        assert.equal(report?.installed, false);
        const help = yield* workers.manage({ action: "help", harness: "opencode" });
        assert.equal(help.status, "error");
        const unspawnable = yield* workers.spawn({ harness: "opencode", prompt: "x", cwd });
        assert.match(String(unspawnable.error), /^Failed to execute opencode CLI/);
      })
    ));
});
