// Copyright (C) 2026 by Posit Software, PBC.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeFile, mkdir, copyFile, unlink, rm } from "node:fs/promises";
import { readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { connectPublish, type ConnectPublishOptions } from "./connectPublish";
import {
  CanceledError,
  type PublishEvent,
  type PublishStep,
} from "./publishShared";

import { ContentType } from "../api/types/configurations";
import type { ConfigurationDetails } from "../api/types/configurations";
import { ProductType, ServerType } from "../api/types/contentRecords";

import type {
  AllSettings,
  ConnectAPI,
  ContentDetailsDTO,
  BundleDTO,
  DeployOutput,
  TaskDTO,
  User,
} from "@posit-dev/connect-api";
import { AxiosError, AxiosHeaders } from "axios";
import { SessionExpiredError } from "@posit-dev/connect-api";
import { generateRequirementsWithSource } from "../interpreters/pythonDependencySources";

// The bundler mock backs each bundle with a real temp dir. rm is mocked, so
// connectPublish never actually deletes it — the afterEach sweep below is the
// sole cleanup path. The prefix is unique to this test file so the sweep never
// deletes a dir another test file's worker is still using in parallel.
const BUNDLE_TMP_PREFIX = "publisher-bundle-test-cpub-";
afterEach(() => {
  const t = os.tmpdir();
  for (const name of readdirSync(t)) {
    if (name.startsWith(BUNDLE_TMP_PREFIX)) {
      rmSync(path.join(t, name), { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Mock fs/promises — rm is a no-op spy; cleanup assertions check the spy.
// The afterEach sweep handles actual temp-dir removal.
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn().mockResolvedValue("{}"),
  writeFile: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  copyFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  mkdtemp: vi.fn().mockResolvedValue("/tmp/publisher-renv-test"),
  rm: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn(),
}));

// Production streams the bundle via fs.createReadStream(bundlePath). In tests
// the upload API is mocked and never consumes that stream, while cleanUpBundle
// destroys the stream and removes the temp dir as soon as the upload mock
// returns. A lazily-opened read stream can therefore lose a race with that
// destruction and emit an ENOENT with no listener — an unhandled exception
// (real axios consumes the body before cleanup runs, so this is a test-only
// concern). Attach a swallowing error handler to every bundle read stream so
// that race can't surface as an unhandled error.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    default: actual,
    createReadStream: (filePath: string) => {
      const stream = actual.createReadStream(filePath);
      stream.on("error", () => {});
      return stream;
    },
  };
});

// Mock the bundler
vi.mock("../bundler/bundler", () => ({
  createBundle: vi.fn().mockImplementation(async (options) => {
    // Invoke the progress callback if provided
    if (options.onProgress) {
      options.onProgress({
        kind: "sourceDir",
        sourceDir: options.projectPath,
      });
      options.onProgress({
        kind: "file",
        path: "app.py",
        size: 100,
      });
      options.onProgress({
        kind: "summary",
        files: 1,
        totalBytes: 100,
      });
    }
    // The publish flow streams the bundle from this path and removes its temp
    // directory afterward, so back it with a real throwaway file on disk. Only
    // fs.createReadStream and node:fs/promises are mocked, so the real file is
    // written, statted, and removed. The prefix must match BUNDLE_TMP_PREFIX
    // so the per-test sweep finds any leftovers (kept in sync by hand — the
    // hoisted mock factory can't reference module-level constants).
    const os = await import("node:os");
    const realFs = await import("node:fs");
    const nodePath = await import("node:path");
    const crypto = await import("node:crypto");
    const dir = realFs.mkdtempSync(
      nodePath.join(os.tmpdir(), "publisher-bundle-test-cpub-"),
    );
    const bundlePath = nodePath.join(dir, "bundle.tar.gz");
    const contents = Buffer.from("fake-bundle");
    realFs.writeFileSync(bundlePath, contents);
    return {
      bundlePath,
      bundleSize: realFs.statSync(bundlePath).size,
      // Compute the checksum from the fake file's bytes (rather than a fixed
      // string) so the upload-argument assertions catch a regression in which
      // value gets passed as the bundle checksum.
      bundleChecksum: crypto
        .createHash("md5")
        .update(contents)
        .digest("base64"),
      manifest: {
        version: 1,
        metadata: { appmode: "python-shiny" },
        packages: {},
        files: { "app.py": { checksum: "abc123" } },
      },
      fileCount: 1,
      totalSize: 100,
      sourceFiles: ["app.py"],
    };
  }),
}));

// Mock the extension logger (depends on vscode)
vi.mock("../logging", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Mock dependencies
vi.mock("./dependencies", () => ({
  resolveRPackages: vi.fn().mockResolvedValue(undefined),
  readPythonRequirements: vi.fn().mockResolvedValue(undefined),
}));

// Mock git detection (spawns git); keep the real version check.
vi.mock("./gitMetadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gitMetadata")>()),
  detectGitMetadata: vi.fn().mockResolvedValue(undefined),
}));

// Mock R library mapper
vi.mock("./rLibraryMapper", () => ({
  libraryToManifestPackages: vi
    .fn()
    .mockResolvedValue({ ggplot2: { description: { Package: "ggplot2" } } }),
}));

// Mock extra dependencies
vi.mock("./extraDependencies", () => ({
  findExtraDependencies: vi.fn().mockResolvedValue([]),
  recordExtraDependencies: vi.fn().mockResolvedValue(null),
  cleanupExtraDependencies: vi.fn().mockResolvedValue(undefined),
}));

// Mock R scanning
vi.mock("../interpreters/rPackages", () => ({
  scanRPackages: vi.fn().mockResolvedValue(undefined),
  repoURLFromOptions: vi.fn().mockReturnValue(""),
}));

// Mock fsUtils — default to true so preflight requirements check passes.
// readFileText delegates to the mocked node:fs/promises readFile so per-test
// `vi.mocked(readFile).mockResolvedValue(...)` overrides still drive the
// shared inspect/nodejs/packageJson helpers used during createManifest.
vi.mock("../utils/fsUtils", async () => {
  const fs = await import("node:fs/promises");
  return {
    fileExistsAt: vi.fn().mockResolvedValue(true),
    readFileText: vi.fn(async (filePath: string): Promise<string | null> => {
      const result = await fs.readFile(filePath, "utf-8");
      return typeof result === "string" ? result : null;
    }),
  };
});

// Mock dependency source generation (pylock.toml / uv.lock / pyproject.toml fallback)
vi.mock("../interpreters/pythonDependencySources", () => ({
  generateRequirementsWithSource: vi.fn(() => Promise.resolve(null)),
}));

// Mock TOML stringify — pass through to allow content inspection
vi.mock("smol-toml", () => ({
  stringify: vi.fn().mockImplementation((obj: unknown) => JSON.stringify(obj)),
}));

const mockWriteFile = vi.mocked(writeFile);
const mockMkdir = vi.mocked(mkdir);
const mockCopyFile = vi.mocked(copyFile);
const mockUnlink = vi.mocked(unlink);
const mockRm = vi.mocked(rm);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(
  overrides?: Partial<ConfigurationDetails>,
): ConfigurationDetails {
  return {
    $schema:
      "https://cdn.posit.co/publisher/schemas/posit-publishing-schema-v3.json",
    productType: ProductType.CONNECT,
    type: ContentType.PYTHON_SHINY,
    entrypoint: "app.py",
    files: ["app.py", "requirements.txt"],
    validate: false,
    python: {
      version: "3.11.0",
      packageFile: "requirements.txt",
      packageManager: "pip",
    },
    ...overrides,
  };
}

const TEST_USER: User = {
  id: "user-guid",
  username: "testuser",
  first_name: "Test",
  last_name: "User",
  email: "test@example.com",
};

const TEST_CONTENT: ContentDetailsDTO = {
  guid: "content-guid-123",
  name: "my-app",
  title: "My App",
  description: "",
  access_type: "acl",
  connection_timeout: null,
  read_timeout: null,
  init_timeout: null,
  idle_timeout: null,
  max_processes: null,
  min_processes: null,
  max_conns_per_process: null,
  load_factor: null,
  created_time: "2024-01-01T00:00:00Z",
  last_deployed_time: "2024-01-01T00:00:00Z",
  bundle_id: null,
  app_mode: "python-shiny",
  content_category: "",
  parameterized: false,
  cluster_name: null,
  image_name: null,
  r_version: null,
  py_version: "3.11.0",
  quarto_version: null,
  run_as: null,
  run_as_current_user: false,
  owner_guid: "user-guid",
  content_url: "https://external.example.com/content/content-guid-123/",
  dashboard_url: "https://external.example.com/connect/#/apps/content-guid-123",
  locked: false,
  app_role: "owner",
  id: "12345",
};

const TEST_BUNDLE: BundleDTO = {
  id: "bundle-42",
  content_guid: "content-guid-123",
  created_time: "2024-01-01T00:00:00Z",
  cluster_name: null,
  image_name: null,
  r_version: null,
  py_version: "3.11.0",
  quarto_version: null,
  active: false,
  size: 1024,
  metadata: {
    source: null,
    source_repo: null,
    source_branch: null,
    source_commit: null,
    archive_md5: null,
    archive_sha1: null,
  },
};

const TEST_DEPLOY_OUTPUT: DeployOutput = {
  task_id: "task-99",
};

const interpreterDefaults = {
  installations: [],
  status: { enabled: true, licensed: true, available: true, usable: true },
};

