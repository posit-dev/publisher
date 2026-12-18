// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import tar from "tar-stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mockContentDetails = vi.fn();
const mockDownloadBundle = vi.fn();
vi.mock("@posit-dev/connect-api", () => ({
  ConnectAPI: class {
    contentDetails = mockContentDetails;
    downloadBundle = mockDownloadBundle;
  },
  ContentID: (id: string) => id,
  BundleID: (id: string) => id,
}));

vi.mock("src/logging");
vi.mock("src/credentials/service", () => ({
  connectAPIOptionsFromCredential: vi.fn().mockResolvedValue({}),
}));

vi.mock("vscode", () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
    from: (c: object) => c,
  },
  commands: { executeCommand: vi.fn() },
  window: {
    showErrorMessage: vi.fn(),
    showInputBox: vi.fn(),
    withProgress: vi.fn((_options, task) => task()),
  },
  ProgressLocation: { Notification: 15 },
  workspace: {
    getConfiguration: () => ({ get: () => true }),
    isTrusted: true,
    workspaceFolders: undefined as unknown,
  },
  extensions: { getExtension: vi.fn() },
}));

import { ProgressLocation, commands, window, workspace } from "vscode";
import { Commands } from "./constants";
import { isConfigurationError } from "./api/types/configurations";
import { manifestFromConfig } from "./bundler/manifestFromConfig";
import { handleConnectUri, openConnectContentWorkspace } from "./open_connect";
import { PublisherState } from "./state";
import { loadAllConfigurations } from "./toml";

const GUID = "abc-123";
const SERVER = "https://connect.example.com";
const MANIFEST = JSON.stringify({
  version: 1,
  metadata: { appmode: "python-shiny", entrypoint: "app.py" },
  python: { version: "3.12", package_manager: null },
  files: { "app.py": { checksum: "x" }, "requirements.txt": { checksum: "y" } },
});

const HTML_CONFIG = `"$schema" = "https://cdn.posit.co/publisher/schemas/posit-publishing-schema-v3.json"\ntype = "html"\nentrypoint = "index.html"\n`;

const recordToml = (server: string, id?: string, bundleId?: string) =>
  `"$schema" = "https://cdn.posit.co/publisher/schemas/posit-publishing-record-schema-v3.json"\nserver_url = "${server}"\n${id ? `id = "${id}"\n` : ""}${bundleId ? `bundle_id = "${bundleId}"\n` : ""}configuration_name = "mine"\n`;

async function makeBundle(
  files: Record<string, string | { content: string; mode: number }>,
  gzip = true,
): Promise<Uint8Array> {
  const pack = tar.pack();
  for (const [name, file] of Object.entries(files)) {
    if (typeof file === "string") {
      pack.entry({ name }, file);
    } else {
      pack.entry({ name, mode: file.mode }, file.content);
    }
  }
  pack.entry({ name: "link", type: "symlink", linkname: "/etc/passwd" });
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return new Uint8Array(gzip ? gzipSync(bytes) : bytes);
}

const connectUri = (server = SERVER, content = GUID) =>
  ({
    path: "/connect",
    query: `server=${encodeURIComponent(server)}&content=${content}`,
    toString: () => "vscode://posit.publisher/connect",
  }) as never;

