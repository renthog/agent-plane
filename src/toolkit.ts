import { Effect, Layer, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { HARNESS_IDS } from "./harnesses/index.ts";
import { HOST_WORKSPACES_VIEW, syncWorkspacesOwnership, WORKSPACES_DIR } from "./paths.ts";
import { SandboxRunner, SandboxRunnerLive } from "./sandbox.ts";
import { WorkerSupervisor, WorkerSupervisorLive } from "./workers.ts";
import { WorkspaceManager } from "./workspaces.ts";

const HarnessSchema = Schema.Literals(HARNESS_IDS);

export const WorkerSpawnTool = Tool.make("worker_spawn", {
  description:
    "Spawn a coding-agent worker inside the isolated OrbStack agent-plane container on `harness` 'claude' (Claude Code, the default) or 'opencode' (OpenCode). " +
    "Supports single narrow tasks OR an Implementation Lead that fans out to its own subagents. Returns a plane-owned `session_id` (`ses_...`) for worker_message. " +
    "`model` uses the harness's own naming (claude: 'opus'; opencode: 'provider/model'). " +
    "`extra_args` is passed to the harness CLI verbatim, one array element per argument (e.g. claude: ['--effort','high']; opencode: ['--variant','high']); call worker_manage(action='help', harness=...) for the flags it currently accepts. " +
    "Permissions are auto-approved unless `extra_args` sets the harness's own permission flag. " +
    `\`cwd\` is used as is and may be a container path (\`${WORKSPACES_DIR}/...\`) or a host OrbStack view path (\`${HOST_WORKSPACES_VIEW}/...\`). ` +
    "For worktree isolation, first create one under `/workspaces/.worktrees/<repo>/<name>` with workspace_manage(action='worktree_add') and pass its `container_path` as `cwd`.",
  parameters: Schema.Struct({
    prompt: Schema.String,
    harness: Schema.optional(HarnessSchema),
    cwd: Schema.optional(Schema.String),
    role: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    extra_args: Schema.optional(Schema.Array(Schema.String)),
    wait_seconds: Schema.optional(Schema.Number),
  }),
  success: Schema.JsonObject,
});

export const WorkerMessageTool = Tool.make("worker_message", {
  description:
    "Send a follow-up instruction, clarification answer, or review revision to an existing worker session, on the harness that session was created with. " +
    "`session_id` accepts the plane-owned `ses_...` ID or the harness's own session ID. `fork: true` branches the conversation into a new `session_id` and leaves the original untouched. " +
    "Omitted `cwd`, `model` and `extra_args` reuse the session's last values; a given `extra_args` replaces them entirely ([] clears them).",
  parameters: Schema.Struct({
    session_id: Schema.String,
    prompt: Schema.String,
    cwd: Schema.optional(Schema.String),
    fork: Schema.optional(Schema.Boolean),
    model: Schema.optional(Schema.String),
    extra_args: Schema.optional(Schema.Array(Schema.String)),
    wait_seconds: Schema.optional(Schema.Number),
  }),
  success: Schema.JsonObject,
});

export const WorkerWaitTool = Tool.make("worker_wait", {
  description:
    "Event-driven wait on running background worker jobs across any mix of harnesses (`mode: 'any' | 'all'`). Returns immediately when satisfied or after `wait_seconds`.",
  parameters: Schema.Struct({
    job_ids: Schema.optional(Schema.Array(Schema.String)),
    mode: Schema.optional(Schema.Literals(["any", "all"])),
    wait_seconds: Schema.optional(Schema.Number),
  }),
  success: Schema.JsonObject,
});

export const WorkerManageTool = Tool.make("worker_manage", {
  description:
    "Inspect container, CLI and login health (`health`, all harnesses unless `harness` is given), read a harness CLI's live --help to choose `extra_args` (`help`, `harness` defaults to 'claude'), " +
    "list SQLite-persisted jobs & sessions (`list`, optional `harness` filter), inspect live tool-call activity (`status`), or terminate a running job (`cancel`). " +
    "`status` and `cancel` take a job or session ID as `target_id`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["health", "help", "list", "status", "cancel"]),
    harness: Schema.optional(HarnessSchema),
    target_id: Schema.optional(Schema.String),
  }),
  success: Schema.JsonObject,
});

export const SandboxExecTool = Tool.make("sandbox_exec", {
  description:
    "Execute a shell command (`git`, `pnpm`, `bun`, `uv`, `psql`, tests, typecheck) inside the isolated OrbStack agent-plane Linux container without running anything on the macOS host. Set `background: true` for long-running dev servers.",
  parameters: Schema.Struct({
    command: Schema.String,
    cwd: Schema.optional(Schema.String),
    timeout_seconds: Schema.optional(Schema.Number),
    background: Schema.optional(Schema.Boolean),
    service_name: Schema.optional(Schema.String),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
  success: Schema.JsonObject,
});

export const SandboxServiceTool = Tool.make("sandbox_service", {
  description:
    "List, read logs from, or stop background processes/dev servers launched via `sandbox_exec(background=true)` inside agent-plane.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "logs", "stop"]),
    service_name: Schema.optional(Schema.String),
    tail_chars: Schema.optional(Schema.Number),
  }),
  success: Schema.JsonObject,
});

export const WorkspaceManageTool = Tool.make("workspace_manage", {
  description:
    "Manage git workspaces inside agent-plane: `list` repos and worktrees (branch, HEAD, dirty count, container & macOS view paths), " +
    "`clone` a repo (`repo` as 'owner/name' or a git URL, optional `target_name`), " +
    "`worktree_add` (`repo_name`, `worktree_name`, optional `branch` defaulting to `worktree_name`), " +
    "or `worktree_remove` (`repo_name`, `worktree_name`; forced, so uncommitted changes in that worktree are discarded).",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "clone", "worktree_add", "worktree_remove"]),
    repo: Schema.optional(Schema.String),
    target_name: Schema.optional(Schema.String),
    repo_name: Schema.optional(Schema.String),
    worktree_name: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
  }),
  success: Schema.JsonObject,
});

export const AgentPlaneToolkit = Toolkit.make(
  WorkerSpawnTool,
  WorkerMessageTool,
  WorkerWaitTool,
  WorkerManageTool,
  SandboxExecTool,
  SandboxServiceTool,
  WorkspaceManageTool
);

const HandlersLayer = AgentPlaneToolkit.toLayer(
  Effect.gen(function* () {
    const workers = yield* WorkerSupervisor;
    const sandbox = yield* SandboxRunner;
    const workspaces = yield* WorkspaceManager;

    const withOwnerSync = <A>(eff: Effect.Effect<A>): Effect.Effect<A> =>
      Effect.sync(() => syncWorkspacesOwnership()).pipe(Effect.flatMap(() => eff));

    return AgentPlaneToolkit.of({
      worker_spawn: (params) => withOwnerSync(workers.spawn(params)),
      worker_message: (params) => withOwnerSync(workers.message(params)),
      worker_wait: (params) => workers.wait(params),
      worker_manage: (params) => workers.manage(params),
      sandbox_exec: (params) => withOwnerSync(sandbox.exec(params)),
      sandbox_service: (params) => sandbox.manageService(params),
      workspace_manage: (params) => withOwnerSync(workspaces.manage(params)),
    });
  })
).pipe(Layer.provide(Layer.mergeAll(WorkerSupervisorLive, SandboxRunnerLive)));

/** Requires `AgentDb` and `WorkspaceManager`, provided once in `main.ts`. */
export const RegistrationsLive = McpServer.toolkit(AgentPlaneToolkit).pipe(
  Layer.provide(HandlersLayer)
);
