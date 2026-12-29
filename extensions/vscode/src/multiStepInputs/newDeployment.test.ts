// Copyright (C) 2026 by Posit Software, PBC.

// The project root and app object steps of the new deployment wizard. The
// real MultiStepInput runs against a fake VSCode input UI, so Back works as
// it does for a user.

import { beforeEach, describe, expect, test, vi } from "vitest";

const BACK = { back: true };
const DISMISS = { dismiss: true };
type Answer = string | typeof BACK | typeof DISMISS;

type Shown = {
  kind: "pick" | "input";
  prompt: string;
  items: { label: string; description?: string }[];
  active?: string;
  rejected: string[];
};

const ui = vi.hoisted(() => {
  const answers: unknown[] = [];
  const shown: unknown[] = [];
  return { answers, shown, root: "" };
});

vi.mock("vscode", async () => {
  const { URI } = await import("vscode-uri");
  const nodePath = await import("path");
  const os = await import("os");
  ui.root = nodePath.join(os.tmpdir(), "my work");
  const backButton = { iconPath: "back" };
  type Handler = (value?: unknown) => unknown;

  // An input whose show() replays the next scripted answers.
  const createInput = (kind: "pick" | "input") => {
    const handlers: Record<string, Handler> = {};
    const on = (event: string) => (handler: Handler) => {
      handlers[event] = handler;
      return { dispose: () => delete handlers[event] };
    };
    const input = {
      items: [] as { label: string }[],
      activeItems: [] as { label: string }[],
      placeholder: "",
      prompt: "",
      value: "",
      validationMessage: undefined as unknown,
      onDidTriggerButton: on("button"),
      onDidChangeActive: on("active"),
      onDidChangeSelection: on("selection"),
      onDidChangeValue: on("value"),
      onDidAccept: on("accept"),
      onDidHide: on("hide"),
      dispose: () => {},
      show: () => {
        void replay();
      },
    };
    const replay = async () => {
      const entry = {
        kind,
        prompt: input.placeholder || input.prompt,
        items: input.items,
        active: input.activeItems[0]?.label,
        rejected: [] as string[],
      };
      ui.shown.push(entry);
      // Let the caller finish setting up before answering.
      await Promise.resolve();
      for (;;) {
        const answer = ui.answers.shift();
        if (typeof answer === "object" && answer && "back" in answer) {
          handlers.button?.(backButton);
          return;
        }
        // Dismiss when told to, or when the script has run out.
        if (typeof answer !== "string") {
          handlers.hide?.();
          return;
        }
        if (kind === "pick") {
          const item = input.items.find((i) => i.label === answer);
          if (!item) {
            // Fail the test through its assertions on what was shown.
            entry.rejected.push(answer);
            handlers.hide?.();
            return;
          }
          handlers.selection?.([item]);
          return;
        }
        // "" accepts the value the input box starts with.
        if (answer) {
          input.value = answer;
        }
        await handlers.value?.(input.value);
        await handlers.accept?.();
        if (!input.validationMessage) {
          return;
        }
        entry.rejected.push(answer);
      }
    };
    return input;
  };

  return {
    ThemeIcon: class {
      constructor(public id: string) {}
    },
    Uri: URI,
    QuickInputButtons: { Back: backButton },
    QuickPickItemKind: { Separator: -1 },
    InputBoxValidationSeverity: { Error: 3 },
    ProgressLocation: { Window: 10 },
    commands: { executeCommand: vi.fn() },
    env: {},
    window: {
      createQuickPick: () => createInput("pick"),
      createInputBox: () => createInput("input"),
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showWarningMessage: vi.fn(),
      withProgress: (_options: unknown, task: () => unknown) => task(),
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: ui.root } }],
      getWorkspaceFolder: () => undefined,
    },
  };
});

