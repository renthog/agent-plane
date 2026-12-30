import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { Context, Effect, Layer, Schema } from "effect";
import { toContainerPath, toHostViewPath } from "./paths.ts";

type JsonValue = Schema.Json;
type JsonObject = { readonly [key: string]: JsonValue };
const asJson = (obj: JsonObject): JsonObject => obj;

export interface SandboxExecInput {
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly timeout_seconds?: number | undefined;
  readonly background?: boolean | undefined;
  readonly service_name?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface SandboxServiceInput {
  readonly action: "list" | "logs" | "stop";
  readonly service_name?: string | undefined;
  readonly tail_chars?: number | undefined;
}

interface ManagedService {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  readonly startedAtMs: number;
  stoppedAtMs: number | null;
  exitCode: number | null;
  status: "running" | "exited" | "stopped";
  logBuffer: string;
}

export interface SandboxRunnerShape {
  readonly exec: (input: SandboxExecInput) => Effect.Effect<JsonObject>;
  readonly manageService: (input: SandboxServiceInput) => Effect.Effect<JsonObject>;
}

export const SandboxRunner = Context.Service<SandboxRunnerShape>("agent-plane/SandboxRunner");

const MAX_OUTPUT_CHARS = 32_000;
const MAX_SERVICE_LOG_CHARS = 48_000;

const terminateGroup = (child: ChildProcess): void => {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Ignore.
    }
  }, 2500).unref();
};

const makeSandboxRunner = Effect.gen(function* () {
  const services = new Map<string, ManagedService>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const svc of services.values()) {
        if (svc.status === "running") {
          svc.status = "stopped";
          terminateGroup(svc.child);
        }
      }
    })
  );

  const runner: SandboxRunnerShape = {
    exec: (input) =>
      Effect.callback<JsonObject>((resume) => {
        const cwd = toContainerPath(input.cwd);
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          resume(
            Effect.succeed({
              ok: false,
              error: `Directory does not exist inside agent-plane container: ${cwd}`,
            })
          );
          return;
        }

        const mergedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...(input.env ?? {}),
        };

        if (input.background) {
          const name = input.service_name?.trim() || `svc_${randomUUID().slice(0, 6)}`;
          const prev = services.get(name);
          if (prev && prev.status === "running") {
            prev.status = "stopped";
            terminateGroup(prev.child);
          }

          const child = spawn("bash", ["-lc", input.command], {
            cwd,
            env: mergedEnv,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          });

          const record: ManagedService = {
            name,
            command: input.command,
            cwd,
            child,
            startedAtMs: Date.now(),
            stoppedAtMs: null,
            exitCode: null,
            status: "running",
            logBuffer: "",
          };

          const appendLog = (chunk: Buffer) => {
            record.logBuffer += chunk.toString("utf8");
            if (record.logBuffer.length > MAX_SERVICE_LOG_CHARS) {
              record.logBuffer = record.logBuffer.slice(-MAX_SERVICE_LOG_CHARS);
            }
          };

          child.stdout.on("data", appendLog);
          child.stderr.on("data", appendLog);
          child.on("close", (code) => {
            record.stoppedAtMs = Date.now();
            record.exitCode = code;
            if (record.status === "running") {
              record.status = "exited";
            }
          });

          services.set(name, record);

          // Wait 400ms to capture immediate startup output or fast crash.
          setTimeout(() => {
            resume(
              Effect.succeed({
                ok: record.status === "running",
                background: true,
                service_name: name,
                pid: child.pid ?? null,
                status: record.status,
                container_cwd: cwd,
                host_view_cwd: toHostViewPath(cwd),
                initial_logs: record.logBuffer.slice(-2000),
              })
            );
          }, 400);
          return;
        }

        const startedAt = Date.now();
        const timeoutSec = Math.max(1, Math.min(600, input.timeout_seconds ?? 120));
        let stdout = "";
        let stderr = "";
        let timedOut = false;

        const child = spawn("bash", ["-lc", input.command], {
          cwd,
          env: mergedEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });

        const timer = setTimeout(() => {
          timedOut = true;
          terminateGroup(child);
        }, timeoutSec * 1000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (stdout.length > MAX_OUTPUT_CHARS) {
            stdout = `...[truncated]\n${stdout.slice(-MAX_OUTPUT_CHARS)}`;
          }
        });

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          if (stderr.length > MAX_OUTPUT_CHARS) {
            stderr = `...[truncated]\n${stderr.slice(-MAX_OUTPUT_CHARS)}`;
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          resume(
            Effect.succeed({
              ok: false,
              container_cwd: cwd,
              host_view_cwd: toHostViewPath(cwd),
              error: err.message,
            })
          );
        });

        child.on("close", (code, signal) => {
          clearTimeout(timer);
          resume(
            Effect.succeed({
              ok: !timedOut && code === 0,
              exit_code: code,
              signal: signal ?? null,
              timed_out: timedOut,
              duration_ms: Date.now() - startedAt,
              container_cwd: cwd,
              host_view_cwd: toHostViewPath(cwd),
              stdout,
              stderr,
            })
          );
        });

        return Effect.sync(() => {
          clearTimeout(timer);
          terminateGroup(child);
        });
      }),

    manageService: (input) =>
      Effect.sync(() => {
        if (input.action === "list") {
          return asJson({
            services: Array.from(services.values()).map((s) => ({
              service_name: s.name,
              status: s.status,
              pid: s.child.pid ?? null,
              command: s.command,
              container_cwd: s.cwd,
              host_view_cwd: toHostViewPath(s.cwd),
              uptime_ms: (s.stoppedAtMs ?? Date.now()) - s.startedAtMs,
              exit_code: s.exitCode,
            })),
          });
        }

        if (!input.service_name) {
          return asJson({ ok: false, error: "`service_name` is required." });
        }
        const svc = services.get(input.service_name);
        if (!svc) {
          return asJson({ ok: false, error: `Unknown service '${input.service_name}'.` });
        }

        if (input.action === "logs") {
          const tail = Math.max(200, Math.min(MAX_SERVICE_LOG_CHARS, input.tail_chars ?? 8000));
          return asJson({
            ok: true,
            service_name: svc.name,
            status: svc.status,
            exit_code: svc.exitCode,
            logs: svc.logBuffer.slice(-tail),
          });
        }

        if (input.action === "stop") {
          if (svc.status === "running") {
            svc.status = "stopped";
            terminateGroup(svc.child);
          }
          return asJson({
            ok: true,
            service_name: svc.name,
            status: svc.status,
          });
        }

        return asJson({ ok: false, error: "Unsupported service action." });
      }),
  };

  return runner;
});

export const SandboxRunnerLive = Layer.effect(SandboxRunner, makeSandboxRunner);
