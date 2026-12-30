import * as Http from "node:http";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { AgentDbLive } from "./db.ts";
import { HOST_WORKSPACES_VIEW, syncWorkspacesOwnership, WORKSPACES_DIR } from "./paths.ts";
import { SERVICE_VERSION, StatusRoutesLive } from "./status.ts";
import { RegistrationsLive } from "./toolkit.ts";
import { WorkspaceManagerLive } from "./workspaces.ts";

syncWorkspacesOwnership();
const PORT = Number(process.env.PORT ?? "3100");

const HealthRoute = HttpRouter.add(
  "GET",
  "/healthz",
  HttpServerResponse.jsonUnsafe({
    ok: true,
    service: "agent-plane",
    workspaces_dir: WORKSPACES_DIR,
    host_workspaces_view: HOST_WORKSPACES_VIEW,
  })
);

const McpRoute = McpServer.layerHttp({
  name: "agent-plane",
  version: SERVICE_VERSION,
  path: "/mcp",
  protocols: [
    McpProtocol.v2026_07_28,
    McpProtocol.v2025_11_25,
    McpProtocol.v2025_06_18,
    McpProtocol.v2025_03_26,
    McpProtocol.v2024_11_05,
  ],
  allowSessionTermination: true,
  instructions:
    "OrbStack isolated agent-plane (Linux container, zero macOS host mounts). " +
    `Workspaces live at ${WORKSPACES_DIR} inside the container and are natively editable from macOS Antigravity at ${HOST_WORKSPACES_VIEW}. ` +
    "Use worker_spawn / worker_message / worker_wait / worker_manage to delegate to coding-agent workers or Leads on either harness: `claude` (Claude Code) or `opencode` (OpenCode). " +
    "Harness-specific options (effort, permissions, tools, JSON schema, agent, variant) go in `extra_args`, which is passed to that harness's CLI verbatim; read its current flags with worker_manage(action='help', harness=...). " +
    "worker_spawn runs in `cwd` as is. For an isolated worktree, first call workspace_manage(action='worktree_add'), which creates it under /workspaces/.worktrees/<repo>/<name>, then pass the returned `container_path` as `cwd`. " +
    "Use sandbox_exec / sandbox_service to run builds, tests, git, or dev servers inside the container, and workspace_manage to list or clone repos and add or remove git worktrees.",
  registrations: RegistrationsLive,
});

// Provided once here so the MCP toolkit and status routes share one SQLite connection.
const SharedServicesLive = Layer.mergeAll(AgentDbLive, WorkspaceManagerLive);

const AppRoutes = Layer.mergeAll(HealthRoute, StatusRoutesLive, McpRoute).pipe(
  Layer.provide(SharedServicesLive)
);

const ServerLive = HttpRouter.serve(AppRoutes).pipe(
  Layer.provide(
    NodeHttpServer.layer(Http.createServer, {
      host: "0.0.0.0",
      port: PORT,
    })
  )
);

NodeRuntime.runMain(Layer.launch(ServerLive));