/** Default server settings — all capabilities enabled, generous limits. */
function makeSettings(overrides?: Partial<AllSettings>): AllSettings {
  return {
    general: {
      license: {
        "allow-apis": true,
        "current-user-execution": true,
        "enable-launcher": true,
        "oauth-integrations": true,
      },
      runtimes: ["python", "r"],
      git_enabled: false,
      git_available: false,
      execution_type: "Kubernetes",
      enable_runtime_constraints: false,
      enable_image_management: false,
      default_image_selection_enabled: true,
      default_environment_management_selection: true,
      default_r_environment_management: true,
      default_py_environment_management: true,
      oauth_integrations_enabled: false,
      ...overrides?.general,
    },
    user: {
      guid: "user-guid",
      username: "testuser",
      first_name: "Test",
      last_name: "User",
      email: "test@example.com",
      user_role: "administrator",
      created_time: "2024-01-01T00:00:00Z",
      updated_time: "2024-01-01T00:00:00Z",
      active_time: null,
      confirmed: true,
      locked: false,
      ...overrides?.user,
    },
    application: {
      access_types: ["acl", "all", "logged_in"],
      run_as: "",
      run_as_group: "",
      run_as_current_user: true,
      ...overrides?.application,
    },
    scheduler: {
      min_processes: 0,
      max_processes: 3,
      max_conns_per_process: 20,
      load_factor: 0.5,
      init_timeout: 60,
      idle_timeout: 120,
      min_processes_limit: 10,
      max_processes_limit: 10,
      connection_timeout: 10,
      read_timeout: 30,
      cpu_request: 0.5,
      max_cpu_request: 8,
      cpu_limit: 2,
      max_cpu_limit: 16,
      memory_request: 256,
      max_memory_request: 8192,
      memory_limit: 1024,
      max_memory_limit: 16384,
      amd_gpu_limit: 0,
      max_amd_gpu_limit: 4,
      nvidia_gpu_limit: 0,
      max_nvidia_gpu_limit: 4,
      ...overrides?.scheduler,
    },
    python: {
      ...interpreterDefaults,
      api_enabled: true,
      ...overrides?.python,
    },
    r: {
      ...interpreterDefaults,
      ...overrides?.r,
    },
    quarto: {
      ...interpreterDefaults,
      ...overrides?.quarto,
    },
    nodejs: {
      ...interpreterDefaults,
      enabled: true,
      ...overrides?.nodejs,
    },
  };
}

const TEST_TASK: TaskDTO = {
  id: "task-99",
  output: [],
  result: null,
  finished: true,
  code: 0,
  error: "",
  last: 0,
};

function makeMockApi(): ConnectAPI {
  return {
    testAuthentication: vi
      .fn()
      .mockResolvedValue({ user: TEST_USER, error: null }),
    createDeployment: vi.fn().mockResolvedValue({ data: TEST_CONTENT }),
    updateDeployment: vi.fn().mockResolvedValue(undefined),
    uploadBundle: vi.fn().mockResolvedValue({ data: TEST_BUNDLE }),
    uploadBundleWithMetadata: vi.fn().mockResolvedValue({ data: TEST_BUNDLE }),
    deployBundle: vi.fn().mockResolvedValue({ data: TEST_DEPLOY_OUTPUT }),
    waitForTask: vi.fn().mockResolvedValue(TEST_TASK),
    validateDeployment: vi.fn().mockResolvedValue(undefined),
    setEnvVars: vi.fn().mockResolvedValue(undefined),
    getVanityURL: vi.fn().mockResolvedValue(undefined),
    setVanityURL: vi.fn().mockResolvedValue(undefined),
    getEnvVars: vi.fn(),
    contentDetails: vi.fn().mockResolvedValue({ data: TEST_CONTENT }),
    getCurrentUser: vi.fn(),
    getSettings: vi.fn().mockResolvedValue(makeSettings()),
    getIntegrations: vi.fn(),
    downloadBundle: vi.fn(),
  } as unknown as ConnectAPI;
}

function makeOptions(
  overrides?: Partial<ConnectPublishOptions>,
): ConnectPublishOptions {
  return {
    api: makeMockApi(),
    projectDir: "/projects/myapp",
    saveName: "production",
    config: makeConfig(),
    configName: "production",
    serverUrl: "https://connect.example.com",
    serverType: ServerType.CONNECT,
    clientVersion: "1.0.0",
    onProgress: vi.fn(),
    ...overrides,
  };
}

// Resolve the BundleResult returned by the (mocked) createBundle on its first
// call, so tests can assert on the streamed bundle's path/size/checksum.
async function firstBundleResult() {
  const { createBundle } = await import("../bundler/bundler");
  const result = vi.mocked(createBundle).mock.results[0];
  if (!result || result.type !== "return") {
    throw new Error("createBundle did not return a bundle");
  }
  return result.value;
}

function progressSteps(
  onProgress: ReturnType<typeof vi.fn>,
): Array<{ step: PublishStep; status: string }> {
  return onProgress.mock.calls.map((args: unknown[]) => {
    const evt = args[0] as PublishEvent;
    return { step: evt.step, status: evt.status };
  });
}

