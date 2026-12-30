import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import { toHostViewPath, WORKSPACES_DIR } from "./paths.ts";

type JsonValue = Schema.Json;
type JsonObject = { readonly [key: string]: JsonValue };

/**
 * `branch` is null when HEAD is detached and `head_sha` is null before the
 * first commit. Both are null only when git could not read the repository.
 */
export interface WorkspaceEntry {
  readonly name: string;
  readonly kind: "repo" | "worktree";
  readonly branch: string | null;
  readonly head_sha: string | null;
  readonly dirty_count: number;
  readonly container_path: string;
  readonly host_view_path: string | null;
}

export interface WorkspaceManageInput {
  readonly action: "list" | "clone" | "worktree_add" | "worktree_remove";
  readonly repo?: string | undefined;
  readonly target_name?: string | undefined;
  readonly repo_name?: string | undefined;
  readonly worktree_name?: string | undefined;
  readonly branch?: string | undefined;
}

export interface WorkspaceManagerShape {
  readonly list: Effect.Effect<ReadonlyArray<WorkspaceEntry>>;
  readonly manage: (input: WorkspaceManageInput) => Effect.Effect<JsonObject>;
}

export const WorkspaceManager = Context.Service<WorkspaceManagerShape>(
  "agent-plane/WorkspaceManager"
);

const WORKTREES_DIRNAME = ".worktrees";
const LIST_CONCURRENCY = 8;
const QUERY_TIMEOUT_MS = 15_000;
const WORKTREE_TIMEOUT_MS = 120_000;
const CLONE_TIMEOUT_MS = 600_000;
const MAX_ERROR_CHARS = 2000;