describe("handleConnectUri", () => {
  let storageDir: string;
  let credentials: object[];
  let refreshCredentials: ReturnType<typeof vi.fn>;

  const open = (uri = connectUri()) => {
    const state = {
      credentials,
      credentialsService: {},
      refreshCredentials,
    } as unknown as PublisherState;
    return handleConnectUri(uri, storageDir, Promise.resolve(state));
  };
  const folder = (server = "connect_example_com", bundleId = "7") =>
    path.join(storageDir, server, `${GUID}__${bundleId}`);
  const publishDir = (dir: string) => path.join(dir, ".posit", "publish");
  const tomlFiles = (dir: string) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith(".toml"))
      : [];

  beforeEach(async () => {
    vi.clearAllMocks();
    refreshCredentials = vi.fn();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "open connect test "));
    credentials = [{ url: SERVER, name: "cred", serverType: "connect" }];
    mockContentDetails.mockResolvedValue({
      data: { guid: GUID, bundle_id: "7", title: "My App", name: "my-app" },
    });
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": MANIFEST,
        "app.py": "print(1)",
        "requirements.txt": "flask",
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  test("first open extracts the bundle, creates config and record that update the content, and opens the folder", async () => {
    await open();

    const dir = folder();
    expect(fs.readFileSync(path.join(dir, "app.py"), "utf-8")).toBe("print(1)");
    expect(fs.existsSync(path.join(dir, "link"))).toBe(false);

    const [configFile, ...otherConfigs] = tomlFiles(publishDir(dir));
    expect(otherConfigs).toEqual([]);
    const config = fs.readFileSync(
      path.join(publishDir(dir), configFile!),
      "utf-8",
    );
    expect(config).toContain('type = "python-shiny"');
    expect(config).toContain('entrypoint = "app.py"');
    expect(config).toContain('title = "My App"');

    const deployments = path.join(publishDir(dir), "deployments");
    const [recordFile, ...otherRecords] = tomlFiles(deployments);
    expect(otherRecords).toEqual([]);
    const record = fs.readFileSync(
      path.join(deployments, recordFile!),
      "utf-8",
    );
    expect(record).toContain(`id = "${GUID}"`);
    expect(record).toContain(`server_url = "${SERVER}"`);
    expect(record).toContain(
      `configuration_name = "${configFile!.replace(".toml", "")}"`,
    );

    // The generated .posit files travel with the project's files.
    const [loaded] = await loadAllConfigurations(".", dir);
    if (!loaded || isConfigurationError(loaded)) {
      throw new Error("expected a valid generated configuration");
    }
    expect(loaded.configuration.files).toHaveLength(4);
    expect(loaded.configuration.files).toEqual(
      expect.arrayContaining([
        "/app.py",
        "/requirements.txt",
        `/.posit/publish/${configFile}`,
        `/.posit/publish/deployments/${recordFile}`,
      ]),
    );

    expect(
      fs.readdirSync(path.join(storageDir, "connect_example_com")),
    ).toEqual([`${GUID}__7`]);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: dir },
      { forceReuseWindow: true, forceNewWindow: false },
    );
    expect(window.withProgress).toHaveBeenCalledWith(
      { location: ProgressLocation.Notification, title: expect.any(String) },
      expect.any(Function),
    );
  });

  test("reopening an existing folder keeps local edits and does not download", async () => {
    await open();
    vi.mocked(window.withProgress).mockClear();
    fs.writeFileSync(path.join(folder(), "app.py"), "edited");
    mockDownloadBundle.mockClear();

    await open();

    expect(mockDownloadBundle).not.toHaveBeenCalled();
    expect(window.withProgress).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(folder(), "app.py"), "utf-8")).toBe(
      "edited",
    );
    expect(commands.executeCommand).toHaveBeenCalledTimes(2);
  });

  describe("a folder of an older bundle of the content", () => {
    const older = (recordBundleId: string) => {
      const dir = folder("connect_example_com", "1");
      const deployments = path.join(publishDir(dir), "deployments");
      fs.mkdirSync(deployments, { recursive: true });
      fs.writeFileSync(
        path.join(deployments, "mine.toml"),
        recordToml(SERVER, GUID, recordBundleId),
      );
      fs.writeFileSync(path.join(dir, "scratch.txt"), "local");
      mockContentDetails.mockResolvedValue({
        data: { guid: GUID, bundle_id: "2", title: "t", name: "n" },
      });
      return dir;
    };

    test("whose record produced the active bundle is renamed to it and opened without downloading", async () => {
      const dir = older("2");

      await open();

      expect(fs.existsSync(dir)).toBe(false);
      expect(
        fs.readFileSync(
          path.join(folder(undefined, "2"), "scratch.txt"),
          "utf-8",
        ),
      ).toBe("local");
      expect(mockDownloadBundle).not.toHaveBeenCalled();
      expect(commands.executeCommand).toHaveBeenCalledWith(
        "vscode.openFolder",
        { fsPath: folder(undefined, "2") },
        { forceReuseWindow: true, forceNewWindow: false },
      );
    });

    test("whose record did not produce the active bundle is left alone and the bundle is downloaded", async () => {
      const dir = older("1");

      await open();

      expect(fs.existsSync(path.join(dir, "scratch.txt"))).toBe(true);
      expect(mockDownloadBundle).toHaveBeenCalledOnce();
      expect(fs.existsSync(path.join(folder(undefined, "2"), "app.py"))).toBe(
        true,
      );
      expect(
        fs.existsSync(path.join(folder(undefined, "2"), "scratch.txt")),
      ).toBe(false);
    });
  });

  test("concurrent first opens of the same content both open the one folder and leave no staging folder", async () => {
    await Promise.all([open(), open()]);

    expect(
      fs.readdirSync(path.join(storageDir, "connect_example_com")),
    ).toEqual([`${GUID}__7`]);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    expect(commands.executeCommand).toHaveBeenCalledTimes(2);
    expect(commands.executeCommand).toHaveBeenLastCalledWith(
      "vscode.openFolder",
      { fsPath: folder() },
      { forceReuseWindow: true, forceNewWindow: false },
    );
  });

  test("a GUID typed in another case than Connect's keeps the bundled record and the server's folder name", async () => {
    const matching = recordToml(SERVER, GUID);
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": MANIFEST,
        ".posit/publish/mine.toml": HTML_CONFIG,
        ".posit/publish/deployments/theirs.toml": matching,
      }),
    );

    await open(connectUri(SERVER, GUID.toUpperCase()));

    const dir = folder();
    expect(tomlFiles(path.join(publishDir(dir), "deployments"))).toEqual([
      "theirs.toml",
    ]);
    expect(
      fs.readFileSync(
        path.join(publishDir(dir), "deployments", "theirs.toml"),
        "utf-8",
      ),
    ).toBe(matching);
    expect(
      fs.readdirSync(path.join(storageDir, "connect_example_com")),
    ).toEqual([`${GUID}__7`]);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: dir },
      { forceReuseWindow: true, forceNewWindow: false },
    );
  });

  test("a bundle's single config and matching record are used untouched, other records are dropped", async () => {
    const matching = recordToml(`${SERVER}/`, GUID);
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": MANIFEST,
        "index.html": "hi",
        ".posit/publish/mine.toml": HTML_CONFIG,
        ".posit/publish/deployments/theirs.toml": matching,
        ".posit/publish/deployments/other.toml": recordToml(
          "https://other.example.com",
          GUID,
        ),
      }),
    );

    await open();

    const dir = folder();
    expect(tomlFiles(publishDir(dir))).toEqual(["mine.toml"]);
    expect(tomlFiles(path.join(publishDir(dir), "deployments"))).toEqual([
      "theirs.toml",
    ]);
    expect(
      fs.readFileSync(
        path.join(publishDir(dir), "deployments", "theirs.toml"),
        "utf-8",
      ),
    ).toBe(matching);
    expect(
      fs.readFileSync(path.join(publishDir(dir), "mine.toml"), "utf-8"),
    ).toBe(HTML_CONFIG);
  });

  test.each([
    ["without an id", recordToml(SERVER)],
    ["for another server", recordToml("https://other.example.com", GUID)],
  ])(
    "a bundled record %s is replaced by one using the bundle's only config",
    async (_, bundledRecord) => {
      mockDownloadBundle.mockResolvedValue(
        await makeBundle({
          "manifest.json": MANIFEST,
          ".posit/publish/mine.toml": HTML_CONFIG,
          ".posit/publish/deployments/old.toml": bundledRecord,
        }),
      );

      await open();

      const dir = folder();
      expect(tomlFiles(publishDir(dir))).toEqual(["mine.toml"]);
      const deployments = path.join(publishDir(dir), "deployments");
      const [created, ...rest] = tomlFiles(deployments);
      expect(rest).toEqual([]);
      expect(created).not.toBe("old.toml");
      const record = fs.readFileSync(path.join(deployments, created!), "utf-8");
      expect(record).toContain(`id = "${GUID}"`);
      expect(record).toContain(`server_url = "${SERVER}"`);
      expect(record).toContain('configuration_name = "mine"');

      const [mine] = await loadAllConfigurations(".", dir);
      if (!mine || isConfigurationError(mine)) {
        throw new Error("expected a valid bundled configuration");
      }
      expect(mine.configuration.files).toContain(
        `/.posit/publish/deployments/${created}`,
      );
    },
  );

  test("with several bundled configs, a config is generated from the manifest and the record points at it", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": MANIFEST,
        ".posit/publish/a.toml": HTML_CONFIG,
        ".posit/publish/b.toml": HTML_CONFIG,
      }),
    );

    await open();

    const dir = folder();
    const [generated, ...rest] = tomlFiles(publishDir(dir)).filter(
      (f) => f !== "a.toml" && f !== "b.toml",
    );
    expect(rest).toEqual([]);
    expect(generated).toBeDefined();
    expect(
      fs.readFileSync(path.join(publishDir(dir), generated!), "utf-8"),
    ).toContain('type = "python-shiny"');
    const deployments = path.join(publishDir(dir), "deployments");
    const [recordFile, ...otherRecords] = tomlFiles(deployments);
    expect(otherRecords).toEqual([]);
    expect(
      fs.readFileSync(path.join(deployments, recordFile!), "utf-8"),
    ).toContain(`configuration_name = "${generated!.replace(".toml", "")}"`);
  });

  test("the generated config redeploys the manifest's settings unchanged", async () => {
    const manifest = {
      version: 1,
      platform: "4.3.2",
      metadata: {
        appmode: "rmd-static",
        primary_rmd: "report.Rmd",
        entrypoint: "report.Rmd",
        has_parameters: true,
      },
      python: {
        version: "3.11.4",
        package_manager: { name: "pip", package_file: "deps.txt" },
      },
      quarto: { version: "1.4.550", engines: ["jupyter", "knitr"] },
      jupyter: { hide_all_input: true, hide_tagged_input: true },
      environment: {
        image: "",
        prebuilt: false,
        python: { requires: ">=3.9" },
        r: { requires: ">=4.1" },
      },
      packages: {},
      files: { "report.Rmd": { checksum: "x" } },
      integration_requests: [
        {
          guid: "g-1",
          name: "warehouse",
          description: "d",
          auth_type: "viewer",
          type: "snowflake",
          config: { account: "acme" },
        },
      ],
    };
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({ "manifest.json": JSON.stringify(manifest) }),
    );

    await open();

    const [config] = await loadAllConfigurations(".", folder());
    if (!config || isConfigurationError(config)) {
      throw new Error("expected a valid generated configuration");
    }
    const regenerated = manifestFromConfig(config.configuration);
    // Exact match: "auto" must not regenerate as pip with allow_uv = false.
    expect(regenerated.python).toEqual(manifest.python);
    expect(regenerated).toMatchObject({
      platform: manifest.platform,
      metadata: manifest.metadata,
      quarto: manifest.quarto,
      jupyter: manifest.jupyter,
      environment: manifest.environment,
      integration_requests: manifest.integration_requests,
    });
  });

  test("a manifest from another tool without a files section uses the bundle's files", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": JSON.stringify({
          version: 1,
          metadata: {
            appmode: "quarto-static",
            content_category: "site",
            primary_rmd: "index.qmd",
            primary_html: null,
          },
          quarto: { version: "1.12.3", engines: ["markdown", "jupyter"] },
          packages: null,
          python: {
            version: "3.13.18",
            package_manager: { name: "pip", package_file: "requirements.txt" },
          },
          environment: { python: { requires: "~=3.13.0" } },
        }),
        "_quarto.yml": "project: {type: website}",
        "index.qmd": "# Home",
        "posts/welcome/index.qmd": "# Welcome",
        "posts/welcome/thumbnail.jpg": "jpg",
        "requirements.txt": "quarto",
      }),
    );

    await open();

    const [config] = await loadAllConfigurations(".", folder());
    if (!config || isConfigurationError(config)) {
      throw new Error("expected a valid generated configuration");
    }
    expect(config.configuration.entrypoint).toBe("index.qmd");
    expect(config.configuration.files).toHaveLength(7);
    expect(config.configuration.files).toEqual(
      expect.arrayContaining([
        "/_quarto.yml",
        "/index.qmd",
        "/posts/welcome/index.qmd",
        "/posts/welcome/thumbnail.jpg",
        "/requirements.txt",
        `/.posit/publish/${path.basename(config.configurationPath)}`,
        expect.stringMatching(/^\/\.posit\/publish\/deployments\/.+\.toml$/),
      ]),
    );
  });

  test("unknown app modes still produce a valid config", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": JSON.stringify({
          version: 1,
          metadata: { appmode: "tensorflow-saved-model" },
        }),
        "model.pb": "x",
      }),
    );

    await open();

    const [configFile] = tomlFiles(publishDir(folder()));
    expect(
      fs.readFileSync(path.join(publishDir(folder()), configFile!), "utf-8"),
    ).toContain('type = "unknown"');
  });

  test.each([
    ["http://localhost:3939", "localhost_3939"],
    ["https://connect.example.com", "connect_example_com"],
    ["https://例子.中国", "xn--fsqu00a_xn--fiqs8s"],
  ])("server %s is stored under %s", async (server, dirName) => {
    credentials = [{ url: server, name: "cred", serverType: "connect" }];

    await open(connectUri(server));

    expect(fs.existsSync(folder(dirName))).toBe(true);
  });

  test("tar entries cannot write outside the project folder", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({
        "manifest.json": MANIFEST,
        "../escaped.txt": "x",
        "/abs.txt": "x",
        "sub\\..\\..\\back.txt": "x",
      }),
    );

    await open();

    expect(fs.existsSync(path.join(storageDir, "escaped.txt"))).toBe(false);
    expect(fs.existsSync(path.join(folder(), "escaped.txt"))).toBe(true);
    expect(fs.existsSync(path.join(folder(), "abs.txt"))).toBe(true);
    expect(fs.existsSync(path.join(folder(), "sub", "back.txt"))).toBe(true);
  });

  test.each([".vscode", ".VSCode"])(
    "a bundled %s folder is not extracted nor listed in the config",
    async (dir) => {
      mockDownloadBundle.mockResolvedValue(
        await makeBundle({
          "manifest.json": MANIFEST,
          "app.py": "print(1)",
          [`${dir}/tasks.json`]: "{}",
        }),
      );

      await open();

      expect(fs.existsSync(path.join(folder(), dir))).toBe(false);
      const [config] = await loadAllConfigurations(".", folder());
      if (!config || isConfigurationError(config)) {
        throw new Error("expected a valid generated configuration");
      }
      expect(config.configuration.files).toContain("/app.py");
      expect(config.configuration.files).not.toContain(`/${dir}/tasks.json`);
    },
  );

  test.skipIf(process.platform === "win32")(
    "bundled files keep their executable bit",
    async () => {
      mockDownloadBundle.mockResolvedValue(
        await makeBundle({
          "manifest.json": MANIFEST,
          "run.sh": { content: "#!/bin/sh", mode: 0o755 },
          "app.py": { content: "print(1)", mode: 0o644 },
        }),
      );

      await open();

      expect(fs.statSync(path.join(folder(), "run.sh")).mode & 0o111).not.toBe(
        0,
      );
      expect(fs.statSync(path.join(folder(), "app.py")).mode & 0o111).toBe(0);
    },
  );

  test("a bundle id that is not a safe path segment is rejected before touching disk", async () => {
    mockContentDetails.mockResolvedValue({
      data: { guid: GUID, bundle_id: "../../evil", title: "t", name: "n" },
    });

    await open();

    expect(mockDownloadBundle).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(storageDir, "connect_example_com"))).toBe(
      false,
    );
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("Invalid bundle ID"),
    );
  });

  test("a content GUID that is not a safe path segment is rejected before touching disk", async () => {
    await open(connectUri(SERVER, encodeURIComponent("../../evil")));

    expect(mockContentDetails).not.toHaveBeenCalled();
    expect(fs.readdirSync(storageDir)).toEqual([]);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("Invalid content GUID"),
    );
  });

  test("uncompressed bundles are extracted too", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({ "manifest.json": MANIFEST, "app.py": "raw" }, false),
    );

    await open();

    expect(fs.readFileSync(path.join(folder(), "app.py"), "utf-8")).toBe("raw");
  });

  test("a failed first open leaves no folder behind and reports the error", async () => {
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({ "app.py": "no manifest, so no config can be made" }),
    );

    await open();

    expect(
      fs.readdirSync(path.join(storageDir, "connect_example_com")),
    ).toEqual([]);
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining(`Unable to open Connect content ${GUID}`),
    );
  });

  test("in an untrusted workspace it asks for trust instead of waiting for the extension", async () => {
    (workspace as { isTrusted: boolean }).isTrusted = false;

    try {
      await handleConnectUri(
        connectUri(),
        storageDir,
        new Promise<PublisherState>(() => {}),
      );
    } finally {
      (workspace as { isTrusted: boolean }).isTrusted = true;
    }

    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("Restricted Mode"),
    );
    expect(mockContentDetails).not.toHaveBeenCalled();
  });

  test("asks for credentials when the server has none and stops if still missing", async () => {
    credentials = [];

    await open();

    expect(commands.executeCommand).toHaveBeenCalledWith(
      Commands.HomeView.AddCredential,
      SERVER,
    );
    expect(mockContentDetails).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("No valid credentials"),
    );
  });

  test("continues opening once the user adds the missing credential", async () => {
    credentials = [];
    refreshCredentials
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        credentials.push({ url: SERVER, name: "cred", serverType: "connect" });
      });

    await open();

    expect(commands.executeCommand).toHaveBeenCalledWith(
      Commands.HomeView.AddCredential,
      SERVER,
    );
    expect(fs.existsSync(path.join(folder(), "app.py"))).toBe(true);
    expect(commands.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: folder() },
      { forceReuseWindow: true, forceNewWindow: false },
    );
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    // The progress notification must not overlap the credential prompt.
    expect(
      vi.mocked(commands.executeCommand).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(window.withProgress).mock.invocationCallOrder[0]!);
  });
});