vi.mock("src/extension", () => ({
  extensionSettings: { enableConnectCloud: () => true },
}));
vi.mock("src/logging");
vi.mock("src/configFiles", () => ({ updateFileList: vi.fn() }));
vi.mock("src/utils/userAgent", () => ({ getExtensionVersion: () => "1.0.0" }));
vi.mock("src/utils/vscode", () => ({
  getPythonInterpreterPath: () => Promise.resolve({ pythonPath: "python3" }),
  getRInterpreterPath: () => Promise.resolve(undefined),
}));
vi.mock("./newCredential", () => ({ newCredential: vi.fn() }));
vi.mock("src/toml", () => ({
  createDeploymentRecord: vi.fn(),
  loadAllConfigurations: vi.fn(() => Promise.resolve([])),
  loadAllDeployments: vi.fn(() => Promise.resolve([])),
  loadAllDeploymentsRecursive: vi.fn(() => Promise.resolve([])),
  writeConfigToFile: vi.fn(),
}));
vi.mock("src/inspect", () => ({
  inspectManualContentType: vi.fn(),
  inspectManualScript: vi.fn(),
  inspectProject: vi.fn(),
  rebaseInspectionResult: vi.fn(),
}));
vi.mock("src/inspect/projectRoot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("src/inspect/projectRoot")>()),
  listProjectRootCandidates: vi.fn(),
}));
vi.mock("src/inspect/pythonAppObject", async (importOriginal) => ({
  ...(await importOriginal<typeof import("src/inspect/pythonAppObject")>()),
  appObjectChoiceFor: vi.fn(),
}));

import * as path from "path";
import { window } from "vscode";
import {
  ConfigurationInspectionResult,
  ContentType,
} from "src/api/types/configurations";
import { ProductType, ServerType } from "src/api/types/contentRecords";
import { CredentialsService } from "src/credentials/service";
import { inspectProject, rebaseInspectionResult } from "src/inspect";
import {
  listProjectRootCandidates,
  ProjectRootCandidate,
} from "src/inspect/projectRoot";
import {
  AppObjectChoice,
  appObjectChoiceFor,
} from "src/inspect/pythonAppObject";
import {
  createDeploymentRecord,
  loadAllDeployments,
  writeConfigToFile,
} from "src/toml";
import {
  credentialFactory,
  preContentRecordFactory,
} from "src/test/unit-test-utils/factories";
import { newDeployment } from "./newDeployment";

function inspection(
  projectDir: string,
  entrypoint: string,
  type = ContentType.PYTHON_FASTAPI,
): ConfigurationInspectionResult {
  return {
    projectDir,
    configuration: {
      $schema: "",
      productType: ProductType.CONNECT,
      type,
      entrypoint,
      title: "my title",
      validate: true,
    },
  };
}

function rootCandidate(
  relDir: string,
  dependencyFiles: string[] = [],
): ProjectRootCandidate {
  return {
    relDir,
    entrypointPath: path.posix.relative(relDir, "repo/pkg/server.py"),
    dependencyFiles,
    brokenImports: [],
  };
}

function rootsAre(preselected: string, options: ProjectRootCandidate[]) {
  vi.mocked(listProjectRootCandidates).mockResolvedValue({
    candidates: ["repo/pkg", "repo", "."].map((d) => rootCandidate(d)),
    preselected,
    options,
    confirmMove: options[0]?.relDir !== preselected,
  });
}

const appIsDefault: AppObjectChoice = {
  kind: "chosen",
  chosen: { object: "app", isDefault: true, moduleOnly: false },
};
const pickObject: AppObjectChoice = {
  kind: "pick",
  candidates: [
    { name: "public", call: "FastAPI", strong: true },
    { name: "admin", call: "FastAPI", strong: true },
  ],
};

async function runWizard(
  answers: Answer[],
  dir = path.join("repo", "pkg"),
  file = "server.py",
  serverType = ServerType.CONNECT,
) {
  ui.answers.push(...answers);
  const credentialsService: Pick<CredentialsService, "list"> = {
    list: () =>
      Promise.resolve([credentialFactory.build({ name: "prod", serverType })]),
  };
  const result = await newDeployment(
    "view",
    // The wizard only lists credentials here; the class has private members,
    // so a partial mock can't satisfy its type.
    credentialsService as CredentialsService,
    dir,
    file,
  );
  return result;
}

const shown = () => ui.shown as Shown[];
const written = () => {
  const call = vi.mocked(writeConfigToFile).mock.calls[0];
  return call && { projectDir: call[1], config: call[3] };
};

