// Copyright (C) 2026 by Posit Software, PBC.

import { describe, expect, test, vi, beforeEach } from "vitest";
import { CancellationToken, LanguageModelToolInvocationOptions } from "vscode";

// Minimal vscode result classes so the tool can construct its return value.
vi.mock("vscode", () => ({
  LanguageModelToolResult: class {
    constructor(public content: Array<{ value: string }>) {}
  },
  LanguageModelTextPart: class {
    constructor(public value: string) {}
  },
}));
// Stub every heavy module the tool imports so the real (ajv-importing) graph
// never loads during the unit test.
vi.mock("src/workspaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("src/workspaces")>();
  return { ...actual, path: () => "/root" };
});
vi.mock("src/logging");
vi.mock("src/state", () => ({ PublisherState: class {} }));
vi.mock("src/inspect", () => ({
  inspectProject: vi.fn(() => [
    {
      projectDir: ".",
      configuration: {
        type: "python-shiny",
        entrypoint: "app.py",
        title: "app",
      },
    },
  ]),
}));
vi.mock("src/inspect/deployTarget", () => ({
  resolveDeployTarget: vi.fn(() => ({
    status: "ok",
    result: {
      projectDir: "repo",
      configuration: {
        type: "python-shiny",
        entrypoint: "pkg/app.py",
        entrypointObjectRef: "pkg.app:app",
      },
    },
    projectDirCandidates: ["repo/pkg", "repo", "."],
  })),
}));
vi.mock("src/interpreters", () => ({
  getInterpreterDefaults: vi.fn(() => ({
    python: {
      version: "3.11",
      packageFile: "requirements.txt",
      packageManager: "pip",
    },
    preferredPythonPath: "/usr/bin/python3",
    r: { version: "", packageFile: "", packageManager: "" },
    preferredRPath: "",
  })),
}));
vi.mock("./interpreterPaths", () => ({
  selectedInterpreterPaths: vi.fn(() => ({ pythonPath: "/usr/bin/python3" })),
}));
vi.mock("src/toml", () => ({
  loadAllConfigurations: vi.fn(() => []),
  loadAllDeployments: vi.fn(() => []),
}));
vi.mock("src/api", () => ({
  entrypointFile: (c: { entrypoint?: string }) => c.entrypoint,
  isConfigurationError: () => false,
  isContentRecordError: () => false,
}));
const { enableConnectCloud } = vi.hoisted(() => ({
  enableConnectCloud: vi.fn(() => true),
}));
vi.mock("src/extension", () => ({
  extensionSettings: { enableConnectCloud },
}));

import { GUID } from "@posit-dev/connect-api";
import { PlanDeploymentTool } from "./planDeploymentTool";
import { redactCredential } from "./redactCredential";
import { Credential } from "src/api/types/credentials";
import { ServerType } from "src/api/types/contentRecords";
import { ContentType } from "src/api/types/configurations";
import {
  configurationFactory,
  preContentRecordFactory,
} from "src/test/unit-test-utils/factories";

function parse(res: unknown) {
  const r = res as { content: Array<{ value: string }> };
  return JSON.parse(r.content[0]?.value ?? "{}");
}

// Full Credential fixture with all secret fields set to "SECRET" so tests can
// assert redaction actually strips them. Override fields (e.g. name/url) as
// needed per test.
function makeCredential(overrides: Partial<Credential> = {}): Credential {
  return {
    guid: GUID("g"),
    name: "prod",
    url: "https://connect.example.com",
    apiKey: "SECRET",
    token: "SECRET",
    privateKey: "SECRET",
    refreshToken: "SECRET",
    accessToken: "SECRET",
    snowflakeConnection: "",
    accountId: "",
    accountName: "",
    cloudEnvironment: "",
    oauthClientId: "",
    tokenExpiresAt: "",
    serverType: ServerType.CONNECT,
    ...overrides,
  };
}

describe("redactCredential", () => {
  test("keeps only name, url, serverType", () => {
    const out = redactCredential(makeCredential());
    expect(out).toEqual({
      name: "prod",
      url: "https://connect.example.com",
      serverType: ServerType.CONNECT,
    });
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });
});

