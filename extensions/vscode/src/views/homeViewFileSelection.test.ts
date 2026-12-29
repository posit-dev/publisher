// Copyright (C) 2026 by Posit Software, PBC.

// Deploying from an open file: finding the deployments whose configuration
// deploys that file, including configurations in a parent folder.

import * as path from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { URI } from "vscode-uri";

const { root } = vi.hoisted(() => ({
  root: process.platform === "win32" ? "c:\\my work" : "/my work",
}));

// Minimal vscode surface needed to import homeView.ts and its graph.
vi.mock("vscode", async () => {
  const { URI } = await import("vscode-uri");
  const nodePath = await import("path");
  const folder = { uri: URI.file(root), name: "my work", index: 0 };
  return {
    Disposable: class {
      dispose() {}
    },
    ThemeIcon: class {
      constructor(public id: string) {}
    },
    Uri: URI,
    EventEmitter: class {
      event = vi.fn();
      fire = vi.fn();
      dispose = vi.fn();
    },
    commands: { executeCommand: vi.fn(), registerCommand: vi.fn() },
    env: { appName: "VSCode" },
    window: {
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      createOutputChannel: vi.fn(() => ({
        appendLine: vi.fn(),
        show: vi.fn(),
      })),
      withProgress: (_options: unknown, task: () => unknown) => task(),
    },
    workspace: {
      workspaceFolders: [folder],
      getWorkspaceFolder: (uri: URI) =>
        nodePath.relative(folder.uri.fsPath, uri.fsPath).startsWith("..")
          ? undefined
          : folder,
      asRelativePath: (uri: URI) =>
        nodePath
          .relative(folder.uri.fsPath, uri.fsPath)
          .split(nodePath.sep)
          .join("/"),
      getConfiguration: vi.fn(() => ({ get: vi.fn() })),
    },
    QuickPickItemKind: { Separator: -1 },
    ProgressLocation: { Notification: 15 },
    l10n: { t: (s: string) => s },
    ThemeColor: class {
      constructor(public id: string) {}
    },
    MarkdownString: class {
      constructor(public value?: string) {}
    },
    RelativePattern: class {
      constructor(
        public base: unknown,
        public pattern: string,
      ) {}
    },
  };
});

// Avoid running extension.ts activation side effects on import.
vi.mock("src/extension", () => ({
  extensionSettings: { verifyCertificates: () => true },
  setSelectionHasCredentialMatch: vi.fn(),
  setSelectionIsPreContentRecord: vi.fn(),
  SelectionCredentialMatch: { Yes: "yes", No: "no" },
  SelectionIsPreContentRecord: { Yes: "yes", No: "no" },
}));

vi.mock("src/utils/webviewConduit", () => ({
  WebviewConduit: class {
    sendMsg = vi.fn();
    init = vi.fn();
    onMsg = vi.fn();
  },
}));

// The files on disk, by project directory.
vi.mock("src/toml", async (importOriginal) => ({
  ...(await importOriginal<typeof import("src/toml")>()),
  loadAllConfigurations: vi.fn(),
  loadAllDeployments: vi.fn(),
}));

import { Configuration, ContentType } from "src/api/types/configurations";
import { PreContentRecord } from "src/api/types/contentRecords";
import { loadAllConfigurations, loadAllDeployments } from "src/toml";
import {
  configurationFactory,
  credentialFactory,
  preContentRecordFactory,
} from "src/test/unit-test-utils/factories";
import { HomeViewProvider } from "./homeView";

let configs: Configuration[];
let records: PreContentRecord[];

// Like the real loaders, accept either path separator on Windows.
const sameDir = (a: string, b: string) =>
  path.normalize(a) === path.normalize(b);

function addDeployment(
  projectDir: string,
  configurationName: string,
  entrypoint: string,
  deploymentName = `${configurationName}-deployment`,
) {
  const config = configurationFactory.build({ projectDir, configurationName });
  config.configuration.type = ContentType.PYTHON_FASTAPI;
  config.configuration.entrypoint = entrypoint;
  configs.push(config);
  return addRecord(projectDir, configurationName, deploymentName);
}

function addRecord(
  projectDir: string,
  configurationName: string,
  deploymentName: string,
) {
  const record = preContentRecordFactory.build({
    projectDir,
    configurationName,
    deploymentName,
    deploymentPath: path.join(root, projectDir, `${deploymentName}.toml`),
  });
  records.push(record);
  return record;
}