function failureEvent(
  onProgress: ReturnType<typeof vi.fn>,
): PublishEvent | undefined {
  return onProgress.mock.calls
    .map((args: unknown[]) => args[0] as PublishEvent)
    .find((e) => e.status === "failure");
}

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError(
    `Request failed with status code ${status}`,
    "ERR_BAD_REQUEST",
    undefined,
    undefined,
    {
      status,
      statusText: "",
      data,
      headers: {},
      config: { headers: new AxiosHeaders() },
    },
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("connectPublish", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("happy path — first deploy", async () => {
    const opts = makeOptions();
    const result = await connectPublish(opts);

    // Verify result
    expect(result.contentId).toBe("content-guid-123");
    expect(result.bundleId).toBe("bundle-42");
    expect(result.dashboardUrl).toBe(
      "https://external.example.com/connect/#/apps/content-guid-123",
    );
    expect(result.directUrl).toBe(
      "https://external.example.com/content/content-guid-123/",
    );

    // Verify API call sequence
    const api = opts.api;
    expect(api.testAuthentication).toHaveBeenCalledOnce();
    expect(api.createDeployment).toHaveBeenCalledWith({ name: "" }, undefined);
    expect(api.uploadBundle).toHaveBeenCalledOnce();
    expect(api.updateDeployment).toHaveBeenCalledOnce();
    expect(api.deployBundle).toHaveBeenCalledOnce();
    expect(api.waitForTask).toHaveBeenCalledOnce();

    // Validate should not have been called (config.validate = false)
    expect(api.validateDeployment).not.toHaveBeenCalled();
  });

  test("streams the built bundle into uploadBundle with its size and checksum", async () => {
    const opts = makeOptions();
    await connectPublish(opts);

    // The size and checksum produced by createBundle must flow through
    // unchanged into the correct uploadBundle arguments — token-auth request
    // signing depends on the checksum matching the streamed bytes.
    const bundle = await firstBundleResult();
    expect(opts.api.uploadBundle).toHaveBeenCalledWith(
      expect.anything(), // ContentID branded type
      expect.any(Readable),
      bundle.bundleSize,
      bundle.bundleChecksum,
      undefined, // signal
    );
  });

  describe("source control metadata", () => {
    const GIT_METADATA = {
      source: "git" as const,
      source_repo: "https://github.com/org/repo.git",
      source_branch: "main",
      source_commit: "abc123",
    };

    function optsWithServerVersion(
      version: string | undefined,
      overrides: Parameters<typeof makeOptions>[0] = {},
    ) {
      const api = makeMockApi();
      const settings = makeSettings();
      settings.general.version = version;
      vi.mocked(api.getSettings).mockResolvedValue(settings);
      return makeOptions({ git: {}, ...overrides, api });
    }

    test("checks the file a generated requirements.txt was made from", async () => {
      const { detectGitMetadata } = await import("./gitMetadata");
      const { fileExistsAt } = await import("../utils/fsUtils");
      vi.mocked(fileExistsAt).mockResolvedValue(false);
      try {
        vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce({
          requirements: ["flask==3.0.2"],
          sourceFile: "uv.lock",
        });
        const config = makeConfig({
          files: ["app.py", "requirements.txt"],
          python: {
            version: "3.11.0",
            packageFile: "requirements.txt",
            packageManager: "pip",
          },
        });
        await connectPublish(optsWithServerVersion("2025.12.0", { config }));
        expect(detectGitMetadata).toHaveBeenCalledWith(
          "/projects/myapp",
          ["app.py", "uv.lock"],
          expect.objectContaining({ signal: undefined }),
        );
      } finally {
        vi.mocked(fileExistsAt).mockResolvedValue(true);
      }
    });

    test("uploads git metadata to Connect 2025.12.0+", async () => {
      const { detectGitMetadata } = await import("./gitMetadata");
      vi.mocked(detectGitMetadata).mockResolvedValueOnce(GIT_METADATA);
      const opts = optsWithServerVersion("2025.12.0", {
        git: { gitPath: "/usr/local/bin/git", searchRoot: "/projects" },
      });
      await connectPublish(opts);

      const bundle = await firstBundleResult();
      expect(detectGitMetadata).toHaveBeenCalledWith(
        "/projects/myapp",
        ["app.py"],
        expect.objectContaining({
          gitPath: "/usr/local/bin/git",
          searchRoot: "/projects",
        }),
      );
      const isBundledPath =
        vi.mocked(detectGitMetadata).mock.calls[0]?.[2]?.isBundledPath;
      // Deletions are judged by the configuration's `files`.
      expect(isBundledPath?.("app.py")).toBe(true);
      expect(isBundledPath?.("notes.md")).toBe(false);
      expect(opts.api.uploadBundle).not.toHaveBeenCalled();
      expect(opts.api.uploadBundleWithMetadata).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        bundle.bundleSize,
        bundle.bundleChecksum,
        GIT_METADATA,
        undefined,
      );
      const events = vi
        .mocked(opts.onProgress)
        .mock.calls.map(([e]) => e)
        .filter((e) => e.message === "Including source control metadata");
      expect(events).toHaveLength(1);
      expect(events[0]?.data).toEqual(GIT_METADATA);
      expect(
        vi
          .mocked(opts.onProgress)
          .mock.calls.some(
            ([e]) => e.message === "Reading source control metadata",
          ),
      ).toBe(true);
    });

    test.each([[400], [422]])(
      "retries without metadata when Connect rejects it with a %i",
      async (status) => {
        const { detectGitMetadata } = await import("./gitMetadata");
        vi.mocked(detectGitMetadata).mockResolvedValueOnce(GIT_METADATA);
        const opts = optsWithServerVersion("2025.12.0");
        vi.mocked(opts.api.uploadBundleWithMetadata).mockRejectedValueOnce(
          axiosError(status, { error: "bad metadata" }),
        );
        await connectPublish(opts);

        expect(opts.api.uploadBundleWithMetadata).toHaveBeenCalledOnce();
        expect(opts.api.uploadBundle).toHaveBeenCalledOnce();
        // The retry reads the bundle from a new stream.
        const firstStream = vi.mocked(opts.api.uploadBundleWithMetadata).mock
          .calls[0]?.[1];
        const retryStream = vi.mocked(opts.api.uploadBundle).mock.calls[0]?.[1];
        expect(retryStream).not.toBe(firstStream);
        expect(firstStream?.destroyed).toBe(true);
      },
    );

    test.each([[401], [403], [404], [409], [413], [429], [500]])(
      "doesn't retry without metadata after a %i",
      async (status) => {
        const { detectGitMetadata } = await import("./gitMetadata");
        vi.mocked(detectGitMetadata).mockResolvedValueOnce(GIT_METADATA);
        const opts = optsWithServerVersion("2025.12.0");
        vi.mocked(opts.api.uploadBundleWithMetadata).mockRejectedValueOnce(
          axiosError(status, {}),
        );
        await expect(connectPublish(opts)).rejects.toThrow();
        expect(opts.api.uploadBundle).not.toHaveBeenCalled();
      },
    );

    test("cancel during git detection stops before the upload", async () => {
      const { detectGitMetadata } = await import("./gitMetadata");
      const controller = new AbortController();
      vi.mocked(detectGitMetadata).mockImplementationOnce(() => {
        controller.abort();
        return Promise.resolve(undefined);
      });
      const opts = optsWithServerVersion("2025.12.0");
      opts.signal = controller.signal;

      await expect(connectPublish(opts)).rejects.toThrow(CanceledError);
      expect(detectGitMetadata).toHaveBeenCalledWith(
        "/projects/myapp",
        ["app.py"],
        expect.objectContaining({ signal: controller.signal }),
      );
      expect(opts.api.uploadBundle).not.toHaveBeenCalled();
      expect(opts.api.uploadBundleWithMetadata).not.toHaveBeenCalled();
      // Detection is shown as part of the upload step.
      expect(progressSteps(vi.mocked(opts.onProgress))).toContainEqual({
        step: "uploadBundle",
        status: "start",
      });
    });

    test("plain upload when not in a git repo", async () => {
      const opts = optsWithServerVersion("2026.01.0");
      await connectPublish(opts);
      expect(opts.api.uploadBundle).toHaveBeenCalledOnce();
      expect(opts.api.uploadBundleWithMetadata).not.toHaveBeenCalled();
    });

    test("skips git detection without a place to look for a repository", async () => {
      const { detectGitMetadata } = await import("./gitMetadata");
      const opts = optsWithServerVersion("2025.12.0", { git: undefined });
      await connectPublish(opts);
      expect(detectGitMetadata).not.toHaveBeenCalled();
      expect(opts.api.uploadBundle).toHaveBeenCalledOnce();
    });

    test.each([["2025.11.0"], [""], [undefined]])(
      "skips git detection for server version %j",
      async (version) => {
        const { detectGitMetadata } = await import("./gitMetadata");
        const opts = optsWithServerVersion(version);
        await connectPublish(opts);
        expect(detectGitMetadata).not.toHaveBeenCalled();
        expect(opts.api.uploadBundle).toHaveBeenCalledOnce();
        expect(opts.api.uploadBundleWithMetadata).not.toHaveBeenCalled();
      },
    );
  });

  test("removes the streamed bundle's temp dir after a successful publish", async () => {
    const opts = makeOptions();
    await connectPublish(opts);

    const bundle = await firstBundleResult();
    expect(mockRm).toHaveBeenCalledWith(path.dirname(bundle.bundlePath), {
      recursive: true,
      force: true,
    });
  });

  test("removes the streamed bundle's temp dir when the upload fails", async () => {
    const api = makeMockApi();
    (api.uploadBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("upload failed"),
    );
    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow("upload failed");

    const bundle = await firstBundleResult();
    expect(mockRm).toHaveBeenCalledWith(path.dirname(bundle.bundlePath), {
      recursive: true,
      force: true,
    });
  });

  test("happy path — redeploy (existing content ID)", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });

    const result = await connectPublish(opts);

    expect(result.contentId).toBe("existing-id");

    // URLs come from the API response, not local construction from serverUrl
    expect(result.dashboardUrl).toBe(TEST_CONTENT.dashboard_url);
    expect(result.directUrl).toBe(TEST_CONTENT.content_url);
    expect(result.logsUrl).toBe(TEST_CONTENT.dashboard_url + "/logs");

    // Should NOT create a new deployment
    expect(opts.api.createDeployment).not.toHaveBeenCalled();

    // Should still upload, update, deploy
    expect(opts.api.uploadBundle).toHaveBeenCalledOnce();
    expect(opts.api.updateDeployment).toHaveBeenCalledOnce();
    expect(opts.api.deployBundle).toHaveBeenCalledOnce();
  });

  test("redeploy verifies existing content during preflight", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });

    await connectPublish(opts);

    expect(opts.api.contentDetails).toHaveBeenCalledWith(
      expect.anything(), // ContentID branded type
      undefined, // signal
    );
  });

  test("redeploy rejects locked content", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    vi.mocked(opts.api.contentDetails).mockResolvedValueOnce({
      data: { ...TEST_CONTENT, locked: true },
    } as never);

    await expect(connectPublish(opts)).rejects.toThrow(
      "Content is locked, cannot deploy to it",
    );
  });

  test("redeploy rejects app mode mismatch", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    vi.mocked(opts.api.contentDetails).mockResolvedValueOnce({
      data: { ...TEST_CONTENT, app_mode: "shiny" },
    } as never);

    // Error shows the content type label, not the raw app mode
    await expect(connectPublish(opts)).rejects.toThrow(
      "Content was previously deployed as 'r-shiny'",
    );
  });

  test("redeploy allows unknown app mode on server", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    vi.mocked(opts.api.contentDetails).mockResolvedValueOnce({
      data: { ...TEST_CONTENT, app_mode: "unknown" },
    } as never);

    // Should not throw — unknown mode is always allowed
    await connectPublish(opts);
  });

  test("redeploy allows empty app_mode on server", async () => {
    const opts = makeOptions({
      existingContentId: "existing-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    vi.mocked(opts.api.contentDetails).mockResolvedValueOnce({
      data: { ...TEST_CONTENT, app_mode: "" },
    } as never);

    // Empty string is UnknownMode — should not throw
    await connectPublish(opts);
  });

  test("redeploy wraps contentDetails failure in friendly error", async () => {
    const opts = makeOptions({
      existingContentId: "deleted-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    vi.mocked(opts.api.contentDetails).mockRejectedValueOnce(
      new Error("Request failed with status code 404"),
    );

    // Plain Error (not AxiosError) → generic message with original error
    await expect(connectPublish(opts)).rejects.toThrow(
      "Cannot deploy content: ID deleted-id - Unknown error:",
    );
  });

  test("redeploy 404 gives specific content-not-found message", async () => {
    const opts = makeOptions({
      existingContentId: "deleted-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    const axiosErr = new AxiosError(
      "Not Found",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 404,
        statusText: "Not Found",
        data: {},
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    vi.mocked(opts.api.contentDetails).mockRejectedValueOnce(axiosErr);

    await expect(connectPublish(opts)).rejects.toThrow(
      "Cannot deploy content: ID deleted-id - Content cannot be found.",
    );
  });

  test("redeploy 403 gives specific permissions message", async () => {
    const opts = makeOptions({
      existingContentId: "forbidden-id",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });
    const axiosErr = new AxiosError(
      "Forbidden",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 403,
        statusText: "Forbidden",
        data: {},
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    vi.mocked(opts.api.contentDetails).mockRejectedValueOnce(axiosErr);

    await expect(connectPublish(opts)).rejects.toThrow(
      "Cannot deploy content: ID forbidden-id - You may need to request collaborator permissions",
    );
  });

  test("progress events are emitted in correct order", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const steps = progressSteps(onProgress);
    expect(steps).toEqual([
      { step: "createManifest", status: "start" },
      { step: "createManifest", status: "log" },
      { step: "createManifest", status: "log" },
      { step: "createManifest", status: "log" },
      { step: "createManifest", status: "log" },
      { step: "createManifest", status: "success" },
      { step: "preflight", status: "start" },
      { step: "preflight", status: "log" },
      { step: "preflight", status: "log" },
      { step: "preflight", status: "log" },
      { step: "preflight", status: "log" },
      { step: "preflight", status: "log" },
      { step: "preflight", status: "success" },
      { step: "createNewDeployment", status: "start" },
      { step: "createNewDeployment", status: "log" },
      { step: "createNewDeployment", status: "log" },
      { step: "createNewDeployment", status: "success" },
      { step: "createBundle", status: "start" },
      { step: "createBundle", status: "log" },
      { step: "createBundle", status: "log" },
      { step: "createBundle", status: "log" },
      { step: "createBundle", status: "log" },
      { step: "createBundle", status: "success" },
      { step: "uploadBundle", status: "start" },
      { step: "uploadBundle", status: "log" },
      { step: "uploadBundle", status: "log" },
      { step: "uploadBundle", status: "success" },
      { step: "updateContent", status: "start" },
      { step: "updateContent", status: "log" },
      { step: "updateContent", status: "log" },
      { step: "updateContent", status: "success" },
      { step: "deployBundle", status: "start" },
      { step: "deployBundle", status: "log" },
      { step: "deployBundle", status: "log" },
      { step: "deployBundle", status: "success" },
      { step: "waitForTask", status: "start" },
      { step: "waitForTask", status: "success" },
    ]);
  });

  test("env vars step included when secrets are provided", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({
      onProgress,
      secrets: { API_KEY: "secret123" },
    });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const envEvents = events.filter((e) => e.step === "setEnvVars");
    expect(envEvents.map((e) => e.status)).toEqual([
      "start",
      "log", // summary
      "log", // per-variable log
      "log", // done
      "success",
    ]);
    // Summary line before per-variable logs
    expect(envEvents[1]!.message).toBe("Setting environment variables");
    // Secret variables use "Setting secret as environment variable"
    expect(envEvents[2]!.message).toBe(
      "Setting secret as environment variable",
    );
    expect(envEvents[2]!.data).toEqual({ name: "API_KEY" });
    expect(envEvents[3]!.message).toBe("Done setting environment variables");

    expect(opts.api.setEnvVars).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ API_KEY: "secret123" }),
      undefined, // signal
    );
  });

  test("env vars merge config environment and secrets", async () => {
    const config = makeConfig({
      environment: { BASE_URL: "https://api.example.com" },
    });
    const opts = makeOptions({
      config,
      secrets: { API_KEY: "secret123" },
    });

    await connectPublish(opts);

    expect(opts.api.setEnvVars).toHaveBeenCalledWith(
      expect.anything(),
      {
        BASE_URL: "https://api.example.com",
        API_KEY: "secret123",
      },
      undefined, // signal
    );
  });

  test("env vars step skipped when no env vars or secrets", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const steps = progressSteps(onProgress);
    expect(steps.find((s) => s.step === "setEnvVars")).toBeUndefined();
    expect(opts.api.setEnvVars).not.toHaveBeenCalled();
  });

  test("vanity URL step runs last, after validation", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({
      validate: true,
      connect: { vanityUrl: "/my-app/" },
    });
    const opts = makeOptions({ config, onProgress });

    await connectPublish(opts);

    expect(opts.api.setVanityURL).toHaveBeenCalledWith(
      expect.anything(),
      "/my-app/",
      undefined, // signal
    );
    const steps = progressSteps(onProgress).map((s) => s.step);
    expect(steps.indexOf("setVanityURL")).toBeGreaterThan(
      steps.lastIndexOf("validateDeployment"),
    );
  });

  test("vanity URL step skipped when vanity_url is not set", async () => {
    const opts = makeOptions();

    await connectPublish(opts);

    expect(opts.api.getVanityURL).not.toHaveBeenCalled();
    expect(opts.api.setVanityURL).not.toHaveBeenCalled();
  });

  test("vanity URL is sent with a leading and a trailing slash", async () => {
    const config = makeConfig({ connect: { vanityUrl: "/my-app" } });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    expect(opts.api.setVanityURL).toHaveBeenCalledWith(
      expect.anything(),
      "/my-app/",
      undefined, // signal
    );
  });

  test.each(["/my-app/", "/my-app"])(
    "vanity URL is not re-sent when Connect already has it (%s)",
    async (vanityUrl) => {
      const onProgress = vi.fn();
      const config = makeConfig({ connect: { vanityUrl } });
      const opts = makeOptions({ config, onProgress });
      vi.mocked(opts.api.getVanityURL).mockResolvedValue("/my-app/");

      await connectPublish(opts);

      expect(opts.api.setVanityURL).not.toHaveBeenCalled();
      const statuses = progressSteps(onProgress)
        .filter((s) => s.step === "setVanityURL")
        .map((s) => s.status);
      expect(statuses).toEqual(["start", "log", "success"]);
    },
  );

  test("vanity URL is sent when Connect has a different path", async () => {
    const config = makeConfig({ connect: { vanityUrl: "/new/" } });
    const opts = makeOptions({ config });
    vi.mocked(opts.api.getVanityURL).mockResolvedValue("/old/");

    await connectPublish(opts);

    expect(opts.api.setVanityURL).toHaveBeenCalledWith(
      expect.anything(),
      "/new/",
      undefined, // signal
    );
  });

  test.each([
    [400, "Change vanity_url"],
    [401, "Check your credentials"],
    [403, "Ask a Connect administrator"],
    [404, "does not support vanity URLs"],
    [409, "Change vanity_url"],
    [500, "Connect dashboard"],
  ])(
    "vanity URL rejected with %i is a warning, not a failure",
    async (status, advice) => {
      const onProgress = vi.fn();
      const config = makeConfig({
        validate: true,
        connect: { vanityUrl: "/taken/" },
      });
      const opts = makeOptions({ config, onProgress });
      vi.mocked(opts.api.setVanityURL).mockRejectedValue(
        axiosError(status, { code: 0, error: "connect reason." }),
      );

      const result = await connectPublish(opts);

      expect(result.warning).toContain("The content deployed");
      expect(result.warning).toContain("(connect reason)");
      expect(result.warning).toContain(advice);
      expect(failureEvent(onProgress)).toBeUndefined();
      const vanityEvents = onProgress.mock.calls
        .map((args: unknown[]) => args[0] as PublishEvent)
        .filter((e) => e.step === "setVanityURL");
      expect(vanityEvents.at(-2)?.message).toBe(result.warning);
      expect(vanityEvents.at(-1)?.status).toBe("success");
      const tomlContent = mockWriteFile.mock.calls.at(-1)![1] as string;
      expect(tomlContent).not.toContain("deployment_error");
    },
  );

  test("vanity URL network error is a warning", async () => {
    const config = makeConfig({ connect: { vanityUrl: "/my-app/" } });
    const opts = makeOptions({ config });
    vi.mocked(opts.api.getVanityURL).mockRejectedValue(
      new AxiosError("getaddrinfo ENOTFOUND", "ENOTFOUND"),
    );

    const result = await connectPublish(opts);

    expect(result.warning).toContain("getaddrinfo ENOTFOUND");
    expect(result.warning).toContain("Connect dashboard");
  });

  test("expired session in the vanity step is a warning", async () => {
    const config = makeConfig({ connect: { vanityUrl: "/my-app/" } });
    const opts = makeOptions({ config });
    vi.mocked(opts.api.setVanityURL).mockRejectedValue(
      new SessionExpiredError(),
    );

    const result = await connectPublish(opts);

    expect(result.warning).toContain("Check your credentials");
  });

  test("no warning when the vanity URL step succeeds", async () => {
    const config = makeConfig({ connect: { vanityUrl: "/my-app/" } });
    const opts = makeOptions({ config });

    const result = await connectPublish(opts);

    expect(result.warning).toBeUndefined();
  });

  test("validate step included when config.validate is true", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({ validate: true });
    const opts = makeOptions({ onProgress, config });

    await connectPublish(opts);

    const steps = progressSteps(onProgress);
    expect(steps).toContainEqual({
      step: "validateDeployment",
      status: "start",
    });
    expect(steps).toContainEqual({
      step: "validateDeployment",
      status: "success",
    });
    expect(opts.api.validateDeployment).toHaveBeenCalledOnce();
  });

  test("deployment record is written to correct path", async () => {
    const opts = makeOptions({
      projectDir: "/projects/myapp",
      saveName: "staging",
    });

    await connectPublish(opts);

    const expectedDir = path.join(
      "/projects/myapp",
      ".posit",
      "publish",
      "deployments",
    );

    // mkdir should have been called to ensure directory exists
    expect(mockMkdir).toHaveBeenCalledWith(expectedDir, { recursive: true });

    // writeFile should have been called for the deployment record
    const writeCalls = mockWriteFile.mock.calls.filter(
      ([p]) => typeof p === "string" && p.endsWith("staging.toml"),
    );
    expect(writeCalls.length).toBeGreaterThanOrEqual(1);
  });

  test("deployedAt is set on every record write including errors", async () => {
    const api = makeMockApi();
    (api.uploadBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("upload failed"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow("upload failed");

    // Every writeFile call to the deployment record should contain deployed_at
    const recordWrites = mockWriteFile.mock.calls.filter(
      ([p]) => typeof p === "string" && p.endsWith("production.toml"),
    );
    expect(recordWrites.length).toBeGreaterThanOrEqual(2); // initial + error
    for (const [, content] of recordWrites) {
      expect(content).toContain("deployed_at");
    }
  });

  test("auth failure propagates and records error", async () => {
    const api = makeMockApi();
    (api.testAuthentication as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Invalid API key"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow("Invalid API key");

    // Error should be written to deployment record
    const lastWrite = mockWriteFile.mock.calls.at(-1);
    expect(lastWrite).toBeDefined();
    // Verify the error path writes to the deployment record file
    expect(lastWrite![0]).toContain("production.toml");
  });

  test("upload failure propagates and records error", async () => {
    const api = makeMockApi();
    (api.uploadBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Upload failed: 502"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow("Upload failed: 502");
  });

  test("deploy failure propagates", async () => {
    const api = makeMockApi();
    (api.waitForTask as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Build failed: missing package"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Build failed: missing package",
    );
  });

  test("does not mutate the caller's config", async () => {
    const config = makeConfig({ title: "Original Title" });
    const originalConfig = structuredClone(config);
    const opts = makeOptions({ config });

    await connectPublish(opts);

    expect(config).toEqual(originalConfig);
  });

  test("happy path — Node.js content type", async () => {
    const { readFile } = await import("node:fs/promises");
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({
        name: "my-node-app",
        version: "1.0.0",
        main: "index.js",
        engines: { node: ">=22.18.0" },
      }),
    );

    const api = makeMockApi();
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      entrypoint: "index.js",
      files: ["index.js", "package.json", "package-lock.json"],
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ api, config, onProgress });

    const result = await connectPublish(opts);

    expect(result).toBeDefined();
    expect(result.contentId).toBe("content-guid-123");

    // All major steps were exercised.
    const steps = progressSteps(onProgress);
    expect(steps.map((s) => s.step)).toEqual(
      expect.arrayContaining([
        "createManifest",
        "preflight",
        "createNewDeployment",
        "createBundle",
        "uploadBundle",
        "deployBundle",
      ]),
    );

    // The version-constraint log fired.
    const logMessages = onProgress.mock.calls
      .map((args) => args[0] as PublishEvent)
      .filter((e) => e.status === "log" && typeof e.message === "string")
      .map((e) => e.message as string);
    expect(logMessages).toContain("Node.js version constraint >=22.18.0");

    // updateDeployment receives the connectContentFromConfig payload; reaching
    // deployBundle means it didn't throw for the Node.js config.
    expect(api.createDeployment).toHaveBeenCalledTimes(1);
    expect(api.updateDeployment).toHaveBeenCalledTimes(1);
    expect(api.deployBundle).toHaveBeenCalledTimes(1);

    // The deployment record written to disk reflects the Node.js config.
    const writeCalls = mockWriteFile.mock.calls;
    expect(writeCalls.length).toBeGreaterThan(0);
    const written = String(writeCalls.at(-1)?.[1] ?? "");
    expect(written).toContain("nodejs");
  });
});