const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const GITHUB_SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
const GIT_URL = /^(?:(?:https?|ssh|git|file):\/\/\S+|[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*:\S+)$/;

interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const commandEnv = (cwd: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    // `list` is polled, so it must not contend for index.lock with real git work.
    GIT_OPTIONAL_LOCKS: "0",
    // Stops a directory with a corrupt .git from resolving to an enclosing repository.
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
};

const run = (
  file: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeout: number
): Effect.Effect<CommandResult> =>
  Effect.callback<CommandResult>((resume) => {
    const child = execFile(
      file,
      [...args],
      { cwd, env: commandEnv(cwd), timeout, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resume(Effect.succeed({ code: 0, stdout, stderr }));
          return;
        }
        const reason = err.killed ? `${file} was killed (timeout ${timeout}ms)` : err.message;
        resume(
          Effect.succeed({
            code: typeof err.code === "number" ? err.code : -1,
            stdout,
            stderr: err.killed || stderr.trim().length === 0 ? `${reason}\n${stderr}` : stderr,
          })
        );
      }
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const isSafeSegment = (value: string | undefined): value is string =>
  value !== undefined && SAFE_SEGMENT.test(value);

const hasOwnGit = (dir: string): boolean => fs.existsSync(path.join(dir, ".git"));

const subdirectories = (dir: string): ReadonlyArray<string> => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
};

const commandError = (result: CommandResult): string =>
  // Never echo credentials embedded in a remote URL.
  result.stderr.trim().replace(/:\/\/[^/@\s]+@/g, "://***@").slice(-MAX_ERROR_CHARS) ||
  `Command exited with code ${result.code}.`;

const makeWorkspaceManager = (base: string): WorkspaceManagerShape => {
  const inspect = (
    name: string,
    kind: WorkspaceEntry["kind"],
    dir: string
  ): Effect.Effect<WorkspaceEntry> =>
    run("git", ["status", "--porcelain=v2", "--branch"], dir, QUERY_TIMEOUT_MS).pipe(
      Effect.map((result) => {
        let branch: string | null = null;
        let headSha: string | null = null;
        let dirtyCount = 0;
        if (result.code === 0) {
          for (const line of result.stdout.split("\n")) {
            if (line.startsWith("# branch.oid ")) {
              const oid = line.slice("# branch.oid ".length);
              headSha = oid === "(initial)" ? null : oid;
            } else if (line.startsWith("# branch.head ")) {
              const head = line.slice("# branch.head ".length);
              branch = head === "(detached)" ? null : head;
            } else if (line.length > 0 && !line.startsWith("#")) {
              dirtyCount += 1;
            }
          }
        }
        return {
          name,
          kind,
          branch,
          head_sha: headSha,
          dirty_count: dirtyCount,
          container_path: dir,
          host_view_path: toHostViewPath(dir),
        };
      })
    );

  const list: WorkspaceManagerShape["list"] = Effect.suspend(() => {
    const worktreesRoot = path.join(base, WORKTREES_DIRNAME);
    const repos = subdirectories(base)
      .filter((name) => name !== WORKTREES_DIRNAME)
      .map((name) => ({ name, kind: "repo" as const, dir: path.join(base, name) }));
    const worktrees = subdirectories(worktreesRoot).flatMap((repoName) =>
      subdirectories(path.join(worktreesRoot, repoName)).map((name) => ({
        name,
        kind: "worktree" as const,
        dir: path.join(worktreesRoot, repoName, name),
      }))
    );
    const claudeWorktrees = repos.flatMap((r) => {
      const ccRoot = path.join(r.dir, ".claude", "worktrees");
      return subdirectories(ccRoot).map((name) => ({
        name: `${r.name}/${name}`,
        kind: "worktree" as const,
        dir: path.join(ccRoot, name),
      }));
    });
    return Effect.forEach(
      [...repos, ...worktrees, ...claudeWorktrees].filter((c) => hasOwnGit(c.dir)),
      (c) => inspect(c.name, c.kind, c.dir),
      { concurrency: LIST_CONCURRENCY }
    );
  });

  const clone = (input: WorkspaceManageInput): Effect.Effect<JsonObject> =>
    Effect.gen(function* () {
      const fail = (error: string): JsonObject => ({ ok: false, action: "clone", error });
      const repo = input.repo?.trim();
      if (!repo) return fail("`repo` is required for clone.");
      const isSlug = GITHUB_SLUG.test(repo);
      if (!isSlug && !GIT_URL.test(repo)) {
        return fail("`repo` must be 'owner/name' or an https, ssh, git or file URL.");
      }
      const targetName =
        input.target_name ??
        repo
          .replace(/\/+$/, "")
          .replace(/\.git$/, "")
          .split(/[/:]/)
          .at(-1);
      if (!isSafeSegment(targetName)) {
        return fail(
          "`target_name` must be a single directory name starting with a letter, digit or underscore."
        );
      }
      const target = path.join(base, targetName);
      if (fs.existsSync(target)) return fail(`Target already exists: ${target}`);

      const result = isSlug
        ? yield* run("gh", ["repo", "clone", repo, target], base, CLONE_TIMEOUT_MS)
        : yield* run("git", ["clone", "--", repo, target], base, CLONE_TIMEOUT_MS);
      if (result.code !== 0) return fail(commandError(result));
      return {
        ok: true,
        action: "clone",
        status: "cloned",
        name: targetName,
        container_path: target,
        host_view_path: toHostViewPath(target),
      };
    });

  const resolveWorktree = (input: WorkspaceManageInput) => {
    const { repo_name: repoName, worktree_name: worktreeName } = input;
    if (!isSafeSegment(repoName) || !isSafeSegment(worktreeName)) {
      return {
        error:
          "`repo_name` and `worktree_name` are required and must each be a single directory name starting with a letter, digit or underscore.",
      };
    }
    const repoDir = path.join(base, repoName);
    if (!hasOwnGit(repoDir)) return { error: `Not a git repository: ${repoDir}` };
    return {
      worktreeName,
      repoDir,
      target: path.join(base, WORKTREES_DIRNAME, repoName, worktreeName),
    };
  };

  const worktreeAdd = (input: WorkspaceManageInput): Effect.Effect<JsonObject> =>
    Effect.gen(function* () {
      const fail = (error: string): JsonObject => ({ ok: false, action: "worktree_add", error });
      const resolved = resolveWorktree(input);
      if (resolved.error !== undefined) return fail(resolved.error);
      const { repoDir, target, worktreeName } = resolved;
      const git = (args: ReadonlyArray<string>, timeout = QUERY_TIMEOUT_MS) =>
        run("git", args, repoDir, timeout);

      const branch = input.branch ?? worktreeName;
      if (branch.startsWith("-")) return fail("`branch` must not start with '-'.");
      const valid = yield* git(["check-ref-format", "--branch", branch]);
      // Shorthand such as `@{-1}` is accepted by git but expands to another name.
      if (valid.code !== 0 || valid.stdout.trim() !== branch) {
        return fail(`Invalid branch name: ${branch}`);
      }
      if (fs.existsSync(target)) return fail(`Target already exists: ${target}`);

      const local = yield* git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      let args: ReadonlyArray<string>;
      if (local.code === 0) {
        args = ["worktree", "add", "--", target, branch];
      } else {
        const remotes = yield* git([
          "for-each-ref",
          "--format=%(refname)",
          `refs/remotes/*/${branch}`,
        ]);
        if (remotes.code !== 0) return fail(commandError(remotes));
        const refs = remotes.stdout.split("\n").filter((ref) => ref.length > 0);
        const originRef = `refs/remotes/origin/${branch}`;
        const remoteRef = refs.includes(originRef) ? originRef : refs[0];
        if (refs.length > 1 && remoteRef !== originRef) {
          return fail(`Branch '${branch}' exists on several remotes: ${refs.join(", ")}`);
        }
        args = remoteRef
          ? ["worktree", "add", "--track", "-b", branch, "--", target, remoteRef]
          : ["worktree", "add", "-b", branch, "--", target];
      }

      const result = yield* git(args, WORKTREE_TIMEOUT_MS);
      if (result.code !== 0) return fail(commandError(result));
      return {
        ok: true,
        action: "worktree_add",
        branch,
        container_path: target,
        host_view_path: toHostViewPath(target),
      };
    });

  const worktreeRemove = (input: WorkspaceManageInput): Effect.Effect<JsonObject> =>
    Effect.gen(function* () {
      const fail = (error: string): JsonObject => ({
        ok: false,
        action: "worktree_remove",
        error,
      });
      const resolved = resolveWorktree(input);
      if (resolved.error !== undefined) return fail(resolved.error);
      const result = yield* run(
        "git",
        ["worktree", "remove", "--force", "--", resolved.target],
        resolved.repoDir,
        WORKTREE_TIMEOUT_MS
      );
      if (result.code !== 0) return fail(commandError(result));
      return {
        ok: true,
        action: "worktree_remove",
        container_path: resolved.target,
        host_view_path: toHostViewPath(resolved.target),
      };
    });

  return {
    list,
    manage: (input) => {
      switch (input.action) {
        case "list":
          return list.pipe(
            Effect.map((entries) => ({
              ok: true,
              action: "list",
              workspaces: entries.map((entry) => ({ ...entry })),
            }))
          );
        case "clone":
          return clone(input);
        case "worktree_add":
          return worktreeAdd(input);
        case "worktree_remove":
          return worktreeRemove(input);
      }
    },
  };
};

export const makeWorkspaceManagerLayer = (baseDir?: string) =>
  Layer.effect(
    WorkspaceManager,
    Effect.sync(() =>
      makeWorkspaceManager(path.resolve(baseDir ?? process.env.WORKSPACES_DIR ?? WORKSPACES_DIR))
    )
  );

export const WorkspaceManagerLive = makeWorkspaceManagerLayer();
