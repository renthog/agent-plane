import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const WORKSPACES_DIR = process.env.WORKSPACES_DIR ?? "/workspaces";

const resolveHostWorkspacesView = (): string => {
  const explicit = process.env.HOST_WORKSPACES_VIEW?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const hostHome = process.env.HOST_HOME?.trim();
  if (hostHome) return `${hostHome.replace(/\/+$/, "")}/OrbStack/docker/volumes/workspaces`;
  return "/host-workspaces";
};

export const HOST_WORKSPACES_VIEW = resolveHostWorkspacesView();

const FIX_OWNER_BIN = "/usr/local/bin/fix-workspaces-owner";

/**
 * Reclaims ownership (`501:20`) on any files or folders written as `uid=0`
 * through macOS OrbStack FUSE mounts before unprivileged `dev` operations run.
 */
export const syncWorkspacesOwnership = (): void => {
  try {
    if (fs.existsSync(FIX_OWNER_BIN)) {
      execFileSync(FIX_OWNER_BIN, [], { stdio: "ignore", timeout: 5000 });
    }
  } catch {
    // Best-effort; non-fatal in local test environments.
  }
};

/**
 * Normalizes either a host OrbStack reverse-mount path
 * (`~/OrbStack/docker/volumes/workspaces/foo`) or a container path
 * (`/workspaces/foo` or relative `foo`) into a resolved container path.
 */
export const toContainerPath = (inputPath?: string | undefined): string => {
  if (!inputPath || inputPath.trim().length === 0) {
    return WORKSPACES_DIR;
  }
  const trimmed = inputPath.trim();
  if (trimmed === HOST_WORKSPACES_VIEW) {
    return WORKSPACES_DIR;
  }
  if (trimmed.startsWith(`${HOST_WORKSPACES_VIEW}/`)) {
    const rel = trimmed.slice(HOST_WORKSPACES_VIEW.length + 1);
    return path.resolve(WORKSPACES_DIR, rel);
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(WORKSPACES_DIR, trimmed);
};

/**
 * Maps a container path under `/workspaces/...` to its one-way host OrbStack
 * filesystem view (`~/OrbStack/docker/volumes/workspaces/...`) so the host
 * agent's native file tools can open and edit it directly.
 */
export const toHostViewPath = (containerPath: string): string | null => {
  const resolved = path.resolve(containerPath);
  if (resolved === WORKSPACES_DIR) {
    return HOST_WORKSPACES_VIEW;
  }
  if (resolved.startsWith(`${WORKSPACES_DIR}/`)) {
    const rel = resolved.slice(WORKSPACES_DIR.length + 1);
    return `${HOST_WORKSPACES_VIEW}/${rel}`;
  }
  return null;
};