describe("connectPublish — R package resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("uses existing lockfile when present", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: { shiny: { description: { Package: "shiny" } } },
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: {
          Version: "4.3.1",
          Repositories: [{ Name: "CRAN", URL: "https://cran.r-project.org" }],
        },
        Packages: {},
      },
    });

    const config = makeConfig({
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    // scanRPackages should NOT have been called (lockfile exists)
    const { scanRPackages } = await import("../interpreters/rPackages");
    expect(scanRPackages).not.toHaveBeenCalled();

    // resolveRPackages should have been called
    expect(resolveRPackages).toHaveBeenCalledWith(
      "/projects/myapp",
      expect.objectContaining({ packageFile: "renv.lock" }),
    );
  });

  test("existing lockfile path emits expected log messages", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: { shiny: { description: { Package: "shiny" } } },
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const config = makeConfig({
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, onProgress });

    await connectPublish(opts);

    const manifestLogs = onProgress.mock.calls
      .map((args: unknown[]) => args[0] as PublishEvent)
      .filter((e) => e.step === "createManifest" && e.status === "log");

    const messages = manifestLogs.map((e) => e.message);
    expect(messages).toContain("Loading packages from renv.lock");
    expect(messages).toContain("Done collecting R package descriptions");
    // Should NOT contain scan messages
    expect(messages).not.toContain(
      "No renv.lock found; automatically scanning for dependencies",
    );
    expect(messages).not.toContain("Detect dependencies from project");
  });

  test("no-lockfile scan path emits expected log messages", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: {},
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, rPath: "/usr/bin/R", onProgress });

    await connectPublish(opts);

    const manifestLogs = onProgress.mock.calls
      .map((args: unknown[]) => args[0] as PublishEvent)
      .filter((e) => e.step === "createManifest" && e.status === "log");

    const messages = manifestLogs.map((e) => e.message);
    // R-specific messages appear in order among other createManifest logs
    const rMessages = messages.filter(
      (m) =>
        m?.includes("renv.lock") ||
        m?.includes("Detect dependencies") ||
        m?.includes("R package descriptions"),
    );
    expect(rMessages).toEqual([
      "No renv.lock found; automatically scanning for dependencies",
      "Detect dependencies from project",
      "Loading packages from renv.lock",
      "Done collecting R package descriptions",
    ]);
  });

  test("missing R interpreter fails before package log messages", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, rPath: undefined, onProgress });

    await expect(connectPublish(opts)).rejects.toThrow(
      "R interpreter is required",
    );

    const manifestLogs = onProgress.mock.calls
      .map((args: unknown[]) => args[0] as PublishEvent)
      .filter((e) => e.step === "createManifest" && e.status === "log");

    const messages = manifestLogs.map((e) => e.message);
    // The "no lockfile" message fires before the rPath check
    expect(messages).toContain(
      "No renv.lock found; automatically scanning for dependencies",
    );
    // But the scan and resolution messages should NOT have fired
    expect(messages).not.toContain("Detect dependencies from project");
    expect(messages).not.toContain("Loading packages from renv.lock");
    expect(messages).not.toContain("Done collecting R package descriptions");
  });

  test("scans for dependencies when no lockfile exists", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: {},
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: {
          Version: "4.3.1",
          Repositories: [{ Name: "CRAN", URL: "https://cran.r-project.org" }],
        },
        Packages: {},
      },
    });

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ config, rPath: "/usr/bin/R" });

    await connectPublish(opts);

    const { scanRPackages } = await import("../interpreters/rPackages");
    expect(scanRPackages).toHaveBeenCalledWith(
      "/projects/myapp",
      "/usr/bin/R",
      "renv.lock",
      undefined, // positronR
      "/tmp/publisher-renv-test", // tmpDir from mkdtemp mock
    );
  });

  test("throws when R scan needed but no R interpreter", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    // No rPath provided
    const opts = makeOptions({ config, rPath: undefined });

    await expect(connectPublish(opts)).rejects.toThrow(
      "R interpreter is required",
    );
  });

  test("injects extra dependencies before scanning", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const {
      findExtraDependencies,
      recordExtraDependencies,
      cleanupExtraDependencies,
    } = await import("./extraDependencies");
    vi.mocked(findExtraDependencies).mockResolvedValue(["shiny", "rmarkdown"]);
    vi.mocked(recordExtraDependencies).mockResolvedValue(
      "/projects/myapp/.posit/__publisher_deps.R",
    );

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: {},
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: {
          Version: "4.3.1",
          Repositories: [{ Name: "CRAN", URL: "https://cran.r-project.org" }],
        },
        Packages: {},
      },
    });

    const config = makeConfig({
      python: undefined,
      type: ContentType.QUARTO_SHINY,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ config, rPath: "/usr/bin/R" });

    await connectPublish(opts);

    expect(findExtraDependencies).toHaveBeenCalledWith(
      ContentType.QUARTO_SHINY,
      undefined, // hasParameters
      "/projects/myapp",
    );
    expect(recordExtraDependencies).toHaveBeenCalledWith("/projects/myapp", [
      "shiny",
      "rmarkdown",
    ]);
    expect(cleanupExtraDependencies).toHaveBeenCalledWith(
      "/projects/myapp/.posit/__publisher_deps.R",
    );
  });

  test("cleans up extra deps file even if scan fails", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const { recordExtraDependencies, cleanupExtraDependencies } =
      await import("./extraDependencies");
    vi.mocked(recordExtraDependencies).mockResolvedValue(
      "/projects/myapp/.posit/__publisher_deps.R",
    );

    const { scanRPackages } = await import("../interpreters/rPackages");
    vi.mocked(scanRPackages).mockRejectedValue(new Error("R crashed"));

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ config, rPath: "/usr/bin/R" });

    await expect(connectPublish(opts)).rejects.toThrow("R crashed");

    expect(cleanupExtraDependencies).toHaveBeenCalledWith(
      "/projects/myapp/.posit/__publisher_deps.R",
    );
  });
});

