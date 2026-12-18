// Copyright (C) 2026 by Posit Software, PBC.

import { execFile } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import {
  GetRPackagesResponse,
  RPackage,
  RRepositoryConfig,
  RVersionConfig,
} from "src/api/types/packages";

import { fileExistsAt, readFileText } from "../utils/fsUtils";
import type { PositronRSettings } from "../api/types/positron";

const DEFAULT_RENV_LOCKFILE = "renv.lock";
const R_SCAN_TIMEOUT = 300_000; // 5 minutes — renv operations can be slow
// Long enough for a slow R start (antivirus, a network-heavy Rprofile.site).
const RENV_CHECK_TIMEOUT = 120_000; // 2 minutes
const INSTALL_STDERR_TAIL_LINES = 20;

// --- Lockfile reading ---

// Raw types matching the PascalCase keys in renv.lock JSON files.
interface RenvLockfile {
  R: {
    Version: string;
    Repositories: Array<{ Name: string; URL: string }>;
  };
  Packages: Record<
    string,
    {
      Package: string;
      Version: string;
      Source: string;
      Repository: string;
    }
  >;
}

/**
 * Read an renv.lock file and return the parsed lockfile response,
 * transforming PascalCase keys to the lowercase format used by the API types.
 * Returns null if the file doesn't exist or can't be read.
 * Throws if the file exists but contains invalid JSON.
 */
export async function readLockfile(
  filePath: string,
): Promise<GetRPackagesResponse | null> {
  const content = await readFileText(filePath);
  if (content === null) {
    return null;
  }

  const raw: RenvLockfile = JSON.parse(content);

  const repositories: RRepositoryConfig[] = (raw.R?.Repositories ?? []).map(
    (repo) => ({
      name: repo.Name,
      url: repo.URL,
    }),
  );

  const r: RVersionConfig = {
    version: raw.R?.Version ?? "",
    repositories,
  };

  const packages: Record<string, RPackage> = {};
  for (const [key, pkg] of Object.entries(raw.Packages ?? {})) {
    packages[key] = {
      package: pkg.Package,
      version: pkg.Version,
      source: pkg.Source,
      repository: pkg.Repository,
    };
  }

  return { r, packages };
}

/**
 * Get the R packages from a project's renv.lock file.
 * Throws if the lockfile does not exist or contains invalid JSON.
 */
export async function getRPackages(
  projectDir: string,
  packageFile: string,
): Promise<GetRPackagesResponse> {
  const filePath = path.join(projectDir, packageFile);
  const result = await readLockfile(filePath);
  if (result === null) {
    throw new Error(`Lockfile not found: ${filePath}`);
  }
  return result;
}

// --- R dependency scanning ---

function repoSettings(settings?: PositronRSettings): {
  mode: string;
  ppm: string;
} {
  return {
    mode: (settings?.defaultRepositories ?? "").trim().toLowerCase() || "auto",
    ppm: (settings?.packageManagerRepository ?? "").trim(),
  };
}

/**
 * Compute the CRAN repository URL from Positron R settings.
 */
export function repoURLFromOptions(settings?: PositronRSettings): string {
  const { mode, ppm } = repoSettings(settings);
  return repoURLFrom(mode, ppm);
}

/**
 * Compute the repository URL for installing renv with R directly.
 *
 * Unlike repoURLFromOptions, this returns "" when the settings don't name a
 * repository (no settings, as in VS Code, or "auto" with no Package Manager
 * URL), so the install uses the repositories R itself is configured with,
 * such as an internal mirror set in Rprofile.site. The scan keeps
 * cloud.r-project.org as its default because that URL is recorded in the
 * lockfile and the manifest, so it has to be one Connect can reach; an
 * install only has to work from this machine.
 */
export function installRepoURLFromOptions(
  settings?: PositronRSettings,
): string {
  const { mode, ppm } = repoSettings(settings);
  if (mode === "auto" && !ppm) {
    return "";
  }
  return repoURLFrom(mode, ppm);
}

function repoURLFrom(mode: string, ppm: string): string {
  switch (mode) {
    case "auto":
      if (ppm) {
        // trim trailing slash
        return ppm.replace(/\/+$/, "");
      }
      return "https://cloud.r-project.org";
    case "posit-ppm":
      return "https://packagemanager.posit.co/cran/latest";
    case "rstudio":
      return "https://cran.rstudio.com";
    case "none":
      return "";
    default:
      if (mode.startsWith("http://") || mode.startsWith("https://")) {
        return mode.replace(/\/+$/, "");
      }
      return "";
  }
}

/**
 * Validate that a string is safe for injection into an R string literal.
 * Rejects characters that could break the R code: double-quote, newline, carriage-return.
 */