describe("newDeployment project root and app object steps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ui.answers.length = 0;
    ui.shown.length = 0;
    vi.mocked(inspectProject).mockImplementation(() =>
      Promise.resolve([inspection(path.join("repo", "pkg"), "server.py")]),
    );
    vi.mocked(rebaseInspectionResult).mockImplementation(
      (_result, _root, relDir) =>
        Promise.resolve(
          inspection(relDir, path.posix.relative(relDir, "repo/pkg/server.py")),
        ),
    );
    vi.mocked(appObjectChoiceFor).mockResolvedValue(appIsDefault);
    rootsAre("repo/pkg", [rootCandidate("repo/pkg", ["requirements.txt"])]);
    vi.mocked(writeConfigToFile).mockImplementation(
      (configurationName, projectDir, root, configuration) =>
        Promise.resolve({
          configurationName,
          projectDir,
          configurationPath: path.join(root, projectDir, "config.toml"),
          configuration,
        }),
    );
    vi.mocked(createDeploymentRecord).mockImplementation((options) =>
      Promise.resolve(
        preContentRecordFactory.build({
          deploymentName: options.saveName,
          projectDir: options.projectDir,
        }),
      ),
    );
  });

  test("asks nothing extra when there is one root and a default app", async () => {
    const result = await runWizard(["", "prod"]);

    expect(shown().map((s) => s.kind)).toEqual(["input", "pick"]);
    expect(written()?.projectDir).toBe(path.join("repo", "pkg"));
    expect(written()?.config.entrypoint).toBe("server.py");
    expect(written()?.config.entrypointObjectRef).toBeUndefined();
    expect(result.contentRecord).toBeDefined();
  });

  test("uses a preselected parent without asking", async () => {
    rootsAre("repo", [rootCandidate("repo", ["requirements.txt"])]);

    await runWizard(["", "prod"]);

    expect(shown().map((s) => s.kind)).toEqual(["input", "pick"]);
    expect(written()).toMatchObject({
      projectDir: "repo",
      config: {
        entrypoint: "pkg/server.py",
        entrypointObjectRef: "pkg.server:app",
      },
    });
  });

  test("asks for the root, suggesting the nearest with a dependency file", async () => {
    rootsAre("repo/pkg", [
      rootCandidate("repo/pkg"),
      rootCandidate("repo", ["requirements.txt"]),
      rootCandidate(".", ["pyproject.toml"]),
    ]);

    await runWizard(["repo", "", "prod"]);

    const rootStep = shown()[0];
    expect(rootStep?.prompt).toBe("Deploy server.py from which folder?");
    expect(rootStep?.active).toBe("repo");
    expect(rootStep?.items).toMatchObject([
      {
        label: "repo/pkg",
        description: "just this folder · no dependency file",
      },
      {
        label: "repo",
        description: "everything in this folder · uses requirements.txt",
      },
      {
        label: "my work",
        description: "everything in this folder · uses pyproject.toml",
      },
    ]);
    expect(written()?.projectDir).toBe("repo");
  });

  test("names the new record around those already in the chosen root", async () => {
    rootsAre("repo", [rootCandidate("repo", ["requirements.txt"])]);

    await runWizard(["", "prod"]);

    expect(loadAllDeployments).toHaveBeenCalledWith("repo", ui.root);
  });

  test("does not look for other roots for an entrypoint at the top", async () => {
    vi.mocked(inspectProject).mockResolvedValue([inspection(".", "server.py")]);

    await runWizard(["", "prod"], ".");

    expect(listProjectRootCandidates).not.toHaveBeenCalled();
    expect(written()?.projectDir).toBe(".");
  });

  test("stops with an error when the root can't be used", async () => {
    rootsAre("repo", [rootCandidate("repo", ["requirements.txt"])]);
    vi.mocked(rebaseInspectionResult).mockRejectedValue(new Error("boom"));

    const result = await runWizard(["", "prod"]);

    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("Unable to deploy from repo."),
    );
    expect(shown()).toEqual([]);
    expect(writeConfigToFile).not.toHaveBeenCalled();
    expect(result.contentRecord).toBeUndefined();
  });

  test("asks for the app object and writes the one picked", async () => {
    vi.mocked(appObjectChoiceFor).mockResolvedValue({
      ...pickObject,
      factoryProblem: "create_app needs arguments.",
    });

    await runWizard(["admin", "", "prod"]);

    const objectStep = shown()[0];
    expect(objectStep?.prompt).toBe(
      "Select the app object in repo/pkg/server.py for Connect to serve. create_app needs arguments.",
    );
    expect(objectStep?.items.map((i) => i.label)).toEqual([
      "public",
      "admin",
      "",
      "Enter manually…",
    ]);
    expect(written()?.config.entrypointObjectRef).toBe("server:admin");
  });

  test("validates and trims an app object typed by hand", async () => {
    vi.mocked(appObjectChoiceFor).mockResolvedValue(pickObject);

    await runWizard([
      "Enter manually…",
      "not valid",
      "make()",
      " holder.app ",
      "",
      "prod",
    ]);

    expect(shown()[1]?.rejected).toEqual(["not valid", "make()"]);
    expect(written()?.config.entrypointObjectRef).toBe("server:holder.app");
  });

  test("doesn't offer app objects in a file that can't be a module", async () => {
    vi.mocked(inspectProject).mockResolvedValue([inspection(".", "my app.py")]);
    vi.mocked(appObjectChoiceFor).mockResolvedValue(pickObject);

    await runWizard(["admin", "", "prod"], ".", "my app.py");

    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("can't import my app.py as a module"),
    );
    expect(shown()).toEqual([]);
    expect(writeConfigToFile).not.toHaveBeenCalled();
  });

  test("going back to pick another root discards the first choice", async () => {
    rootsAre("repo/pkg", [
      rootCandidate("repo/pkg", ["requirements.txt"]),
      rootCandidate("repo", ["pyproject.toml"]),
    ]);
    vi.mocked(appObjectChoiceFor).mockResolvedValue(pickObject);

    await runWizard([
      "repo",
      "public",
      BACK, // from the title to the app object
      BACK, // from the app object to the root
      "repo/pkg",
      "admin",
      "",
      "prod",
    ]);

    // The root step comes back with the earlier answer active.
    expect(shown()[4]?.prompt).toBe("Deploy server.py from which folder?");
    expect(shown()[4]?.active).toBe("repo");
    expect(written()?.projectDir).toBe(path.join("repo", "pkg"));
    expect(written()?.config).toMatchObject({
      entrypoint: "server.py",
      entrypointObjectRef: "server:admin",
    });
  });

  test("dismissing the app object step writes nothing", async () => {
    vi.mocked(appObjectChoiceFor).mockResolvedValue(pickObject);

    const result = await runWizard([DISMISS]);

    expect(writeConfigToFile).not.toHaveBeenCalled();
    expect(createDeploymentRecord).not.toHaveBeenCalled();
    expect(result.configuration).toBeUndefined();
  });

  test("asks before leaving a folder with its own dependency file", async () => {
    rootsAre("repo", [
      {
        ...rootCandidate("repo/pkg", ["requirements.txt"]),
        brokenImports: ["shared"],
      },
      rootCandidate("repo"),
    ]);

    await runWizard(["repo/pkg", "", "prod"]);

    const rootStep = shown()[0];
    // The parent has no dependency file, so the smaller folder is suggested.
    expect(rootStep?.active).toBe("repo/pkg");
    expect(rootStep?.items).toMatchObject([
      {
        label: "repo/pkg",
        description:
          "just this folder · uses requirements.txt · can't import shared",
      },
      {
        label: "repo",
        description: "everything in this folder · no dependency file",
      },
    ]);
    expect(written()?.projectDir).toBe(path.join("repo", "pkg"));
  });

  test.each([
    [ServerType.CONNECT_CLOUD, 1],
    [ServerType.CONNECT, 0],
  ])("warns about a named app object on %s: %i", async (serverType, times) => {
    vi.mocked(appObjectChoiceFor).mockResolvedValue(pickObject);

    await runWizard(["admin", "", "prod"], undefined, undefined, serverType);

    expect(writeConfigToFile).toHaveBeenCalled();
    expect(window.showWarningMessage).toHaveBeenCalledTimes(times);
  });
});