describe("PlanDeploymentTool", () => {
  const state = {
    credentialsService: {
      list: vi.fn(() => [makeCredential({ url: "https://c" })]),
    },
  };

  beforeEach(() => vi.clearAllMocks());

  test("returns candidates and redacted credentials", async () => {
    // @ts-expect-error minimal PublisherState mock for the unit test
    const tool = new PlanDeploymentTool(state);
    const res = await tool.invoke(
      { input: { directory: "." } } as LanguageModelToolInvocationOptions<{
        directory?: string;
      }>,
      {} as CancellationToken,
    );
    const data = parse(res);
    expect(data.candidates[0].contentType).toBe("python-shiny");
    expect(data.candidates[0].projectDir).toBe("repo");
    expect(data.candidates[0].configuredEntrypoint).toBe("pkg.app:app");
    expect(data.candidates[0].projectDirOptions).toEqual([
      "repo/pkg",
      "repo",
      ".",
    ]);
    expect(data.credentials).toEqual([
      { name: "prod", url: "https://c", serverType: ServerType.CONNECT },
    ]);
    expect(JSON.stringify(data)).not.toContain("SECRET");
  });

  test("lists the app object names to choose from when it can't tell", async () => {
    const { resolveDeployTarget } = await import("src/inspect/deployTarget");
    vi.mocked(resolveDeployTarget).mockResolvedValueOnce({
      status: "needs-entrypoint-object",
      message: "Could not tell which object is the app.",
      candidates: ["public", "admin"],
    });
    // @ts-expect-error minimal PublisherState mock for the unit test
    const tool = new PlanDeploymentTool(state);
    const res = await tool.invoke(
      { input: { directory: "." } } as LanguageModelToolInvocationOptions<{
        directory?: string;
      }>,
      {} as CancellationToken,
    );
    expect(parse(res).candidates).toEqual([
      {
        entrypoint: "app.py",
        contentType: "python-shiny",
        title: "app",
        entrypointObjectCandidates: ["public", "admin"],
        note: "Could not tell which object is the app.",
      },
    ]);
  });

  test("still lists a candidate as detected when resolving it fails", async () => {
    const { resolveDeployTarget } = await import("src/inspect/deployTarget");
    vi.mocked(resolveDeployTarget).mockRejectedValueOnce(new Error("boom"));
    // @ts-expect-error minimal PublisherState mock for the unit test
    const tool = new PlanDeploymentTool(state);
    const res = await tool.invoke(
      { input: { directory: "." } } as LanguageModelToolInvocationOptions<{
        directory?: string;
      }>,
      {} as CancellationToken,
    );
    expect(parse(res).candidates).toEqual([
      {
        entrypoint: "app.py",
        contentType: "python-shiny",
        title: "app",
        note: expect.stringContaining("boom"),
      },
    ]);
  });

  test("says why a candidate can't be deployed", async () => {
    const { resolveDeployTarget } = await import("src/inspect/deployTarget");
    vi.mocked(resolveDeployTarget).mockResolvedValueOnce({
      status: "invalid",
      error: "can't be a module",
    });
    // @ts-expect-error minimal PublisherState mock for the unit test
    const data = await new PlanDeploymentTool(state).run({ directory: "." });
    expect(data).toMatchObject({ candidates: [{ note: "can't be a module" }] });
  });

  test("lists deployments of the entrypoint from a parent folder", async () => {
    const { loadAllConfigurations, loadAllDeployments } =
      await import("src/toml");
    const config = (configurationName: string, entrypoint: string) =>
      configurationFactory.build({
        configurationName,
        projectDir: "repo",
        configuration: { type: ContentType.PYTHON_SHINY, entrypoint },
      });
    vi.mocked(loadAllConfigurations).mockImplementation((dir) =>
      Promise.resolve(
        dir === "repo"
          ? [config("mine", "pkg.app:app"), config("other", "other.py")]
          : [],
      ),
    );
    vi.mocked(loadAllDeployments).mockImplementation((dir) =>
      Promise.resolve(
        dir === "repo"
          ? ["mine", "other"].map((configurationName) =>
              preContentRecordFactory.build({
                deploymentName: `deploy-${configurationName}`,
                configurationName,
              }),
            )
          : [],
      ),
    );
    // @ts-expect-error minimal PublisherState mock for the unit test
    const data = await new PlanDeploymentTool(state).run({
      directory: "repo/pkg/",
    });
    expect(data).toMatchObject({
      existingConfigurations: [{ name: "mine", projectDir: "repo" }],
      existingDeployments: [
        {
          name: "deploy-mine",
          projectDir: "repo",
          configurationName: "mine",
        },
      ],
    });
  });

  test("excludes Connect Cloud credentials while the setting is disabled", async () => {
    enableConnectCloud.mockReturnValueOnce(false);
    const cloudState = {
      credentialsService: {
        list: vi.fn(() => [
          makeCredential({ name: "prod", url: "https://c" }),
          makeCredential({
            name: "cloud",
            url: "",
            serverType: ServerType.CONNECT_CLOUD,
          }),
        ]),
      },
    };
    // @ts-expect-error minimal PublisherState mock for the unit test
    const tool = new PlanDeploymentTool(cloudState);
    const res = await tool.invoke(
      { input: { directory: "." } } as LanguageModelToolInvocationOptions<{
        directory?: string;
      }>,
      {} as CancellationToken,
    );
    const data = parse(res);
    expect(data.credentials).toEqual([
      { name: "prod", url: "https://c", serverType: ServerType.CONNECT },
    ]);
  });

  test("rejects a directory that escapes the workspace before touching disk", async () => {
    const { inspectProject } = await import("src/inspect");
    // @ts-expect-error minimal PublisherState mock for the unit test
    const tool = new PlanDeploymentTool(state);
    const res = await tool.invoke(
      {
        input: { directory: "../../etc" },
      } as LanguageModelToolInvocationOptions<{
        directory?: string;
      }>,
      {} as CancellationToken,
    );
    expect(parse(res)).toEqual({
      error: "Project directory is outside the workspace.",
    });
    expect(inspectProject).not.toHaveBeenCalled();
  });
});
