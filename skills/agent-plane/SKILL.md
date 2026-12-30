---
name: agent-plane
description: >-
  Run container-isolated Linux builds/tests, manage git workspaces/worktrees,
  and delegate coding, refactoring, or multi-agent implementation tasks inside
  the `agent-plane` container across pluggable CLI harnesses (`claude`,
  `opencode`) via `worker_spawn`, `worker_message`, `worker_wait`,
  `worker_manage`, `workspace_manage`, `sandbox_exec`, and `sandbox_service`.
---

# Agent-Plane Orchestration Skill

All code execution, package managers (`pnpm`, `bun`, `uv`), database clients (`psql`),
and external coding-agent workers (`claude`, `opencode`) run inside the isolated
**`agent-plane`** Linux container over Streamable HTTP MCP, with **zero host bind-mounts**.

## 1. Filesystem Bridge ("One-Way Glass" on macOS + OrbStack)

- **Inside the container:** Repositories live at `/workspaces/<repo>` and isolated git
  worktrees live under `/workspaces/.worktrees/<repo>/<name>`.
- **From macOS (OrbStack reverse-mount):** The `workspaces` Docker volume is visible on the
  host at `~/OrbStack/docker/volumes/workspaces/...` (the exact expanded path is returned as
  `host_view_path` / `host_view_cwd` by every `agent-plane` tool).
- Use your own **native file read/edit/write tools** directly on `host_view_path` whenever
  auditing diffs or stepping in to take over edits from a worker. File ownership inside
  `/workspaces` is synchronized automatically before container tools run.
- Every `agent-plane` tool accepts either container paths (`/workspaces/...`) or host
  OrbStack view paths (`~/OrbStack/docker/volumes/workspaces/...`) as `cwd`.

## 2. Worktree Convention (Caller-Managed)

`worker_spawn` intentionally does **not** create or lock git worktrees—`cwd` is just a directory.
Whenever you want a worker isolated on its own branch/worktree:
1. Call `workspace_manage({ action: "worktree_add", repo_name: "<repo>", worktree_name: "<slice>" })`.
   This creates `/workspaces/.worktrees/<repo>/<slice>` cleanly regardless of which harness runs in it.
2. Pass the returned `container_path` as `cwd` to `worker_spawn`.
3. After reviewing, merging, or discarding the branch, clean up with
   `workspace_manage({ action: "worktree_remove", repo_name: "<repo>", worktree_name: "<slice>" })`.

## 3. Worker Plane (`worker_*`) & `extra_args` Passthrough

`agent-plane` intentionally avoids a hardcoded CLI flag-translation layer because agent
harnesses evolve rapidly. Common parameters stay minimal (`harness`, `prompt`, `cwd`,
`role`, `model`, `wait_seconds`) and harness-specific flags go verbatim into `extra_args: string[]`.

- **Discovering flags dynamically:** Before passing unfamiliar harness flags (effort/variant,
  system prompts, agent profiles, read-only modes, JSON schemas), inspect the live installed CLI:
  `worker_manage({ action: "help", harness: "claude" | "opencode" })`
- **Built-in Harnesses:**
  - `"claude"` *(default)* — Claude Code (`claude -p`). `model` examples: `"opus"`, `"sonnet"`.
    Example `extra_args`: `["--effort", "high"]`, `["--append-system-prompt", "..."]`,
    `["--permission-mode", "plan"]`, `["--json-schema", "{...}"]`.
  - `"opencode"` — OpenCode (`opencode run`). `model` format: `"provider/model"`.
    Example `extra_args`: `["--variant", "high"]`, `["--agent", "plan"]`.
- **Resuming & Forking:** `worker_spawn` returns a plane-owned `session_id` (`ses_...`) mapped
  in SQLite to `(harness, external_session_id)`. `worker_message({ session_id, prompt })`
  automatically resumes on the owning harness (`fork: true` branches into a new `ses_...`).
- **Parallel & Cross-Harness Fan-Out:** Call `worker_spawn(..., wait_seconds: 0)` multiple times
  in parallel (even mixing `"claude"` and `"opencode"`), then await completion with
  `worker_wait({ mode: "any" | "all" })`.

## 4. Environment Plane (`workspace_manage`, `sandbox_exec`, `sandbox_service`)

- **`workspace_manage`** — `list` | `clone` (`owner/repo` via `gh` or git URL) | `worktree_add` | `worktree_remove`.
- **`sandbox_exec`** — Run `git`, `pnpm`, `bun`, `uv`, `psql`, `tsc`, or tests inside the Linux
  container (`background: true` + `service_name` for persistent dev servers).
- **`sandbox_service`** — `list` | `logs` | `stop` for background container services.