function validateRStringLiteral(value: string, label: string): void {
  if (/["\n\r]/.test(value)) {
    throw new Error(
      `${label} contains invalid characters: ${JSON.stringify(value)}`,
    );
  }
}

/**
 * Validate the base filename of a lockfile path.
 * The saveName may contain slashes (e.g. ".renv/profiles/staging/renv.lock"),
 * but the base filename must not contain path traversal components.
 */
function validateSaveName(saveName: string): void {
  const base = path.posix.basename(saveName);
  if (!base || base === "." || base === "..") {
    throw new Error(`Invalid lockfile name: ${JSON.stringify(saveName)}`);
  }
  // Check for directory traversal
  const normalized = path.posix.normalize(saveName);
  if (normalized.startsWith("..") || path.posix.isAbsolute(normalized)) {
    throw new Error(`Invalid lockfile path: ${JSON.stringify(saveName)}`);
  }
}

/**
 * Scan R package dependencies in a project directory using renv.
 *
 * This runs an R script that:
 * 1. Scans the project for R dependencies
 * 2. Initializes renv in the project directory
 * 3. Hydrates packages
 * 4. Creates a lockfile snapshot
 *
 * @param projectDir Absolute path to the project directory
 * @param rPath Path to the R executable
 * @param saveName Relative path for the lockfile (default: "renv.lock")
 * @param positronR Optional Positron R settings for repository configuration
 */
export async function scanRPackages(
  projectDir: string,
  rPath: string,
  saveName?: string,
  positronR?: PositronRSettings,
  renvTargetDir?: string,
): Promise<void> {
  const lockfileName = saveName || DEFAULT_RENV_LOCKFILE;
  validateSaveName(lockfileName);

  // renvTargetDir gives the ability to separate where renv runs
  // (init/hydrate/snapshot) from where deps are scanned. Defaults to the
  // project dir but can be set to elsewhere.
  const targetDir = renvTargetDir ?? projectDir;

  const repoURL = repoURLFromOptions(positronR);

  // Normalize paths for the R script (use forward slashes)
  const normalizedProjectPath = projectDir.split(path.sep).join("/");
  const normalizedTargetPath = targetDir.split(path.sep).join("/");
  const normalizedLockfile = lockfileName.split(path.sep).join("/");

  // Validate strings before injecting into R code
  validateRStringLiteral(normalizedProjectPath, "Project path");
  validateRStringLiteral(normalizedTargetPath, "renv target path");
  validateRStringLiteral(normalizedLockfile, "Lockfile name");
  validateRStringLiteral(repoURL, "Repository URL");

  const script = `(function(){
  options(renv.consent = TRUE)
  repoUrl <- "${repoURL}"
  if (nzchar(repoUrl)) options(repos = c(CRAN = repoUrl))
  rPathsVec <- c("${normalizedProjectPath}")
  deps <- character()
  for (path in rPathsVec) {
    tryCatch({
      d <- renv::dependencies(path = path, progress = FALSE)
      deps <- c(deps, d$Package[!is.na(d$Package)])
    }, error = function(e) {
      # Silently skip paths that cause errors (e.g., non-existent files, directories)
      invisible()
    })
  }
  deps <- setdiff(deps, c("renv"))
  targetPath <- "${normalizedTargetPath}"
  # bare = TRUE skips auto-installing packages; hydrate() does it explicitly below
  renv::init(project = targetPath, bare = TRUE, force = TRUE)
  renv::hydrate(packages = deps, project = targetPath, prompt = FALSE)
  lockfile <- file.path(targetPath, "${normalizedLockfile}")
  renv::snapshot(project = targetPath, lockfile = lockfile, prompt = FALSE, type = "all")
  invisible()
})()`;

  await runRScriptText(rPath, script, projectDir, { label: "R scan" });

  // Verify the lockfile was created in the target directory
  const lockfilePath = path.join(targetDir, lockfileName);
  const exists = await fileExistsAt(lockfilePath);
  if (!exists) {
    throw new Error(`renv could not create lockfile: ${lockfilePath}`);
  }
}

// --- renv availability ---

/**
 * Report whether the renv package can be loaded by the R at `rPath`.
 *
 * R is run the same way `scanRPackages` runs it (no init file, renv
 * autoloader disabled, same working directory), so the answer matches the
 * library that the scan will see.
 *
 * Throws if R itself cannot be run, or if the check is aborted through
 * `signal`.
 */
export async function isRenvInstalled(
  rPath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const script = `cat(if (requireNamespace("renv", quietly = TRUE)) "RENV_INSTALLED" else "RENV_MISSING")`;
  const stdout = await runRScriptText(rPath, script, cwd, {
    label: "renv check",
    timeout: RENV_CHECK_TIMEOUT,
    signal,
  });
  if (stdout.includes("RENV_INSTALLED")) {
    return true;
  }
  if (stdout.includes("RENV_MISSING")) {
    return false;
  }
  throw new Error(`renv check failed: unexpected output from R: ${stdout}`);
}

/**
 * Install renv for the R at `rPath`, using `repoURL` as the CRAN repository
 * when it is non-empty. When it is empty, R's own repository settings are
 * used, with cloud.r-project.org if R has no CRAN mirror configured.
 *
 * R's non-interactive `install.packages()` won't create a personal library,
 * so when the default library isn't writable this creates `R_LIBS_USER` and
 * installs there. R adds that directory to the library path at startup once
 * it exists, so the dependency scan sees renv too; callers should confirm
 * that with `isRenvInstalled`.
 *
 * Throws if the installation fails, is aborted through `signal`, or renv
 * can't be loaded in the installing R process afterwards.
 */
export async function installRenv(
  rPath: string,
  cwd: string,
  repoURL: string,
  signal?: AbortSignal,
): Promise<void> {
  validateRStringLiteral(repoURL, "Repository URL");
  const script = `(function(){
  repoUrl <- "${repoURL}"
  if (nzchar(repoUrl)) {
    options(repos = c(CRAN = repoUrl))
  } else {
    # Keep any other repositories, but make sure there is a usable CRAN.
    repos <- getOption("repos")
    cran <- unname(repos["CRAN"])
    if (is.null(cran) || is.na(cran) || !nzchar(cran) || cran == "@CRAN@") {
      repos["CRAN"] <- "https://cloud.r-project.org"
      options(repos = repos)
    }
  }
  # file.access() can't tell whether a directory is writable on Windows, so
  # try creating one, as install.packages() itself does.
  canWrite <- function(dir) {
    probe <- file.path(dir, paste0("_publisher_probe_", Sys.getpid()))
    ok <- suppressWarnings(dir.create(probe, showWarnings = FALSE))
    unlink(probe, recursive = TRUE)
    ok
  }
  lib <- .libPaths()[1]
  if (!canWrite(lib)) {
    lib <- strsplit(Sys.getenv("R_LIBS_USER"), .Platform$path.sep)[[1]][1]
    if (is.na(lib) || !nzchar(lib)) {
      stop("the default R library is not writable and R_LIBS_USER is not set")
    }
    lib <- path.expand(lib)
    dir.create(lib, recursive = TRUE, showWarnings = FALSE)
    .libPaths(c(lib, .libPaths()))
  }
  install.packages("renv", lib = lib)
  if (!requireNamespace("renv", quietly = TRUE)) {
    stop(sprintf(
      "could not install renv from %s. Install renv yourself, or add an renv.lock file to the project.",
      paste(getOption("repos"), collapse = ", ")
    ))
  }
  invisible()
})()`;
  await runRScriptText(rPath, script, cwd, {
    label: "renv installation",
    signal,
    stderrTailLines: INSTALL_STDERR_TAIL_LINES,
  });
}

type RScriptOptions = {
  /** Names the operation in error messages, e.g. "R scan". */
  label: string;
  timeout?: number;
  signal?: AbortSignal;
  /** Keep only the last N lines of stderr in error messages. */
  stderrTailLines?: number;
};

/**
 * Write an R script to a temp file, run it with `rPath`, and return stdout.
 */
async function runRScriptText(
  rPath: string,
  script: string,
  cwd: string,
  options: RScriptOptions,
): Promise<string> {
  const tmpFile = path.join(
    os.tmpdir(),
    `publisher-renv-${Date.now()}-${Math.random().toString(36).slice(2)}.R`,
  );
  await writeFile(tmpFile, script, "utf-8");

  try {
    return await runRScript(rPath, tmpFile, cwd, options);
  } finally {
    try {
      await unlink(tmpFile);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function tailLines(text: string, count: number): string {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.length > count ? lines.slice(-count).join("\n") : text;
}

function runRScript(
  rPath: string,
  scriptFile: string,
  cwd: string,
  { label, timeout = R_SCAN_TIMEOUT, signal, stderrTailLines }: RScriptOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      rPath,
      ["--no-init-file", "-s", "-f", scriptFile],
      {
        cwd,
        timeout,
        signal,
        env: { ...process.env, RENV_CONFIG_AUTOLOADER_ENABLED: "FALSE" },
      },
      (error, stdout, stderr) => {
        if (error) {
          if (signal?.aborted) {
            reject(new Error(`${label} was cancelled`));
            return;
          }
          if ((error as { killed?: boolean }).killed) {
            reject(
              new Error(`${label} timed out after ${timeout / 1000} seconds`),
            );
            return;
          }
          const details =
            stderr && stderrTailLines
              ? tailLines(stderr, stderrTailLines)
              : stderr;
          const msg = details
            ? `${label} failed: ${details}`
            : `${label} failed: ${error.message}`;
          reject(new Error(msg));
          return;
        }
        resolve(stdout ?? "");
      },
    );
  });
}
