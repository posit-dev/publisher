// Copyright (C) 2026 by Posit Software, PBC.

import { execFile } from "node:child_process";
import * as path from "node:path";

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

/** Time allowed for all of detection, so a slow git can't hold up a deploy. */
const GIT_TIME_LIMIT_MS = 10_000;

/**
 * Detects git metadata for the project at `projectDir`, which may be a
 * subdirectory of a repository. Only a repository rooted at or below
 * `searchRoot` is used, so that, for example, a dotfiles repository in the
 * home directory isn't picked up. Returns undefined when git is unavailable,
 * no repository is found, or nothing useful could be read.
 *
 * The commit gets a `-dirty` suffix when anything in the project directory
 * (other than Publisher's own files in `.posit/`) differs from HEAD: staged,
 * unstaged, or untracked changes, including in submodules.
 */
export async function detectGitMetadata(
  projectDir: string,
  searchRoot: string,
  signal?: AbortSignal,
): Promise<GitMetadata | undefined> {
  if (signal?.aborted) {
    return undefined;
  }
  // git won't move up into a ceiling directory, so the parent of the search
  // root stops it there.
  const ceiling = path.dirname(searchRoot);
  const env =
    ceiling !== searchRoot
      ? { ...process.env, GIT_CEILING_DIRECTORIES: ceiling }
      : undefined;
  const deadline = AbortSignal.timeout(GIT_TIME_LIMIT_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;

  // Runs git in the project directory; trimmed stdout, or undefined on any
  // failure.
  const git = (args: string[]) =>
    new Promise<string | undefined>((resolve) => {
      execFile(
        "git",
        // Don't take the index lock to refresh it, which could make a git
        // command the user runs meanwhile fail.
        ["--no-optional-locks", ...args],
        { cwd: projectDir, env, windowsHide: true, signal: combined },
        (err, stdout) => {
          if (err) {
            logger.debug(`git ${args[0]} failed: ${err.message}`);
          }
          resolve(err ? undefined : stdout.trim());
        },
      );
    });

  const [commit, subject, status, ref, remoteUrl] = await Promise.all([
    git(["rev-parse", "HEAD"]),
    // With log.showSignature set, git prints the signature check of a signed
    // commit ahead of the formatted subject.
    git(["log", "-1", "--no-show-signature", "--format=%s"]),
    git([
      "status",
      "--porcelain",
      "--ignore-submodules=none",
      "--",
      ".",
      ":(exclude).posit",
    ]),
    // Fails for a detached HEAD.
    git(["symbolic-ref", "-q", "HEAD"]),
    git(["remote", "get-url", "origin"]),
  ]);

  const metadata: GitMetadata = { source: "git" };
  if (commit) {
    // If git couldn't report the status, the bundle can't be shown to match.
    const dirty = status !== "";
    metadata.source_commit = dirty ? `${commit}-dirty` : commit;
    if (subject) {
      metadata.source_description = subject;
    }
  }
  // Shortened here because git's own shortening gives `heads/main` when a
  // tag is also named `main`.
  if (ref?.startsWith("refs/heads/")) {
    metadata.source_branch = ref.slice("refs/heads/".length);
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
  const scp = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(.+)$/.exec(url);
  if (scp?.[1] && scp[2] && !url.includes("://")) {
    return `https://${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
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
