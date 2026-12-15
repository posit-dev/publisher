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

/** Time allowed for all of detection, so a slow git can't hold up a deploy. */
const GIT_TIME_LIMIT_MS = 10_000;
// File listings can be large in a big project; running out of buffer must
// not be mistaken for an empty listing.
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export type DetectGitMetadataOptions = {
  /**
   * Whether a project file that isn't on disk would have been bundled, so
   * that deleting it changes the bundle. Without it, deleting any committed
   * file in the project directory marks the commit dirty.
   */
  isBundledPath?: (relativePath: string) => boolean;
  signal?: AbortSignal;
} & GitSearch;

/** Which git to run, and how far up from the project to look for a repository. */
export type GitSearch = {
  /** The git executable; defaults to `git` on the PATH. */
  gitPath?: string;
  /**
   * Use a repository rooted at this directory or below it, never one above
   * it. Without it, git looks in every parent directory, and may find, for
   * example, a dotfiles repository in the home directory.
   */
  searchRoot?: string;
};

/**
 * Returns a function that runs git in `cwd` and resolves to its raw stdout,
 * or undefined on any failure (including running out of output buffer,
 * passing the shared time limit, and cancellation via `signal`).
 */
function gitRunner(
  cwd: string,
  { gitPath = "git", searchRoot }: GitSearch,
  signal: AbortSignal | undefined,
): Git {
  // git won't move up into a ceiling directory, so the parent of the
  // search root stops it at the search root.
  const ceiling = searchRoot ? path.dirname(searchRoot) : undefined;
  const env =
    ceiling && ceiling !== searchRoot
      ? { ...process.env, GIT_CEILING_DIRECTORIES: ceiling }
      : undefined;
  const deadline = AbortSignal.timeout(GIT_TIME_LIMIT_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let reportedDeadline = false;
  return (args) =>
    new Promise((resolve) => {
      execFile(
        gitPath,
        // Don't take the index lock to refresh it, which could make a git
        // command the user runs meanwhile fail.
        ["--no-optional-locks", ...args],
        {
          cwd,
          env,
          maxBuffer: GIT_MAX_BUFFER,
          windowsHide: true,
          signal: combined,
        },
        (err, stdout) => {
          // Leave a trace of why, for example, the commit was marked dirty.
          if (
            err &&
            "code" in err &&
            err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ) {
            logger.info(
              `git ${args[0]} printed more than ` +
                `${GIT_MAX_BUFFER / (1024 * 1024)} MB; ` +
                `continuing without its result`,
            );
          } else if (
            err &&
            deadline.aborted &&
            !signal?.aborted &&
            !reportedDeadline
          ) {
            reportedDeadline = true;
            logger.info(
              `git took longer than ${GIT_TIME_LIMIT_MS / 1000}s; ` +
                `continuing without its results`,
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
 * the directory is not in a repository rooted at or below `searchRoot`, or
 * nothing useful could be read.
 *
 * `bundledFiles` lists the project files that went into the bundle, relative
 * to `projectDir` with forward slashes. The commit gets a `-dirty` suffix when the
 * bundle can't be shown to match it; see `bundleDiffersFromHead`.
 */
export async function detectGitMetadata(
  projectDir: string,
  bundledFiles: readonly string[],
  options: DetectGitMetadataOptions = {},
): Promise<GitMetadata | undefined> {
  const git = gitRunner(projectDir, options, options.signal);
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
    bundleDiffersFromHead(git, bundledFiles, options.isBundledPath),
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
 * (staged or not), or when a tracked file that `isBundledPath` says would
 * be bundled has been deleted, since the bundle can't contain it. Files in
 * submodules count as tracked, and as changed when their submodule differs
 * from the commit recorded in HEAD. Files changed but left out of the bundle
 * don't count. Neither do files under `.posit/`, where Publisher writes its
 * own state (configuration, deployment records, staged lockfiles) during the
 * deploy. If git can't answer, the bundle can't be shown to match, so this
 * returns true. So does a bundled file outside the project directory (a
 * path starting with `../`): content must be self-contained, and such a file
 * isn't checked.
 *
 * git compares a tracked symlink by its target path, not the contents of
 * the file it points to, so a changed file reached through a committed
 * symlink isn't detected. Files bundled from a symlinked directory aren't
 * tracked under that path and always count as uncommitted. So does a file
 * whose name on disk differs from the name git tracks only in case or in
 * Unicode normalization (as macOS git, with core.precomposeunicode, reports
 * names in NFC).
 */
async function bundleDiffersFromHead(
  git: Git,
  bundledFiles: readonly string[],
  isBundledPath: (relativePath: string) => boolean = () => true,
): Promise<boolean> {
  const files = bundledFiles.filter((file) => !isPublisherPath(file));
  // Only a configuration that breaks the rules gets one, such as an R
  // package_file of "../renv.lock".
  const outsideProject = files.find((file) => file.startsWith("../"));
  if (outsideProject !== undefined) {
    logger.debug(
      `Bundled file ${outsideProject} is outside the project directory; ` +
        `marking commit as dirty`,
    );
    return true;
  }
  const pathspec = ["--", ".", ":(exclude).posit"];
  // The listings print paths relative to the repository root, NUL-separated
  // and unquoted; --show-prefix gives the project directory's place in it.
  const [prefix, tracked, changes] = await Promise.all([
    git(["rev-parse", "--show-prefix"]),
    git(["ls-files", "--recurse-submodules", "--full-name", "-z", ...pathspec]),
    git([
      "diff",
      "HEAD",
      "--name-status",
      // Print paths from the repository root even with diff.relative set.
      "--no-relative",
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

  // Only the trailing newline: directory names may end in spaces.
  const projectPrefix = prefix.replace(/\n$/, "");
  const trackedFiles = new Set(splitNul(tracked));
  const changedPaths = new Set<string>();
  // --name-status -z output alternates status letter and path.
  const fields = splitNul(changes);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    if (!file) {
      continue;
    }
    if (status === "D") {
      if (isBundledPath(file.slice(projectPrefix.length))) {
        logger.debug(`Tracked file deleted: ${file}; marking commit as dirty`);
        return true;
      }
      continue;
    }
    changedPaths.add(file);
  }

  const differing = files.find((file) => {
    const repoPath = projectPrefix + file;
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
  // Fails for a detached HEAD. The ref is shortened here because git's own
  // shortening (`--short`, `--abbrev-ref`) gives `heads/main` when a tag is
  // also named `main`.
  const ref = await gitLine(["symbolic-ref", "-q", "HEAD"]);
  if (ref?.startsWith("refs/heads/")) {
    return ref.slice("refs/heads/".length);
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
