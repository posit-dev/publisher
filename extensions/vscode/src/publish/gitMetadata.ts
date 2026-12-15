// Copyright (C) 2026 by Posit Software, PBC.

import { execFile } from "node:child_process";

import { logger } from "../logging";

/**
 * Source control metadata attached to a bundle upload. Keys match the
 * bundle metadata fields Connect accepts (2025.12.0+).
 */
export type GitMetadata = {
  source: "git";
  source_repo?: string;
  source_branch?: string;
  source_commit?: string;
  /** Subject line of the HEAD commit message. */
  source_description?: string;
};

const GIT_TIMEOUT_MS = 5000;

/** Runs git in `cwd`; resolves to trimmed stdout, or undefined on any failure. */
function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/**
 * Detects git metadata for the project at `projectDir`, which may be a
 * subdirectory of a repository. Returns undefined when git is unavailable,
 * the directory is not in a repository, or nothing useful could be read.
 *
 * The commit gets a `-dirty` suffix when the project directory has
 * uncommitted changes (including untracked, non-ignored files), since the
 * bundle is built from files on disk rather than from the commit.
 */
export async function detectGitMetadata(
  projectDir: string,
): Promise<GitMetadata | undefined> {
  if ((await runGit(projectDir, ["rev-parse", "--git-dir"])) === undefined) {
    logger.debug(`No git repository found at ${projectDir}`);
    return undefined;
  }

  const [commit, subject, status, branch, remoteUrl] = await Promise.all([
    runGit(projectDir, ["rev-parse", "HEAD"]),
    runGit(projectDir, ["log", "-1", "--format=%s"]),
    runGit(projectDir, ["status", "--porcelain", "--", "."]),
    detectBranch(projectDir),
    detectRemoteUrl(projectDir),
  ]);

  const metadata: GitMetadata = { source: "git" };
  if (commit) {
    metadata.source_commit = status ? `${commit}-dirty` : commit;
    if (subject) {
      metadata.source_description = subject;
    }
  }
  if (branch) {
    metadata.source_branch = branch;
  }
  const repo = remoteUrl ? normalizeGitUrl(remoteUrl) : undefined;
  if (repo) {
    metadata.source_repo = repo;
  }

  if (!metadata.source_commit && !metadata.source_branch && !repo) {
    return undefined;
  }
  return metadata;
}

/** Current branch name; for a detached HEAD, an exactly-matching tag if any. */
async function detectBranch(cwd: string): Promise<string | undefined> {
  const branch = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch && branch !== "HEAD") {
    return branch;
  }
  return (
    (await runGit(cwd, ["describe", "--exact-match", "--tags", "HEAD"])) ||
    undefined
  );
}

/** URL of the `origin` remote, or of the only remote if there is just one. */
async function detectRemoteUrl(cwd: string): Promise<string | undefined> {
  const origin = await runGit(cwd, ["remote", "get-url", "origin"]);
  if (origin) {
    return origin;
  }
  const remotes = (await runGit(cwd, ["remote"]))?.split("\n").filter(Boolean);
  const [only] = remotes ?? [];
  if (remotes?.length === 1 && only) {
    return runGit(cwd, ["remote", "get-url", only]);
  }
  return undefined;
}

/**
 * Converts a git remote URL to an https URL suitable for display and linking
 * on Connect. Any embedded credentials (user/password/token) are removed.
 * Returns undefined for URLs that don't name a network host (local paths,
 * file:// URLs), since those mean nothing to the server.
 *
 *   git@github.com:org/repo.git           → https://github.com/org/repo.git
 *   ssh://git@host:2222/org/repo.git      → https://host/org/repo.git
 *   https://user:token@host/org/repo.git  → https://host/org/repo.git
 */
export function normalizeGitUrl(url: string): string | undefined {
  // scp-like syntax: [user@]host:path (no scheme, no slash before the colon).
  // A one-letter "host" is a Windows drive letter, as git also treats it.
  const scp = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(?!\/)(.+)$/.exec(url);
  if (scp && !url.includes("://")) {
    return `https://${scp[1]}/${scp[2]}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!parsed.hostname) {
    return undefined;
  }
  switch (parsed.protocol) {
    case "https:":
    case "http:":
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    case "ssh:":
    case "git:":
    case "git+ssh:":
    case "ssh+git:":
      // The ssh port doesn't apply to https, so use the bare hostname.
      return `https://${parsed.hostname}${parsed.pathname}`;
    default:
      return undefined;
  }
}

/**
 * Whether the Connect server accepts bundle metadata (2025.12.0+). An empty
 * or unparseable version (e.g. the server hides it) is treated as
 * unsupported.
 */
export function serverSupportsBundleMetadata(
  version: string | undefined,
): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) {
    return false;
  }
  const [year, month] = [Number(match[1]), Number(match[2])];
  return year > 2025 || (year === 2025 && month >= 12);
}