describe("connectPublish — packagesFromLibrary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("uses library mapper when packagesFromLibrary is true and lockfile exists", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { libraryToManifestPackages } = await import("./rLibraryMapper");
    vi.mocked(libraryToManifestPackages).mockResolvedValue({
      ggplot2: {
        Source: "CRAN",
        Repository: "https://cran.rstudio.com",
        description: { Package: "ggplot2" },
      },
    });

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: { ggplot2: { description: { Package: "ggplot2" } } },
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: {
        version: "4.3.1",
        packageFile: "renv.lock",
        packageManager: "renv",
        packagesFromLibrary: true,
      },
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, rPath: "/usr/bin/R", onProgress });

    await connectPublish(opts);

    expect(libraryToManifestPackages).toHaveBeenCalledWith(
      "/projects/myapp",
      expect.objectContaining({ packagesFromLibrary: true }),
      "/usr/bin/R",
    );

    const manifestLogs = onProgress.mock.calls
      .map((args: unknown[]) => args[0] as PublishEvent)
      .filter((e) => e.step === "createManifest" && e.status === "log");
    const messages = manifestLogs.map((e) => e.message);
    expect(messages).toContain("Loading packages from local R library");
  });

  test("throws when packagesFromLibrary is true but lockfile missing", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: {
        version: "4.3.1",
        packageFile: "renv.lock",
        packageManager: "renv",
        packagesFromLibrary: true,
      },
    });
    const opts = makeOptions({ config, rPath: "/usr/bin/R" });

    await expect(connectPublish(opts)).rejects.toThrow(
      "packages_from_library requires an renv.lock file",
    );
  });

  test("throws when packagesFromLibrary is true but no R interpreter", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const config = makeConfig({
      python: undefined,
      type: ContentType.RMD,
      r: {
        version: "4.3.1",
        packageFile: "renv.lock",
        packageManager: "renv",
        packagesFromLibrary: true,
      },
    });
    const opts = makeOptions({ config, rPath: undefined });

    await expect(connectPublish(opts)).rejects.toThrow(
      "R interpreter is required when packages_from_library is enabled",
    );
  });
});

