# agent-plane

Container-isolated execution and multi-harness subagent plane (**Effect v4 + erasable TypeScript + SQLite**).

Runs all package managers (`pnpm`, `bun`, `uv`), build/test commands, git worktrees, and headless coding-agent workers (**Claude Code**, **OpenCode**) inside a single persistent Linux container with **zero host bind-mounts** and **zero Docker socket exposure**, exposed to your primary orchestrator agent over **Streamable HTTP MCP** (`/mcp`) plus a live status dashboard (`/`).

---

## Agent Bootstrap & Setup Instructions

> **Audience:** Coding agents (Antigravity, Claude Code, OpenCode, Cursor, Codex, etc.) setting up `agent-plane` on a user's machine. Execute the steps below directly rather than asking the user to run manual setup steps, pausing only at **Step 4** for interactive OAuth logins.

### Step 1: Verify Host Prerequisites

1. Confirm Docker is running (`docker info`).
   - **Recommended on macOS:** [OrbStack](https://orbstack.dev), which reverse-mounts the `workspaces` Docker volume one-way onto macOS at `~/OrbStack/docker/volumes/workspaces` so the host orchestrator agent can use native file read/edit tools directly on container files while keeping the host `$HOME` invisible inside the container.
   - If OrbStack is installed and the user wants `agent-plane` to start automatically on boot, run:
     ```bash
     orb config set app.start_at_login true
     ```
2. Detect the host user's numeric UID and GID so container file ownership matches the host user:
   ```bash
   id -u
   id -g
   ```

### Step 2: Build and Start the `agent-plane` Container

From the root of this repository, build and start the Compose stack passing `HOST_UID` and `HOST_GID` (defaults to `501:20` on macOS; `AGENT_PLANE_PORT` defaults to `3100`):

```bash
HOST_UID="$(id -u)" HOST_GID="$(id -g)" docker compose up -d --build
```

Verify the server is healthy:

```bash
curl -fsS http://127.0.0.1:3100/healthz
```

Expected response:
- `ok: true`, `service: "agent-plane"`, `workspaces_dir: "/workspaces"`, and `host_workspaces_view: "<HOME>/OrbStack/docker/volumes/workspaces"`.
- Live browser dashboard is served at `http://127.0.0.1:3100/` (and `http://agent-plane.orb.local/` on OrbStack).
- Note on macOS Local Network privacy: Electron-based IDE/agent hosts without macOS "Local Network" permission cannot reach OrbStack's `192.168.x.x` `.orb.local` subnet (`EHOSTUNREACH`), so always point MCP clients at loopback `http://127.0.0.1:3100/mcp`.

### Step 3: Register MCP Server & Skill in the Host Agent

Connect your host agent to the Streamable HTTP MCP endpoint `http://127.0.0.1:3100/mcp` and install [`skills/agent-plane/SKILL.md`](./skills/agent-plane/SKILL.md).

#### Option A: Google Antigravity (Global Plugin)

Create `~/.gemini/config/plugins/agent-plane/`:

1. `~/.gemini/config/plugins/agent-plane/plugin.json`:
   ```json
   {
     "name": "agent-plane",
     "displayName": "Agent Plane",
     "version": "3.0.0",
     "description": "Isolated Linux agent-plane: manage workspaces/worktrees, run container commands, and delegate coding tasks across Claude Code and OpenCode."
   }
   ```
2. `~/.gemini/config/plugins/agent-plane/mcp_config.json`:
   ```json
   {
     "mcpServers": {
       "agent-plane": {
         "url": "http://127.0.0.1:3100/mcp"
       }
     }
   }
   ```
3. Copy `skills/agent-plane/SKILL.md` to `~/.gemini/config/plugins/agent-plane/skills/agent-plane/SKILL.md`.

#### Option B: Generic MCP Client (`mcp_config.json` / `.mcp.json`)

Add the Streamable HTTP endpoint to the host agent's MCP configuration and copy `skills/agent-plane/SKILL.md` into the agent's skills directory (e.g. `~/.agents/skills/agent-plane/SKILL.md` or `.agents/skills/agent-plane/SKILL.md`):

```json
{
  "mcpServers": {
    "agent-plane": {
      "url": "http://127.0.0.1:3100/mcp"
    }
  }
}
```

### Step 4: Interactive Auth Handoff (Ask the Human Once)

Credentials inside `agent-plane` live in the isolated `agent-plane-home` Docker volume (`/home/dev`) and persist across image rebuilds.

Call `worker_manage({ action: "health" })` over MCP (or inspect status) and ask the user to run whichever interactive login commands they plan to use in a terminal TTY:

```bash
# Authenticate Claude Code (Claude Pro / Max subscription)
docker exec -it agent-plane claude auth login

# Authenticate OpenCode (any OpenCode-supported provider/subscription)
docker exec -it agent-plane opencode auth login

# Authenticate GitHub CLI (for workspace_manage clone & git push inside /workspaces)
docker exec -it agent-plane gh auth login
```

After the user completes login, re-run `worker_manage({ action: "health" })` to confirm `logged_in: true`.

---

## Architecture & Extending Harnesses

- **Runtime:** Node 24 native erasable TypeScript (`erasableSyntaxOnly: true`), `effect@4.2.2` (`effect/ai` `McpServer.layerHttp`, `effect/http` `HttpRouter`), and Drizzle ORM over `@effect/sql-sqlite-node` (`/data/agent-plane.sqlite` in WAL mode).
- **Volumes:**
  - `workspaces` (`/workspaces`) — Git repositories and `/workspaces/.worktrees/<repo>/<slice>` worktrees.
  - `agent-plane-home` (`/home/dev`) — Harness OAuth tokens (`~/.claude`, `~/.local/share/opencode`), `gh` credentials, and caches.
  - `agent-plane-data` (`/data`) — SQLite database persisting `worker_sessions`, `worker_jobs`, and `worker_job_events`.
- **Ownership Sync (`scripts/fix-workspaces-owner.c`):** Zero-argument `setuid` helper compiled with `DEV_UID`/`DEV_GID` that reclaims files written as `uid=0` through macOS OrbStack FUSE mounts in <1ms without running the container or `docker exec` shells as `root`.
- **Adding a New CLI Harness:** Implement `HarnessAdapter` (`src/harnesses/types.ts`) in a new `src/harnesses/<name>.ts` file, register it in `src/harnesses/index.ts`, and add its CLI install to `Dockerfile`. Do not add flag-translation enums—expose live flags through `worker_manage({ action: "help", harness })` and pass `extra_args` verbatim.

## Development & Verification

Inside the container (via `sandbox_exec` or `docker exec agent-plane ...`):

```bash
pnpm run typecheck   # tsc --noEmit (strict + erasableSyntaxOnly)
pnpm test            # node --test test/*.test.ts
pnpm run db:generate # write a new migration to drizzle/ after editing src/db/schema.ts
```
