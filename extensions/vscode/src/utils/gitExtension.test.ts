// Copyright (C) 2026 by Posit Software, PBC.

import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const parentFoldersSetting = vi.hoisted(() => {
  const setting: { value: string | undefined } = { value: undefined };
  return setting;
});

vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  extensions: { getExtension: vi.fn() },
  workspace: {
    getWorkspaceFolder: vi.fn(),
    getConfiguration: (section: string) => ({
      get: (key: string) =>
        section === "git" && key === "openRepositoryInParentFolders"
          ? parentFoldersSetting.value
          : undefined,
    }),
  },
}));

vi.mock("../settings", () => ({
  configuredGitPath: vi.fn(() => "/settings/git"),
}));

import { extensions, workspace } from "vscode";
import { gitSearchForProject } from "./gitExtension";

type Ext = ReturnType<typeof extensions.getExtension>;
type Folder = ReturnType<typeof workspace.getWorkspaceFolder>;

const root = path.resolve("/");
const workspaceDir = path.join(root, "work", "my workspace");
const projectDir = path.join(workspaceDir, "my app");
const monorepo = path.join(root, "work");

function gitExtension(
  repositoryRoot: string | undefined,
  overrides: { isActive?: boolean; enabled?: boolean; state?: string } = {},
): Ext {
  const api = {
    state: overrides.state ?? "initialized",
    git: { path: "/extension/git" },
    getRepository: vi.fn(() =>
      repositoryRoot ? { rootUri: { fsPath: repositoryRoot } } : null,
    ),
  };
  return {
    isActive: overrides.isActive ?? true,
    exports: { enabled: overrides.enabled ?? true, getAPI: () => api },
  } as unknown as Ext;
}

beforeEach(() => {
  vi.mocked(workspace.getWorkspaceFolder).mockReturnValue({
    uri: { fsPath: workspaceDir },
  } as unknown as Folder);
});

afterEach(() => {
  vi.clearAllMocks();
  parentFoldersSetting.value = undefined;
});

describe("gitSearchForProject", () => {
  test("uses the repository and git the git extension has open", () => {
    vi.mocked(extensions.getExtension).mockReturnValue(gitExtension(monorepo));
    expect(gitSearchForProject(projectDir)).toEqual({
      gitPath: "/extension/git",
      searchRoot: monorepo,
    });
    expect(extensions.getExtension).toHaveBeenCalledWith("vscode.git");
  });

  test("stops at the workspace folder when the git extension has no repository", () => {
    vi.mocked(extensions.getExtension).mockReturnValue(gitExtension(undefined));
    expect(gitSearchForProject(projectDir)).toEqual({
      gitPath: "/extension/git",
      searchRoot: workspaceDir,
    });
  });

  test.each([
    ["isn't installed", undefined],
    ["isn't active", gitExtension(monorepo, { isActive: false })],
    ["is disabled", gitExtension(monorepo, { enabled: false })],
    ["is still starting", gitExtension(monorepo, { state: "uninitialized" })],
  ])(
    "stops at the workspace folder when the git extension %s",
    (_, extension) => {
      vi.mocked(extensions.getExtension).mockReturnValue(extension);
      expect(gitSearchForProject(projectDir)).toEqual({
        gitPath: "/settings/git",
        searchRoot: workspaceDir,
      });
    },
  );

  test("looks above the workspace folder when parent folders are always opened", () => {
    vi.mocked(extensions.getExtension).mockReturnValue(undefined);
    parentFoldersSetting.value = "always";
    expect(gitSearchForProject(projectDir)).toEqual({
      gitPath: "/settings/git",
      searchRoot: undefined,
    });
  });

  test("reads no git metadata for a project outside the workspace", () => {
    vi.mocked(extensions.getExtension).mockReturnValue(gitExtension(undefined));
    vi.mocked(workspace.getWorkspaceFolder).mockReturnValue(undefined);
    expect(gitSearchForProject(projectDir)).toBeUndefined();
  });
});