// Build a HomeViewProvider without running the constructor, with the
// collaborators that prompt or refresh stubbed out.
function makeProvider(selected?: PreContentRecord) {
  const provider: HomeViewProvider = Object.create(HomeViewProvider.prototype);
  const showNewDeploymentMultiStep = vi.fn();
  const showDeploymentQuickPick = vi.fn();
  const propagateDeploymentSelection = vi.fn();
  Object.assign(provider, {
    initComplete: Promise.resolve(),
    refreshAll: vi.fn(),
    showNewDeploymentMultiStep,
    showDeploymentQuickPick,
    propagateDeploymentSelection,
    state: {
      findCredentialForContentRecord: () =>
        credentialFactory.build({ name: "prod" }),
      getSelectedContentRecord: () => Promise.resolve(selected),
    },
  });
  return {
    showNewDeploymentMultiStep,
    showDeploymentQuickPick,
    propagateDeploymentSelection,
    deployFile: (...parts: string[]) =>
      provider.handleFileInitiatedDeploymentSelection(
        URI.file(path.join(root, ...parts)),
      ),
  };
}

describe("HomeViewProvider.handleFileInitiatedDeploymentSelection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configs = [];
    records = [];
    vi.mocked(loadAllConfigurations).mockImplementation((dir) =>
      Promise.resolve(configs.filter((c) => sameDir(c.projectDir, dir))),
    );
    vi.mocked(loadAllDeployments).mockImplementation((dir) =>
      Promise.resolve(records.filter((r) => sameDir(r.projectDir, dir))),
    );
  });

  test.each([
    ["the file's own folder", "repo/pkg", "server.py"],
    ["a parent folder", "repo", "pkg.server:api"],
    ["the workspace root", ".", "repo/pkg/server.py"],
  ])("selects a deployment in %s", async (_where, projectDir, entrypoint) => {
    const record = addDeployment(projectDir, "config", entrypoint);
    const provider = makeProvider();

    const target = await provider.deployFile("repo", "pkg", "server.py");

    expect(provider.propagateDeploymentSelection).toHaveBeenCalledWith({
      deploymentPath: record.deploymentPath,
      deploymentName: record.deploymentName,
      projectDir,
    });
    expect(target).toEqual({
      deploymentPath: record.deploymentPath,
      deploymentName: record.deploymentName,
      projectDir,
      configurationName: "config",
      credentialName: "prod",
    });
    expect(provider.showNewDeploymentMultiStep).not.toHaveBeenCalled();
  });

  test("creates a deployment when a parent's configuration deploys another file", async () => {
    addDeployment("repo", "config", "server.py");
    const provider = makeProvider();

    await provider.deployFile("repo", "pkg", "server.py");

    expect(provider.showNewDeploymentMultiStep).toHaveBeenCalledWith(
      expect.anything(),
      "repo/pkg",
      "server.py",
      undefined,
    );
    expect(provider.propagateDeploymentSelection).not.toHaveBeenCalled();
  });

  test("keeps apart configurations of the same name in different folders", async () => {
    const wanted = addDeployment("repo", "config", "pkg.server:api", "wanted");
    // Same configuration name, but it deploys a different file.
    addDeployment("repo/pkg", "config", "other.py", "other");
    const provider = makeProvider();

    const target = await provider.deployFile("repo", "pkg", "server.py");

    expect(target?.deploymentName).toBe(wanted.deploymentName);
    expect(provider.showDeploymentQuickPick).not.toHaveBeenCalled();
  });

  test("asks when deployments in several folders deploy the file", async () => {
    const own = addDeployment("repo/pkg", "own", "server.py");
    const parent = addDeployment("repo", "parent", "pkg.server:api");
    const provider = makeProvider();

    await provider.deployFile("repo", "pkg", "server.py");

    expect(provider.showDeploymentQuickPick).toHaveBeenCalledOnce();
    expect(
      provider.showDeploymentQuickPick.mock.calls[0]?.[0].map(
        (r: PreContentRecord) => r.deploymentName,
      ),
    ).toEqual([own.deploymentName, parent.deploymentName]);
  });

  test("keeps the selected deployment when it is one of several matches", async () => {
    addDeployment("repo/pkg", "own", "server.py");
    const selected = addDeployment("repo", "parent", "pkg.server:api");
    const provider = makeProvider(selected);

    const target = await provider.deployFile("repo", "pkg", "server.py");

    expect(target?.deploymentName).toBe(selected.deploymentName);
    expect(provider.showDeploymentQuickPick).not.toHaveBeenCalled();
  });

  test("a configuration file matches only deployments in its own folder", async () => {
    const own = addDeployment("repo/pkg", "config", "server.py", "own");
    addDeployment("repo", "config", "pkg.server:api", "parent");
    const provider = makeProvider();

    const target = await provider.deployFile(
      "repo",
      "pkg",
      ".posit",
      "publish",
      "config.toml",
    );

    expect(target?.deploymentName).toBe(own.deploymentName);
  });

  test("ignores a file outside the workspace", async () => {
    const provider = makeProvider();
    expect(await provider.deployFile("..", "app.py")).toBeUndefined();
    expect(loadAllConfigurations).not.toHaveBeenCalled();
  });
});