describe("openConnectContentWorkspace", () => {
  let storageDir: string;
  const openWorkspace = (folderUri?: object) => {
    (workspace as { workspaceFolders: unknown }).workspaceFolders = folderUri
      ? [{ uri: folderUri }]
      : [];
    const state = {
      credentials: [
        { url: "http://localhost:3939", name: "local", serverType: "connect" },
        { url: SERVER, name: "cred", serverType: "connect" },
      ],
      credentialsService: {},
      refreshCredentials: vi.fn(),
    } as unknown as PublisherState;
    return openConnectContentWorkspace(storageDir, Promise.resolve(state));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "open connect test "));
    mockContentDetails.mockResolvedValue({
      data: { guid: GUID, bundle_id: "7", title: "My App", name: "my-app" },
    });
    mockDownloadBundle.mockResolvedValue(
      await makeBundle({ "manifest.json": MANIFEST, "app.py": "print(1)" }),
    );
  });

  afterEach(() => {
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  test.each([
    ["https", "connect.example.com", "connect_example_com"],
    ["http", "localhost:3939", "localhost_3939"],
  ])(
    "a connect-content:// %s workspace folder is replaced by the content's local folder",
    async (protocol, host, serverDir) => {
      await openWorkspace({
        scheme: "connect-content",
        authority: `${protocol}@${host}`,
        path: `/${GUID}`,
      });

      expect(mockContentDetails).toHaveBeenCalledWith(GUID);
      expect(commands.executeCommand).toHaveBeenCalledWith(
        "vscode.openFolder",
        { fsPath: path.join(storageDir, serverDir, `${GUID}__7`) },
        { forceReuseWindow: true, forceNewWindow: false },
      );
      expect(window.showErrorMessage).not.toHaveBeenCalled();
    },
  );

  test("a regular file workspace does nothing", async () => {
    await openWorkspace({
      scheme: "file",
      authority: "",
      path: "/home/me/project",
    });

    expect(mockContentDetails).not.toHaveBeenCalled();
    expect(commands.executeCommand).not.toHaveBeenCalled();
  });

  test("an empty window does nothing", async () => {
    await openWorkspace();

    expect(commands.executeCommand).not.toHaveBeenCalled();
  });
});