describe("connectPublish — staged lockfile cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("staged lockfile is cleaned up after bundle creation", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: { shiny: { description: { Package: "shiny" } } },
      // Non-root lockfile triggers staging
      lockfilePath: "/projects/myapp/renv/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const config = makeConfig({
      r: {
        version: "4.3.1",
        packageFile: "renv/renv.lock",
        packageManager: "renv",
      },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    // copyFile should have staged the lockfile
    expect(mockCopyFile).toHaveBeenCalledWith(
      "/projects/myapp/renv/renv.lock",
      path.join(
        "/projects/myapp",
        ".posit",
        "publish",
        "deployments",
        "renv.lock",
      ),
    );

    // unlink should have cleaned it up
    expect(mockUnlink).toHaveBeenCalledWith(
      path.join(
        "/projects/myapp",
        ".posit",
        "publish",
        "deployments",
        "renv.lock",
      ),
    );
  });

  test("staged lockfile is cleaned up even if bundle creation fails", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: {},
      lockfilePath: "/projects/myapp/renv/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const { createBundle } = await import("../bundler/bundler");
    vi.mocked(createBundle).mockRejectedValueOnce(new Error("bundle failed"));

    const config = makeConfig({
      r: {
        version: "4.3.1",
        packageFile: "renv/renv.lock",
        packageManager: "renv",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow("bundle failed");

    // unlink should still have been called (finally block)
    expect(mockUnlink).toHaveBeenCalledWith(
      path.join(
        "/projects/myapp",
        ".posit",
        "publish",
        "deployments",
        "renv.lock",
      ),
    );
  });

  test("no cleanup when lockfile is at project root", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const { resolveRPackages } = await import("./dependencies");
    vi.mocked(resolveRPackages).mockResolvedValue({
      packages: {},
      // Root lockfile — no staging needed
      lockfilePath: "/projects/myapp/renv.lock",
      lockfile: {
        R: { Version: "4.3.1", Repositories: [] },
        Packages: {},
      },
    });

    const config = makeConfig({
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    expect(mockCopyFile).not.toHaveBeenCalled();
    expect(mockUnlink).not.toHaveBeenCalled();
  });
});

describe("connectPublish — error classification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("validation 5xx writes deployedContentNotRunning with user-friendly message", async () => {
    const api = makeMockApi();
    const axiosErr = new AxiosError(
      "Request failed with status code 502",
      "ERR_BAD_RESPONSE",
      undefined,
      undefined,
      {
        status: 502,
        statusText: "Bad Gateway",
        data: "bad gateway",
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    (api.validateDeployment as ReturnType<typeof vi.fn>).mockRejectedValue(
      axiosErr,
    );

    const config = makeConfig({ validate: true });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow();

    // Find the last writeFile call (error record write)
    const lastWrite = mockWriteFile.mock.calls.at(-1);
    expect(lastWrite).toBeDefined();
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("deployedContentNotRunning");
    // Should use a user-friendly message, not the raw Axios error
    expect(tomlContent).toContain("does not appear to be running");
    expect(tomlContent).not.toContain("Request failed with status code");
  });

  test("non-validation failure writes unknown error code", async () => {
    const api = makeMockApi();
    (api.deployBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("deploy exploded"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow("deploy exploded");

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    expect(lastWrite).toBeDefined();
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("unknown");
    expect(tomlContent).not.toContain("deployedContentNotRunning");
  });

  test("validation failure with non-5xx stays unknown", async () => {
    const api = makeMockApi();
    // A non-HTTP error during validation (e.g. network timeout)
    (api.validateDeployment as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Network timeout"),
    );

    const config = makeConfig({ validate: true });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow("Network timeout");

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    expect(lastWrite).toBeDefined();
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("unknown");
    expect(tomlContent).not.toContain("deployedContentNotRunning");
  });

  test("401 error classifies as authFailedErr", async () => {
    const api = makeMockApi();
    const axiosErr = new AxiosError(
      "Unauthorized",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 401,
        statusText: "Unauthorized",
        data: {},
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    (api.testAuthentication as ReturnType<typeof vi.fn>).mockRejectedValue(
      axiosErr,
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow();

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("authFailedErr");
  });

  test("updateContent 404 classifies as deploymentNotFoundErr", async () => {
    const api = makeMockApi();
    const axiosErr = new AxiosError(
      "Not Found",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 404,
        statusText: "Not Found",
        data: {},
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    (api.updateDeployment as ReturnType<typeof vi.fn>).mockRejectedValue(
      axiosErr,
    );

    const opts = makeOptions({
      api,
      existingContentId: "content-guid-123",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });

    await expect(connectPublish(opts)).rejects.toThrow();

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("deploymentNotFoundErr");
  });

  test("waitForTask plain Error classifies as deployFailed", async () => {
    const api = makeMockApi();
    (api.waitForTask as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Application failed to start"),
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow();

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("deployFailed");
  });

  test("HTTP error includes server response body in message", async () => {
    const api = makeMockApi();
    const axiosErr = new AxiosError(
      "Request failed with status code 422",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 422,
        statusText: "Unprocessable Entity",
        data: {
          error_code: "INVALID_CONTENT",
          message: "content type cannot be changed",
        },
        headers: {},
        config: { headers: new AxiosHeaders() },
      },
    );
    (api.uploadBundle as ReturnType<typeof vi.fn>).mockRejectedValue(axiosErr);

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow();

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("Unexpected response from the server (422:");
    expect(tomlContent).toContain("content type cannot be changed");
  });

  test("network error (no response) classifies as connectionFailed", async () => {
    const api = makeMockApi();
    // Simulate a network error — axios throws with no `response` property
    // (e.g. VPN disconnected, DNS failure, ECONNREFUSED)
    const networkErr = new AxiosError(
      "connect ECONNREFUSED",
      "ECONNREFUSED",
      undefined,
      undefined,
      undefined, // no response
    );
    (api.testAuthentication as ReturnType<typeof vi.fn>).mockRejectedValue(
      networkErr,
    );

    const opts = makeOptions({ api });

    await expect(connectPublish(opts)).rejects.toThrow();

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("connectionFailed");
    expect(tomlContent).toContain("Unable to reach the server");
  });

  test.each([
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "UNABLE_TO_GET_ISSUER_CERT",
    "CERT_UNTRUSTED",
  ])(
    "certificate error (%s) classifies as errorCertificateVerification",
    async (code) => {
      const api = makeMockApi();
      const certErr = new AxiosError("certificate error");
      certErr.code = code;
      (api.testAuthentication as ReturnType<typeof vi.fn>).mockRejectedValue(
        certErr,
      );

      const opts = makeOptions({ api });

      await expect(connectPublish(opts)).rejects.toThrow();

      const lastWrite = mockWriteFile.mock.calls.at(-1);
      const tomlContent = lastWrite![1] as string;
      expect(tomlContent).toContain("errorCertificateVerification");
    },
  );

  test("app mode mismatch classifies as appModeNotModifiableErr", async () => {
    const api = makeMockApi();
    vi.mocked(api.contentDetails).mockResolvedValue({
      data: { ...TEST_CONTENT, app_mode: "python-api" },
    } as never);

    const opts = makeOptions({
      api,
      existingContentId: "content-guid-123",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });

    await expect(connectPublish(opts)).rejects.toThrow("previously deployed");

    const lastWrite = mockWriteFile.mock.calls.at(-1);
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("appModeNotModifiableErr");
  });

  test("emits failure event with step and message on error", async () => {
    const api = makeMockApi();
    (api.uploadBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Upload failed: 502"),
    );

    const onProgress = vi.fn();
    const opts = makeOptions({ api, onProgress });

    await expect(connectPublish(opts)).rejects.toThrow("Upload failed: 502");

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const failureEvent = events.find((e) => e.status === "failure");
    expect(failureEvent).toMatchObject({
      step: "uploadBundle",
      status: "failure",
      message: "Upload failed: 502",
      errCode: "unknown",
    });
  });

  test("log events carry expected message strings", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const logMessages = events
      .filter((e) => e.status === "log")
      .map((e) => ({ step: e.step, message: e.message }));

    // Assert a representative subset of log messages across steps.
    // Note: createManifest emits log events from the orchestrator, but is
    // intentionally omitted from stepToEventPrefix in deployProgress.ts
    // because it maps to the R-specific publish/getRPackageDescriptions
    // stage that is skipped for Python-only projects.
    expect(logMessages).toContainEqual({
      step: "createManifest",
      message: "Collecting package descriptions",
    });
    expect(logMessages).toContainEqual({
      step: "preflight",
      message: "Checking configuration against server capabilities",
    });
    expect(logMessages).toContainEqual({
      step: "preflight",
      message: "Testing authentication",
    });
    expect(logMessages).toContainEqual({
      step: "createBundle",
      message: "Preparing files",
    });
    expect(logMessages).toContainEqual({
      step: "createBundle",
      message: "Creating bundle from source directory",
    });
    expect(logMessages).toContainEqual({
      step: "createBundle",
      message: "Bundle includes",
    });
    expect(logMessages).toContainEqual({
      step: "createBundle",
      message: "Done preparing files",
    });
    expect(logMessages).toContainEqual({
      step: "uploadBundle",
      message: "Uploading files",
    });
    expect(logMessages).toContainEqual({
      step: "deployBundle",
      message: "Activating Deployment",
    });
    expect(logMessages).toContainEqual({
      step: "deployBundle",
      message: "Activation requested",
    });
  });

  test("createManifest emits 'not in use' for missing runtimes", async () => {
    const onProgress = vi.fn();
    // Default config has Python 3.11.0 but no R or Quarto
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const manifestLogs = events.filter(
      (e) => e.step === "createManifest" && e.status === "log",
    );
    const messages = manifestLogs.map((e) => e.message);

    expect(messages).toContain("Local Quarto not in use");
    expect(messages).toContain("Local R not in use");
    expect(messages).toContain("Local Python version 3.11.0");
  });

  test("createManifest emits version messages in order when all runtimes set", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({
      quarto: { version: "1.4.0", engines: ["jupyter"] },
      r: { version: "4.3.2", packageFile: "renv.lock", packageManager: "renv" },
      python: {
        version: "3.12.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ onProgress, config });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const manifestLogs = events.filter(
      (e) => e.step === "createManifest" && e.status === "log",
    );
    const versionMessages = manifestLogs
      .map((e) => e.message)
      .filter((m) => m?.startsWith("Local "));

    // Asserts content, count, AND order
    expect(versionMessages).toEqual([
      "Local Quarto version 1.4.0",
      "Local R version 4.3.2",
      "Local Python version 3.12.0",
    ]);
  });

  test("success events carry no message (detail is on preceding log events)", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const successEvents = events.filter((e) => e.status === "success");
    for (const evt of successEvents) {
      expect(evt.message).toBeUndefined();
    }
  });

  test("first deploy uses createNewDeployment step with saveName data", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress, saveName: "my-deploy" });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const newDeployStart = events.find(
      (e) => e.step === "createNewDeployment" && e.status === "start",
    );
    expect(newDeployStart).toBeDefined();
    expect(newDeployStart!.data).toEqual({ saveName: "my-deploy" });

    const newDeploySuccess = events.find(
      (e) => e.step === "createNewDeployment" && e.status === "success",
    );
    expect(newDeploySuccess).toBeDefined();
    expect(newDeploySuccess!.data).toMatchObject({ saveName: "my-deploy" });
    expect(newDeploySuccess!.data!.contentId).toBeDefined();
  });

  test("redeploy uses createDeployment step (not createNewDeployment)", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({
      onProgress,
      existingContentId: "content-guid-123",
      existingCreatedAt: "2024-06-01T00:00:00Z",
    });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    // Redeploys should NOT have createNewDeployment
    expect(
      events.find((e) => e.step === "createNewDeployment"),
    ).toBeUndefined();
    // But should have updateContent (which maps to publish/createDeployment)
    expect(events.find((e) => e.step === "updateContent")).toBeDefined();
  });

  test("updateContent start carries contentId and saveName", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress, saveName: "staging" });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const updateStart = events.find(
      (e) => e.step === "updateContent" && e.status === "start",
    );
    expect(updateStart).toBeDefined();
    expect(updateStart!.data).toMatchObject({ saveName: "staging" });
    expect(updateStart!.data!.contentId).toBeDefined();
  });

  test("createBundle success carries filename", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const bundleSuccess = events.find(
      (e) => e.step === "createBundle" && e.status === "success",
    );
    expect(bundleSuccess).toBeDefined();
    expect(bundleSuccess!.data).toEqual({ filename: "bundle.tar.gz" });
  });

  test("createBundle log events carry sourceDir and summary data", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const bundleLogs = events.filter(
      (e) => e.step === "createBundle" && e.status === "log",
    );

    const sourceDirLog = bundleLogs.find(
      (e) => e.message === "Creating bundle from source directory",
    );
    expect(sourceDirLog).toBeDefined();
    expect(sourceDirLog!.data?.sourceDir).toBe("/projects/myapp");

    const summaryLog = bundleLogs.find((e) => e.message === "Bundle includes");
    expect(summaryLog).toBeDefined();
    expect(summaryLog!.data?.files).toBe("1");
    expect(summaryLog!.data?.totalBytes).toBe("100");
  });

  test("createBundle step logs to OUTPUT pane via logger", async () => {
    const { logger } = await import("../logging");
    const opts = makeOptions();

    await connectPublish(opts);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Creating bundle from directory source_dir="),
    );
    expect(logger.debug).toHaveBeenCalledWith(
      "Adding file path=app.py size=100",
    );
    expect(logger.info).toHaveBeenCalledWith(
      "Bundle created files=1 total_bytes=100",
    );
  });

  test("deployBundle success carries taskId", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ onProgress });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const deploySuccess = events.find(
      (e) => e.step === "deployBundle" && e.status === "success",
    );
    expect(deploySuccess).toBeDefined();
    expect(deploySuccess!.data).toEqual({ taskId: "task-99" });
  });

  test("validateDeployment start carries url", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({ validate: true });
    const opts = makeOptions({ onProgress, config });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const validateStart = events.find(
      (e) => e.step === "validateDeployment" && e.status === "start",
    );
    expect(validateStart).toBeDefined();
    expect(validateStart!.data!.url).toMatch(/\/content\/.*\//);
  });

  test("per-variable env logging distinguishes secrets from plain vars", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({
      environment: { BASE_URL: "https://api.example.com" },
    });
    const opts = makeOptions({
      onProgress,
      config,
      secrets: { API_KEY: "secret123" },
    });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const envLogs = events.filter(
      (e) => e.step === "setEnvVars" && e.status === "log",
    );
    // Filter to just the per-variable logs (exclude summary and "Done")
    const perVarLogs = envLogs.filter(
      (e) =>
        e.message !== "Setting environment variables" &&
        e.message !== "Done setting environment variables",
    );
    expect(perVarLogs).toHaveLength(2);

    const baseUrlLog = perVarLogs.find((e) => e.data?.name === "BASE_URL");
    expect(baseUrlLog).toBeDefined();
    expect(baseUrlLog!.message).toBe("Setting environment variable");

    const apiKeyLog = perVarLogs.find((e) => e.data?.name === "API_KEY");
    expect(apiKeyLog).toBeDefined();
    expect(apiKeyLog!.message).toBe("Setting secret as environment variable");
  });

  test("emits validateDeployment log events when validate is enabled", async () => {
    const onProgress = vi.fn();
    const config = makeConfig({ validate: true });
    const opts = makeOptions({ onProgress, config });

    await connectPublish(opts);

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const validateLogs = events.filter(
      (e) => e.step === "validateDeployment" && e.status === "log",
    );
    expect(validateLogs).toHaveLength(3);
    expect(validateLogs[0]!.message).toBe("Validating Deployment");
    // Message is just "Testing URL"; displayEventStreamMessage appends data.url
    expect(validateLogs[1]!.message).toBe("Testing URL");
    expect(validateLogs[1]!.data).toEqual({
      url: "/content/content-guid-123/",
    });
    expect(validateLogs[2]!.message).toBe("Done validating deployment");
  });
});

