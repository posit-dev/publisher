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
  /** Branch name, or for a detached HEAD, a tag pointing at it. */
  source_branch?: string;
  source_commit?: string;
  /** Subject line of the HEAD commit message. */
  source_description?: string;
};

/** Runs git with the given arguments; undefined on any failure. */
type Git = (args: string[]) => Promise<string | undefined>;

const GIT_TIMEOUT_MS = 5000;
// File listings can be large in a big project; running out of buffer must
// not be mistaken for an empty listing.
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Runs git in `cwd`; resolves to its raw stdout, or undefined on any failure
 * (including timeout, output overflow, and cancellation via `signal`).
 */
function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        signal,
      },
      (err, stdout) => {
        if (err?.killed && !signal?.aborted) {
          // A slow git in a large repository would otherwise leave no trace
          // of why, for example, the commit was marked dirty.
          logger.info(
            `git ${args[0]} timed out after ${GIT_TIMEOUT_MS / 1000}s; ` +
              `continuing without its result`,
          );
        }
        resolve(err ? undefined : stdout);
      },
    );
  });
}

/**
 * Detects git metadata for the project at `projectDir`, which may be a
 * subdirectory of a repository. Returns undefined when git is unavailable,
 * the directory is not in a repository, or nothing useful could be read.
 *
 * `bundledFiles` lists the project files that went into the bundle, relative
 * to `projectDir` with forward slashes; a file outside `projectDir` starts
 * with `../`. The commit gets a `-dirty` suffix
 * when the bundle can't be shown to match it; see `bundleDiffersFromHead`.
 */
