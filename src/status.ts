import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { AgentDb } from "./db.ts";
import { WorkspaceManager } from "./workspaces.ts";

export const SERVICE_VERSION = "3.0.0";

// Self-contained page. Prompts, paths and branch names are untrusted, so the
// script only ever inserts dynamic values through `textContent`.
const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-plane</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #0f1216; color: #dde3ea; font: 14px/1.5 system-ui, sans-serif; }
  main { max-width: 1280px; margin: 0 auto; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; }
  h1 { margin: 0; font-size: 20px; }
  h2 { margin: 32px 0 8px; font-size: 15px; }
  .muted { color: #93a0ae; }
  #error { margin-top: 16px; padding: 8px 12px; border: 1px solid #a3423f; border-radius: 4px; background: #2c1719; color: #ffb4ae; }
  .scroll { overflow-x: auto; border: 1px solid #29313a; border-radius: 4px; }
  .stale .scroll { opacity: 0.55; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 6px 12px; text-align: left; vertical-align: top; white-space: nowrap; }
  th { background: #181d23; color: #93a0ae; font-weight: 500; }
  td { border-top: 1px solid #222930; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .wrap { min-width: 280px; max-width: 520px; white-space: normal; overflow-wrap: anywhere; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .good { color: #7fd1a0; }
  .active { color: #82b7ff; }
  .warn { color: #f0c36b; }
  .bad { color: #ff9a93; }
</style>
</head>
<body>
<main>
  <header>
    <h1>agent-plane</h1>
    <span id="meta" class="muted">Loading…</span>
  </header>
  <div id="error" role="alert" hidden></div>
  <h2>Workspaces</h2>
  <div class="scroll"><table id="workspaces"></table></div>
  <h2>Worker jobs</h2>
  <div class="scroll"><table id="jobs"></table></div>
  <h2>Worker sessions</h2>
  <div class="scroll"><table id="sessions"></table></div>
</main>
<script>
  "use strict";
  const POLL_MS = 5000;
  const byId = (id) => document.getElementById(id);
  let lastSuccess = null;

  const duration = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
    if (s < 86400) return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
    return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
  };
  const time = (ms) => new Date(ms).toLocaleString();
  const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);
  const statusClass = (status) => {
    if (status === "running") return "active";
    if (status === "completed") return "good";
    if (status === "cancelled" || status === "interrupted") return "warn";
    return status ? "bad" : "muted";
  };

  // Columns: [heading, value(row), class or class(row)]
  const WORKSPACE_COLUMNS = [
    ["Name", (w) => w.name],
    ["Kind", (w) => w.kind],
    ["Branch", (w) => w.branch ?? "detached", "mono"],
    ["HEAD", (w) => (w.head_sha ? w.head_sha.slice(0, 8) : "no commits"), "mono"],
    ["Uncommitted", (w) => w.dirty_count, (w) => (w.dirty_count > 0 ? "num warn" : "num")],
    ["Container path", (w) => w.container_path, "mono"],
    ["macOS path", (w) => w.host_view_path, "mono"],
  ];
  const JOB_COLUMNS = [
    ["Status", (j) => j.status, (j) => statusClass(j.status)],
    ["Harness", (j) => j.harness],
    ["Role", (j) => j.role],
    ["Model", (j) => j.model ?? "default"],
    ["Prompt", (j) => clip(j.prompt, 180), "wrap"],
    ["Started", (j) => time(j.started_at_ms)],
    ["Duration", (j) => duration((j.finished_at_ms ?? Date.now()) - j.started_at_ms), "num"],
    ["Tool calls", (j) => j.tool_calls, "num"],
    ["Error", (j) => (j.error_detail ? clip(j.error_detail, 180) : null), "wrap"],
    ["Directory", (j) => j.cwd, "mono"],
    ["Job ID", (j) => j.job_id, "mono"],
  ];
  const SESSION_COLUMNS = [
    ["Last status", (s) => s.last_status, (s) => statusClass(s.last_status)],
    ["Harness", (s) => s.harness],
    ["Role", (s) => s.role],
    ["Model", (s) => s.model ?? "default"],
    ["Updated", (s) => time(s.updated_at_ms)],
    ["Directory", (s) => s.cwd, "mono"],
    ["Session ID", (s) => s.session_id, "mono"],
    ["Harness session ID", (s) => s.external_session_id, "mono"],
  ];

  const render = (table, columns, rows, emptyText) => {
    const head = document.createElement("thead");
    const headRow = head.insertRow();
    for (const [heading, , cls] of columns) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = heading;
      if (cls === "num" || heading === "Uncommitted") th.className = "num";
      headRow.append(th);
    }
    const body = document.createElement("tbody");
    if (rows.length === 0) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = columns.length;
      cell.className = "muted";
      cell.textContent = emptyText;
    }
    for (const row of rows) {
      const tr = body.insertRow();
      for (const [, value, cls] of columns) {
        const cell = tr.insertCell();
        cell.textContent = String(value(row) ?? "–");
        cell.className = typeof cls === "function" ? cls(row) : (cls ?? "");
      }
    }
    table.replaceChildren(head, body);
  };

  const refresh = async () => {
    try {
      const res = await fetch("/status", { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      render(byId("workspaces"), WORKSPACE_COLUMNS, data.workspaces, "No git repositories in the workspaces directory.");
      render(byId("jobs"), JOB_COLUMNS, data.recent_jobs, "No worker jobs yet.");
      render(byId("sessions"), SESSION_COLUMNS, data.sessions, "No worker sessions yet.");
      lastSuccess = Date.now();
      byId("meta").textContent =
        "v" + data.version + ", up " + duration(data.uptime_seconds * 1000) + ", updated " + new Date(lastSuccess).toLocaleTimeString();
      byId("error").hidden = true;
      document.body.classList.remove("stale");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      byId("error").textContent =
        "Could not load /status (" + reason + "). " +
        (lastSuccess === null ? "" : "Showing data from " + new Date(lastSuccess).toLocaleTimeString() + ". ") +
        "Retrying every 5 seconds.";
      byId("error").hidden = false;
      document.body.classList.add("stale");
      if (lastSuccess === null) byId("meta").textContent = "No data";
    }
    // Scheduled only once the previous request settles, so polls never overlap.
    setTimeout(refresh, POLL_MS);
  };
  refresh();
</script>
</body>
</html>
`;

const makeStatusRoutes = Effect.gen(function* () {
  const db = yield* AgentDb;
  const workspaces = yield* WorkspaceManager;

  const status = Effect.gen(function* () {
    const [entries, jobs, sessions] = yield* Effect.all(
      [workspaces.list, db.listJobs(20), db.listSessions(20)],
      { concurrency: "unbounded" }
    );
    return HttpServerResponse.jsonUnsafe({
      ok: true,
      service: "agent-plane",
      version: SERVICE_VERSION,
      uptime_seconds: Math.floor(process.uptime()),
      workspaces: entries,
      recent_jobs: jobs,
      sessions,
    });
  });

  return [
    HttpRouter.route("GET", "/status", status),
    HttpRouter.route(
      "GET",
      "/",
      HttpServerResponse.text(DASHBOARD_HTML, { contentType: "text/html; charset=utf-8" })
    ),
  ] as const;
});

/** Requires `AgentDb` and `WorkspaceManager`; `main.ts` provides the shared layers. */
export const StatusRoutesLive = HttpRouter.addAll(makeStatusRoutes);