describe("connectPublish — preflight validation", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Restore default — fileExistsAt returns true (file exists)
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);
  });

  test("rejects description longer than 4096 characters", async () => {
    const config = makeConfig({ description: "x".repeat(4097) });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "description cannot be longer than 4096",
    );
  });

  test("accepts description of exactly 4096 characters", async () => {
    const config = makeConfig({ description: "x".repeat(4096) });
    const opts = makeOptions({ config });

    // Should not throw for description
    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("missing requirements file classifies as requirementsFileReadingError", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const onProgress = vi.fn();
    const config = makeConfig({
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config, onProgress });

    await expect(connectPublish(opts)).rejects.toThrow();

    const events = onProgress.mock.calls.map(
      (args: unknown[]) => args[0] as PublishEvent,
    );
    const failure = events.find((e) => e.status === "failure");
    expect(failure).toBeDefined();
    expect(failure!.errCode).toBe("requirementsFileReadingError");
  });

  test("rejects missing requirements file", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);

    const config = makeConfig({
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing dependency file requirements.txt",
    );
  });

  test("rejects requirements file excluded from file patterns", async () => {
    const config = makeConfig({
      files: ["app.py", "static/"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing dependency file requirements.txt",
    );
  });

  test("rejects requirements file when files list is empty", async () => {
    // Empty cfg.Files means the suffix-match loop
    // produces no match, so requirementsIsIncluded stays false.
    const config = makeConfig({
      files: [],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing dependency file requirements.txt",
    );
  });

  test("accepts requirements file when included in patterns", async () => {
    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("skips requirements check when no python config", async () => {
    const config = makeConfig({ python: undefined, type: ContentType.HTML });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });
});

describe("connectPublish — generated requirements from lockfiles", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Default: requirements file does NOT exist on disk
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(false);
  });

  test("succeeds when requirements file missing but lockfile generation works", async () => {
    vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce({
      requirements: ["flask==3.0.2", "urllib3==2.1.0"],
      sourceFile: "uv.lock",
    });

    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("still rejects when requirements file missing and no lockfile source", async () => {
    vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce(null);

    const config = makeConfig({
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing dependency file requirements.txt",
    );
  });

  test("uses generated requirements for deployment record", async () => {
    vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce({
      requirements: ["flask==3.0.2", "urllib3==2.1.0"],
      sourceFile: "uv.lock",
    });

    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    // Check the last writeFile call for the deployment record
    const lastWrite = mockWriteFile.mock.calls.at(-1);
    expect(lastWrite).toBeDefined();
    const tomlContent = lastWrite![1] as string;
    expect(tomlContent).toContain("flask==3.0.2");
    expect(tomlContent).toContain("urllib3==2.1.0");
  });

  test("passes synthetic files to bundler when generating", async () => {
    vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce({
      requirements: ["flask==3.0.2"],
      sourceFile: "uv.lock",
    });

    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    const { createBundle } = await import("../bundler/bundler");
    const bundleCall = vi.mocked(createBundle).mock.calls[0]?.[0];
    expect(bundleCall?.syntheticFiles).toBeDefined();
    expect(
      bundleCall?.syntheticFiles?.get("requirements.txt")?.toString(),
    ).toBe("flask==3.0.2\n");
  });

  test("patches manifest package_file when generating from lockfiles", async () => {
    vi.mocked(generateRequirementsWithSource).mockResolvedValueOnce({
      requirements: ["flask==3.0.2"],
      sourceFile: "uv.lock",
    });

    // When no requirements.txt exists, the interpreter sets packageFile to "".
    // The manifest is built before preflight, so it initially gets package_file: "".
    // After generation, the manifest must be patched so Connect finds the file.
    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);

    const { createBundle } = await import("../bundler/bundler");
    const bundleCall = vi.mocked(createBundle).mock.calls[0]?.[0];
    expect(bundleCall?.manifest?.python?.package_manager?.package_file).toBe(
      "requirements.txt",
    );
  });

  test("does not generate when requirements file exists on disk", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);

    const config = makeConfig({
      files: ["app.py", "requirements.txt"],
      python: {
        version: "3.11.0",
        packageFile: "requirements.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await connectPublish(opts);
    expect(generateRequirementsWithSource).not.toHaveBeenCalled();
  });

  test("does not fall back for non-default package files", async () => {
    const config = makeConfig({
      python: {
        version: "3.11.0",
        packageFile: "requirements-dev.txt",
        packageManager: "pip",
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing dependency file requirements-dev.txt",
    );
    expect(generateRequirementsWithSource).not.toHaveBeenCalled();
  });
});

describe("connectPublish — server settings validation", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockResolvedValue(true);
  });

  // --- API licensing ---

  test("rejects API content when allow-apis is not licensed", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: {
          license: {
            "allow-apis": false,
            "current-user-execution": true,
            "enable-launcher": true,
            "oauth-integrations": true,
          },
        } as AllSettings["general"],
      }),
    );

    const config = makeConfig({ type: ContentType.PYTHON_FASTAPI });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "API deployment is not licensed",
    );
  });

  test("accepts API content when allow-apis is licensed", async () => {
    const config = makeConfig({ type: ContentType.PYTHON_FASTAPI });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("rejects R Plumber API when allow-apis is not licensed", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: {
          license: {
            "allow-apis": false,
            "current-user-execution": true,
            "enable-launcher": true,
            "oauth-integrations": true,
          },
        } as AllSettings["general"],
      }),
    );

    const config = makeConfig({
      type: ContentType.R_PLUMBER,
      python: undefined,
      r: { version: "4.3.1", packageFile: "renv.lock", packageManager: "renv" },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "API deployment is not licensed",
    );
  });

  // --- Node.js version constraint log ---

  test("logs Node.js version constraint from engines.node", async () => {
    const { readFile } = await import("node:fs/promises");
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ engines: { node: ">=22.18.0" } }),
    );

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, onProgress });

    await connectPublish(opts);

    const logMessages = onProgress.mock.calls
      .map((args) => args[0] as PublishEvent)
      .filter((e) => e.status === "log" && typeof e.message === "string")
      .map((e) => e.message as string);

    expect(logMessages).toContain("Node.js version constraint >=22.18.0");
  });

  test("logs Node.js version constraint (any) when engines.node absent", async () => {
    const { readFile } = await import("node:fs/promises");
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ name: "x", version: "0.0.0" }),
    );

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, onProgress });

    await connectPublish(opts);

    const logMessages = onProgress.mock.calls
      .map((args) => args[0] as PublishEvent)
      .filter((e) => e.status === "log" && typeof e.message === "string")
      .map((e) => e.message as string);

    expect(logMessages).toContain("Node.js version constraint (any)");
  });

  test("logs (any) when package.json is malformed (no throw)", async () => {
    const { readFile } = await import("node:fs/promises");
    vi.mocked(readFile).mockResolvedValue("not { valid json");

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
    });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, onProgress });

    await expect(connectPublish(opts)).resolves.toBeDefined();

    const logMessages = onProgress.mock.calls
      .map((args) => args[0] as PublishEvent)
      .filter((e) => e.status === "log" && typeof e.message === "string")
      .map((e) => e.message as string);

    expect(logMessages).toContain("Node.js version constraint (any)");
  });

  test("does not log Node.js version constraint for non-NODEJS types", async () => {
    const config = makeConfig({ type: ContentType.PYTHON_SHINY });
    const onProgress = vi.fn();
    const opts = makeOptions({ config, onProgress });

    await connectPublish(opts);

    const logMessages = onProgress.mock.calls
      .map((args) => args[0] as PublishEvent)
      .filter((e) => e.status === "log" && typeof e.message === "string")
      .map((e) => e.message as string);

    expect(
      logMessages.some((m) => m.startsWith("Node.js version constraint")),
    ).toBe(false);
  });

  // --- Node.js licensing/configuration ---

  test("rejects Node.js content when nodejs.enabled is false", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        nodejs: {
          installations: [],
          enabled: false,
          status: {
            enabled: false,
            licensed: false,
            available: false,
            usable: false,
          },
        },
      }),
    );

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Node.js content is not enabled or licensed on this Connect server",
    );
  });

  test("accepts Node.js content when nodejs.enabled is true", async () => {
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("does not block Python content when nodejs.enabled is false", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        nodejs: {
          installations: [],
          enabled: false,
          status: {
            enabled: false,
            licensed: false,
            available: false,
            usable: false,
          },
        },
      }),
    );

    const config = makeConfig({ type: ContentType.PYTHON_SHINY });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  // --- Node.js preflight package-file validation ---

  test("nodejs preflight accepts package.json + package-lock.json present and in files", async () => {
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("nodejs preflight rejects when package.json missing on disk", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockImplementation((p: string) => {
      return Promise.resolve(!p.endsWith("package.json"));
    });

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing package.json — file not found in the project directory. Run `npm init` to create one.",
    );
  });

  test("nodejs preflight rejects when package-lock.json missing on disk with npm install hint", async () => {
    const { fileExistsAt } = await import("../utils/fsUtils");
    vi.mocked(fileExistsAt).mockImplementation((p: string) => {
      return Promise.resolve(!p.endsWith("package-lock.json"));
    });

    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing package-lock.json — file not found in the project directory. Connect installs Node.js dependencies with npm. Run `npm install` to generate it.",
    );
  });

  test("nodejs preflight rejects when package.json on disk but absent from files", async () => {
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package-lock.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing package.json — file is not included in the deployment configuration. Add it to the `files` list in your configuration.",
    );
  });

  test("nodejs preflight rejects when package-lock.json on disk but absent from files", async () => {
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: ["index.js", "package.json"],
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing package-lock.json — file is not included in the deployment configuration. Add it to the `files` list in your configuration.",
    );

    // Confirm the not-in-files failure does NOT include the
    // missing-on-disk hint (Run `npm install`).
    await expect(connectPublish(opts)).rejects.not.toThrow(/Run `npm install`/);
  });

  test("nodejs preflight rejects when files is undefined", async () => {
    const config = makeConfig({
      type: ContentType.NODEJS,
      python: undefined,
      files: undefined,
      entrypoint: "index.js",
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Missing package.json — file is not included in the deployment configuration. Add it to the `files` list in your configuration.",
    );
  });

  test("nodejs preflight skipped for non-NODEJS content types", async () => {
    // Default config is python-shiny with no package.json in files.
    // Confirm preflight does not fail looking for Node.js files.
    const config = makeConfig({ type: ContentType.PYTHON_SHINY });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  // --- RACU (run_as_current_user) ---

  test("rejects RACU when not licensed", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: {
          license: {
            "allow-apis": true,
            "current-user-execution": false,
            "enable-launcher": true,
            "oauth-integrations": true,
          },
        } as AllSettings["general"],
      }),
    );

    const config = makeConfig({
      connect: { access: { runAsCurrentUser: true } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "run_as_current_user is not licensed",
    );
  });

  test("rejects RACU when not configured on server", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        application: {
          access_types: [],
          run_as: "",
          run_as_group: "",
          run_as_current_user: false,
        },
      }),
    );

    const config = makeConfig({
      connect: { access: { runAsCurrentUser: true } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "run_as_current_user is not configured",
    );
  });

  test("rejects RACU when user is not admin", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        user: { user_role: "publisher" } as AllSettings["user"],
      }),
    );

    const config = makeConfig({
      connect: { access: { runAsCurrentUser: true } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "run_as_current_user requires administrator privileges",
    );
  });

  test("rejects RACU for non-app content types", async () => {
    const config = makeConfig({
      type: ContentType.PYTHON_FASTAPI,
      connect: { access: { runAsCurrentUser: true } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "run_as_current_user can only be used with application types",
    );
  });

  test("accepts RACU for app content with admin + licensed + configured", async () => {
    const config = makeConfig({
      type: ContentType.PYTHON_SHINY,
      connect: { access: { runAsCurrentUser: true } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("rejects run_as when user is not admin", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        user: { user_role: "publisher" } as AllSettings["user"],
      }),
    );

    const config = makeConfig({
      connect: { access: { runAs: "rstudio" } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "run_as requires administrator privileges",
    );
  });

  // --- Runtime settings ---

  test("rejects runtime settings for static content", async () => {
    const config = makeConfig({
      type: ContentType.HTML,
      python: undefined,
      connect: { runtime: { maxProcesses: 5 } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Runtime settings cannot be applied to static content",
    );
  });

  test("rejects max_processes exceeding server limit", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        scheduler: { max_processes_limit: 5 } as AllSettings["scheduler"],
      }),
    );

    const config = makeConfig({
      connect: { runtime: { maxProcesses: 10 } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "max_processes value of 10 is higher than configured maximum of 5",
    );
  });

  test("rejects min_processes exceeding max_processes", async () => {
    const config = makeConfig({
      connect: { runtime: { minProcesses: 5, maxProcesses: 2 } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "min_processes value of 5 is higher than max_processes value of 2",
    );
  });

  test("accepts runtime settings within limits", async () => {
    const config = makeConfig({
      connect: { runtime: { minProcesses: 1, maxProcesses: 5 } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  // --- Kubernetes ---

  test("rejects kubernetes config when not licensed", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: {
          license: {
            "allow-apis": true,
            "current-user-execution": true,
            "enable-launcher": false,
            "oauth-integrations": true,
          },
        } as AllSettings["general"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { cpuRequest: 1 } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Kubernetes is not licensed",
    );
  });

  test("rejects kubernetes config when execution type is not Kubernetes", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: { execution_type: "Local" } as AllSettings["general"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { cpuRequest: 1 } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Kubernetes is not configured",
    );
  });

  test("rejects default_image_name when image selection not enabled", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        general: {
          default_image_selection_enabled: false,
        } as AllSettings["general"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { defaultImageName: "my-image:latest" } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "Default image selection is not enabled",
    );
  });

  test("rejects service_account_name when user is not admin", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        user: { user_role: "publisher" } as AllSettings["user"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { serviceAccountName: "my-svc" } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "service_account_name requires administrator privileges",
    );
  });

  test("rejects cpu_request exceeding server maximum", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        scheduler: { max_cpu_request: 4 } as AllSettings["scheduler"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { cpuRequest: 10 } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "cpu_request value of 10 is higher than configured maximum of 4",
    );
  });

  test("rejects memory_request exceeding memory_limit", async () => {
    const config = makeConfig({
      connect: { kubernetes: { memoryRequest: 4096, memoryLimit: 2048 } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "memory_request value of 4096 is higher than memory_limit value of 2048",
    );
  });

  test("rejects negative resource values", async () => {
    const config = makeConfig({
      connect: { kubernetes: { cpuRequest: -1 } },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "cpu_request value cannot be less than 0",
    );
  });

  test("rejects negative resource values even when server max is 0 (unlimited)", async () => {
    const api = makeMockApi();
    vi.mocked(api.getSettings).mockResolvedValue(
      makeSettings({
        scheduler: { max_cpu_request: 0 } as AllSettings["scheduler"],
      }),
    );

    const config = makeConfig({
      connect: { kubernetes: { cpuRequest: -1 } },
    });
    const opts = makeOptions({ api, config });

    await expect(connectPublish(opts)).rejects.toThrow(
      "cpu_request value cannot be less than 0",
    );
  });

  test("accepts kubernetes config within all limits", async () => {
    const config = makeConfig({
      connect: {
        kubernetes: {
          cpuRequest: 1,
          cpuLimit: 4,
          memoryRequest: 512,
          memoryLimit: 2048,
        },
      },
    });
    const opts = makeOptions({ config });

    await expect(connectPublish(opts)).resolves.toBeDefined();
  });

  test("skips settings checks when no connect config", async () => {
    const config = makeConfig({ connect: undefined });
    const opts = makeOptions({ config });

    // Should pass — no connect config means no RACU/runtime/k8s checks
    await expect(connectPublish(opts)).resolves.toBeDefined();
  });
});

describe("connectPublish — cancellation", () => {
  test("throws CanceledError when signal is already aborted", async () => {
    const opts = makeOptions({ signal: AbortSignal.abort() });
    await expect(connectPublish(opts)).rejects.toThrow(CanceledError);
  });

  test("throws CanceledError when aborted between steps", async () => {
    const controller = new AbortController();
    const api = makeMockApi();

    // Abort after testAuthentication returns (between preflight and next step)
    vi.mocked(api.testAuthentication).mockImplementation(() => {
      controller.abort();
      return Promise.resolve({ user: TEST_USER, error: null });
    });

    const opts = makeOptions({ api, signal: controller.signal });
    await expect(connectPublish(opts)).rejects.toThrow(CanceledError);

    // Should not have proceeded to createDeployment/updateDeployment
    expect(api.createDeployment).not.toHaveBeenCalled();
    expect(api.updateDeployment).not.toHaveBeenCalled();
  });

  test("writes dismissedAt to deployment record on cancellation", async () => {
    const opts = makeOptions({ signal: AbortSignal.abort() });

    try {
      await connectPublish(opts);
    } catch {
      // expected
    }

    // The last writeFile call should contain dismissed_at
    const lastWriteCall = mockWriteFile.mock.calls.at(-1);
    expect(lastWriteCall).toBeDefined();
    const content = lastWriteCall![1] as string;
    expect(content).toContain("dismissed_at");
  });

  test("does not write deploymentError on cancellation", async () => {
    const opts = makeOptions({ signal: AbortSignal.abort() });

    try {
      await connectPublish(opts);
    } catch {
      // expected
    }

    const lastWriteCall = mockWriteFile.mock.calls.at(-1);
    const content = lastWriteCall![1] as string;
    expect(content).not.toContain("deployment_error");
  });

  test("emits no failure event on cancellation (handled by caller)", async () => {
    const onProgress = vi.fn();
    const opts = makeOptions({ signal: AbortSignal.abort(), onProgress });

    try {
      await connectPublish(opts);
    } catch {
      // expected
    }

    const failureEvents = onProgress.mock.calls
      .map((args: unknown[]) => args[0] as PublishEvent)
      .filter((e) => e.status === "failure");
    expect(failureEvents).toHaveLength(0);
  });

  test("normalizes in-flight abort errors to CanceledError", async () => {
    const controller = new AbortController();
    const api = makeMockApi();

    // Simulate abort during uploadBundle (in-flight HTTP request)
    vi.mocked(api.uploadBundle).mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error("canceled"));
    });

    const opts = makeOptions({ api, signal: controller.signal });
    await expect(connectPublish(opts)).rejects.toThrow(CanceledError);

    // Should write dismissedAt, not deploymentError
    const lastWriteCall = mockWriteFile.mock.calls.at(-1);
    const content = lastWriteCall![1] as string;
    expect(content).toContain("dismissed_at");
    expect(content).not.toContain("deployment_error");
  });
});
