// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs";

import { workspace } from "vscode";

// Settings lookups shared by modules that can't import extension.ts (which
// imports them).

/** The positPublisher.verifyCertificates setting; defaults to true. */
export function verifyCertificates(): boolean {
  return (
    workspace
      .getConfiguration("positPublisher")
      .get<boolean>("verifyCertificates") ?? true
  );
}

/**
 * The git executable named by the VS Code git extension's `git.path`
 * setting (a path, or a list of paths tried in order): the first that is
 * a file, or undefined when none is set or found.
 */
export function configuredGitPath(): string | undefined {
  const setting = workspace
    .getConfiguration("git")
    .get<string | string[] | null>("path");
  const candidates = Array.isArray(setting) ? setting : [setting];
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate !== "" && isFile(candidate),
  );
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
