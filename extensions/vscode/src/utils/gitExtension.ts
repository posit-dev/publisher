// Copyright (C) 2026 by Posit Software, PBC.

import { Uri, extensions, workspace } from "vscode";

import type { GitSearch } from "src/publish/gitMetadata";
import { configuredGitPath } from "src/settings";

const GIT_EXTENSION_ID = "vscode.git";

// The parts of the built-in git extension's API (version 1) used here; see
// extensions/git/src/api/git.d.ts in the VS Code repository. Positron ships
// the same extension.
interface GitApi {
  readonly state: "uninitialized" | "initialized";
  readonly git: { readonly path: string };
  getRepository(uri: Uri): { readonly rootUri: Uri } | null;
}

interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): GitApi;
}

/**
 * The built-in git extension's API, when the extension is running, enabled,
 * and done finding repositories.
 */
function gitExtensionApi(): GitApi | undefined {
  const ext = extensions.getExtension<Partial<GitExtension>>(GIT_EXTENSION_ID);
  // It starts with the window; don't hold up a deploy waiting for it.
  if (!ext?.isActive || !ext.exports?.enabled || !ext.exports.getAPI) {
    return undefined;
  }
  try {
    const api = ext.exports.getAPI(1);
    return api.state === "initialized" ? api : undefined;
  } catch {
    // getAPI throws when the extension is disabled or the version is gone.
    return undefined;
  }
}

/**
 * Where to look for the git repository of the project at `projectDir`, or
 * undefined to read no git metadata.
 *
 * When VS Code's git extension has a repository open for the project, that
 * repository and the extension's git executable are used: the extension
 * decides, for example, whether a repository in a folder above the
 * workspace counts (`git.openRepositoryInParentFolders`). Otherwise git
 * looks no further up than the workspace folder holding the project, unless
 * `git.openRepositoryInParentFolders` is `always`. A project outside every
 * workspace folder gets no git metadata.
 */
export function gitSearchForProject(projectDir: string): GitSearch | undefined {
  const projectUri = Uri.file(projectDir);
  const api = gitExtensionApi();
  const repository = api?.getRepository(projectUri);
  if (api && repository) {
    return { gitPath: api.git.path, searchRoot: repository.rootUri.fsPath };
  }

  const folder = workspace.getWorkspaceFolder(projectUri);
  if (!folder) {
    return undefined;
  }
  const parentFoldersAllowed =
    workspace
      .getConfiguration("git")
      .get<string>("openRepositoryInParentFolders") === "always";
  return {
    gitPath: api?.git.path ?? configuredGitPath(),
    searchRoot: parentFoldersAllowed ? undefined : folder.uri.fsPath,
  };
}
