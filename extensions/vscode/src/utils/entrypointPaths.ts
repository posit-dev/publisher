// Copyright (C) 2026 by Posit Software, PBC.

import path from "path";
import { ContentType } from "src/api/types/configurations";
import { entrypointFile } from "src/api/types/entrypoint";
import { entrypointDeploysFile } from "src/inspect/detectors/rshiny";

/**
 * Write a relative path with forward slashes, normalized, with "." for an
 * empty path and no trailing slash. Workspace-relative paths in this module use this form.
 */
export function toPosix(p: string): string {
  const posix = p.split(path.sep).join("/").replace(/\\/g, "/");
  return path.posix.normalize(posix || ".").replace(/(?<=.)\/+$/, "");
}

/**
 * List a workspace-relative folder and each of its parents up to the
 * workspace root, deepest first: `a/b` gives `["a/b", "a", "."]`.
 */
export function ancestorDirs(relDir: string): string[] {
  const dirs: string[] = [];
  let current = toPosix(relDir);
  if (current.startsWith("..")) {
    return dirs;
  }
  for (;;) {
    dirs.push(current);
    if (current === ".") {
      return dirs;
    }
    current = path.posix.dirname(current);
  }
}

/**
 * Reports whether a configuration in `configProjectDir` deploys the file at
 * `relFilePath`. Both paths are relative to the workspace root. The
 * configuration's entrypoint can be a file path, a module reference or a
 * Shiny Express entrypoint; see entrypointFile.
 */
export function configDeploysFile(
  config: { type: ContentType; entrypoint?: string },
  configProjectDir: string,
  relFilePath: string,
): boolean {
  const file = entrypointFile(config);
  if (file === undefined) {
    return false;
  }
  const fromProject = path.posix.relative(
    toPosix(configProjectDir),
    toPosix(relFilePath),
  );
  if (fromProject.startsWith("..")) {
    return false;
  }
  return entrypointDeploysFile(
    { type: config.type, entrypoint: file },
    fromProject,
  );
}