export async function detectGitMetadata(
  projectDir: string,
  bundledFiles: readonly string[],
  signal?: AbortSignal,
): Promise<GitMetadata | undefined> {
  const git: Git = (args) => runGit(projectDir, args, signal);
  const gitLine: Git = async (args) => (await git(args))?.trim();

  if ((await git(["rev-parse", "--git-dir"])) === undefined) {
    logger.debug(`No git repository found at ${projectDir}`);
    return undefined;
  }

  const [commit, subject, dirty, branch, remoteUrl] = await Promise.all([
    gitLine(["rev-parse", "HEAD"]),
    // With log.showSignature set, git prints the signature check of a signed
    // commit ahead of the formatted subject.
    gitLine(["log", "-1", "--no-show-signature", "--format=%s"]),
    bundleDiffersFromHead(git, bundledFiles),
    detectBranch(gitLine),
    detectRemoteUrl(gitLine),
  ]);

  const metadata: GitMetadata = { source: "git" };
  if (commit) {
    metadata.source_commit = dirty ? `${commit}-dirty` : commit;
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

function isPublisherPath(file: string): boolean {
  return file === ".posit" || file.startsWith(".posit/");
}

function splitNul(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/**
 * Whether `file` or a directory containing it is in `paths`. git reports a
 * changed submodule by its directory, not by the files in it.
 */
function hasFileOrParent(paths: ReadonlySet<string>, file: string): boolean {
  for (let p = file; p !== "." && p !== "/"; p = path.posix.dirname(p)) {
    if (paths.has(p)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the bundle may differ from the HEAD commit: true when a bundled
 * file is not tracked by git (untracked or ignored) or differs from HEAD
 * (staged or not), or when a tracked file in the project directory has been
 * deleted, since the bundle can't contain it. Files in submodules count as
 * tracked, and as changed when their submodule differs from the commit
 * recorded in HEAD. Files changed but left out of the bundle don't count.
 * Neither do files under `.posit/`, where Publisher writes its own state
 * (configuration, deployment records, staged lockfiles) during the deploy.
 * If git can't answer, the bundle can't be shown to match, so this returns
 * true; that includes a bundled file outside the repository.
 */
async function bundleDiffersFromHead(
  git: Git,
  bundledFiles: readonly string[],
): Promise<boolean> {
  const files = bundledFiles.filter((file) => !isPublisherPath(file));
  // Bundled files outside the project directory (such as an R lockfile
  // configured as "../renv.lock") need naming, since "." doesn't cover them.
  const outsideProject = files
    .filter((file) => file.startsWith("../"))
    .map((file) => `:(literal)${file}`);
  const pathspec = ["--", ".", ":(exclude).posit", ...outsideProject];
  // The listings print paths relative to the repository root, NUL-separated
  // and unquoted; --show-prefix gives the project directory's place in it.
  const [prefix, tracked, changes] = await Promise.all([
    git(["rev-parse", "--show-prefix"]),
    git(["ls-files", "--recurse-submodules", "--full-name", "-z", ...pathspec]),
    git([
      "diff",
      "HEAD",
      "--name-status",
      "--no-renames",
      "--no-ext-diff",
      // Override diff.ignoreSubmodules and .gitmodules ignore settings.
      "--ignore-submodules=none",
      "-z",
      ...pathspec,
    ]),
  ]);
  if (prefix === undefined || tracked === undefined || changes === undefined) {
    logger.debug("git could not list files; marking commit as dirty");
    return true;
  }

  const trackedFiles = new Set(splitNul(tracked));
  const changedPaths = new Set<string>();
  // --name-status -z output alternates status letter and path.
  const fields = splitNul(changes);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    if (status === "D") {
      logger.debug(`Tracked file deleted: ${file}; marking commit as dirty`);
      return true;
    }
    if (file) {
      changedPaths.add(file);
    }
  }

  // Only the trailing newline: directory names may end in spaces.
  const projectPrefix = prefix.replace(/\n$/, "");
  const differing = files.find((file) => {
    const repoPath = path.posix.normalize(projectPrefix + file);
    return (
      !trackedFiles.has(repoPath) || hasFileOrParent(changedPaths, repoPath)
    );
  });
  if (differing !== undefined) {
    logger.debug(
      `Bundled file ${differing} is uncommitted; marking commit as dirty`,
    );
    return true;
  }
  return false;
}

/** Current branch name; for a detached HEAD, an exactly-matching tag if any. */
async function detectBranch(gitLine: Git): Promise<string | undefined> {
  const branch = await gitLine(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch && branch !== "HEAD") {
    return branch;
  }
  return (
    (await gitLine(["describe", "--exact-match", "--tags", "HEAD"])) ||
    undefined
  );
}

/** URL of the `origin` remote, or of the only remote if there is just one. */
async function detectRemoteUrl(gitLine: Git): Promise<string | undefined> {
  const origin = await gitLine(["remote", "get-url", "origin"]);
  if (origin) {
    return origin;
  }
  const remotes = (await gitLine(["remote"]))?.split("\n").filter(Boolean);
  const [only] = remotes ?? [];
  if (remotes?.length === 1 && only) {
    return gitLine(["remote", "get-url", only]);
  }
  return undefined;
}

/**
 * Hosts that serve git over ssh only, mapped to the host of their web UI.
 * GitHub and GitLab offer these for networks that block port 22.
 */
const SSH_ONLY_HOSTS: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
};

/**
 * Converts an ssh host and repository path to the https URL of the
 * repository's web page.
 */
function sshToHttps(host: string, repoPath: string): string {
  const webHost = SSH_ONLY_HOSTS[host.toLowerCase()] ?? host;
  const pathname = repoPath.replace(/^\/+/, "");
  // Azure DevOps: ssh.dev.azure.com:v3/org/project/repo is served at
  // https://dev.azure.com/org/project/_git/repo.
  const azure = /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (host.toLowerCase() === "ssh.dev.azure.com" && azure) {
    return `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}`;
  }
  return `https://${webHost}/${pathname}`;
}

/**
 * Converts a git remote URL to an https URL suitable for display and linking
 * on Connect. Any embedded credentials (user/password/token) are removed.
 * Returns undefined for URLs that don't name a network host (local paths,
 * file:// URLs), since those mean nothing to the server.
 *
 *   git@github.com:org/repo.git                → https://github.com/org/repo.git
 *   ssh://git@ssh.github.com:443/org/repo.git  → https://github.com/org/repo.git
 *   ssh://git@host:2222/org/repo.git           → https://host/org/repo.git
 *   https://user:token@host/org/repo.git       → https://host/org/repo.git
 */
export function normalizeGitUrl(url: string): string | undefined {
  // scp-like syntax: [user@]host:path (no scheme, no slash before the colon).
  // A one-letter "host" is a Windows drive letter, as git also treats it.
  // The path may be absolute, as in git@host:/srv/repo.git.
  const scp = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(.+)$/.exec(url);
  if (scp?.[1] && scp[2] && !url.includes("://")) {
    return sshToHttps(scp[1], scp[2]);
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
      return sshToHttps(parsed.hostname, parsed.pathname);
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
