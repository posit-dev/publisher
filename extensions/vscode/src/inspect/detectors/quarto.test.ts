// Copyright (C) 2026 by Posit Software, PBC.

import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { QuartoDetector } from "./quarto";
import { ContentType } from "src/api/types/configurations";
import { logger } from "src/logging";

const { mockAccess, mockReadFile, mockReaddir, mockStat } = vi.hoisted(() => ({
  mockAccess: vi.fn(),
  mockReadFile: vi.fn(),
  mockReaddir: vi.fn(),
  mockStat: vi.fn(),
}));

vi.mock("src/logging");

vi.mock("fs/promises", () => ({
  access: mockAccess,
  readFile: mockReadFile,
  readdir: mockReaddir,
  stat: mockStat,
}));

const { mockExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
}));

vi.mock("child_process", () => ({
  execFile: mockExecFile,
}));

vi.mock("util", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    promisify: () => mockExecFile,
  };
});

const { mockResolveQuartoBinary } = vi.hoisted(() => ({
  mockResolveQuartoBinary: vi.fn(),
}));

vi.mock("src/utils/quartoBinary", () => ({
  resolveQuartoBinary: mockResolveQuartoBinary,
}));

beforeEach(() => {
  mockResolveQuartoBinary.mockResolvedValue("quarto");
});

afterEach(() => {
  vi.clearAllMocks();
});

function makeInspectOutput(overrides: Record<string, unknown> = {}): string {
  const base = {
    quarto: { version: "1.4.553" },
    engines: ["markdown"],
    files: {
      input: [],
      configResources: [],
    },
    formats: {
      html: {
        metadata: {},
        pandoc: {},
      },
    },
    ...overrides,
  };
  return JSON.stringify(base);
}

function setupGlobDir(files: string[]) {
  mockReaddir.mockResolvedValue(files);
  mockStat.mockImplementation((filePath: string) => {
    if (filePath.endsWith("_extensions")) {
      return Promise.resolve({ isFile: () => false, isDirectory: () => true });
    }
    return Promise.resolve({ isFile: () => true, isDirectory: () => false });
  });
}

describe("QuartoDetector", () => {
  const detector = new QuartoDetector();

  test("detects markdown doc (no engines needed)", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Just markdown\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "My Document" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.entrypoint).toBe("doc.qmd");
    expect(configs[0]?.title).toBe("My Document");
    expect(configs[0]?.quarto).toEqual({
      version: "1.4.553",
      engines: ["markdown"],
    });
    expect(configs[0]?.python).toBeUndefined();
    expect(configs[0]?.r).toBeUndefined();
    // Should have an HTML alternative
    expect(configs[0]?.alternatives).toHaveLength(1);
    expect(configs[0]?.alternatives?.[0]?.type).toBe(ContentType.HTML);
  });

  test("detects Python project (jupyter engine)", async () => {
    setupGlobDir(["analysis.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent = "```{python}\nimport pandas\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["jupyter"],
      files: { input: ["/project/analysis.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "Python Analysis" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "analysis.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("jupyter");
  });

  test("detects R project (knitr engine)", async () => {
    setupGlobDir(["report.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent = "```{r}\nlibrary(ggplot2)\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["knitr"],
      files: { input: ["/project/report.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "R Report" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "report.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("knitr");
  });

  test("detects R+Python project (both engines)", async () => {
    setupGlobDir(["mixed.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent =
      "```{r}\nlibrary(ggplot2)\n```\n\n```{python}\nimport pandas\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["jupyter", "knitr"],
      files: { input: ["/project/mixed.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "Mixed Report" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "mixed.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("jupyter");
    expect(configs[0]?.quarto?.engines).toContain("knitr");
  });

  test("detects Shiny project", async () => {
    setupGlobDir(["dashboard.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent = "```{r}\nlibrary(shiny)\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["knitr"],
      files: { input: ["/project/dashboard.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "Dashboard", server: "shiny" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "dashboard.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_SHINY);
    // No alternatives for Shiny projects
    expect(configs[0]?.alternatives).toBeUndefined();
  });

  test("detects RevealJS shiny", async () => {
    setupGlobDir(["slides.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent = "```{r}\nlibrary(shiny)\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["knitr"],
      files: { input: ["/project/slides.qmd"], configResources: [] },
      formats: {
        html: { metadata: {}, pandoc: {} },
        revealjs: {
          metadata: { title: "posit::conf(2024)", server: "shiny" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "slides.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_SHINY);
    expect(configs[0]?.title).toBe("posit::conf(2024)");
  });

  test("detects dashboard shiny (format: dashboard)", async () => {
    setupGlobDir(["dashboard.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const qmdContent = "```{r}\nlibrary(shiny)\n```\n";
    mockReadFile.mockResolvedValue(qmdContent);

    const inspectJson = makeInspectOutput({
      engines: ["knitr"],
      files: { input: ["/project/dashboard.qmd"], configResources: [] },
      formats: {
        dashboard: {
          metadata: {
            title: "Diamonds Explorer",
            format: "dashboard",
            server: "shiny",
          },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "dashboard.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_SHINY);
    expect(configs[0]?.title).toBe("Diamonds Explorer");
    expect(configs[0]?.alternatives).toBeUndefined();
  });

  test("website project with output-dir generates static alternative", async () => {
    setupGlobDir(["index.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Home\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/index.qmd"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "My Site" },
          pandoc: {},
        },
      },
      project: {
        config: {
          project: {
            type: "website",
            "output-dir": "_site",
          },
        },
        files: {
          input: ["/project/index.qmd"],
          configResources: [],
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "index.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.alternatives).toHaveLength(1);
    expect(configs[0]?.alternatives?.[0]?.type).toBe(ContentType.HTML);
    expect(configs[0]?.alternatives?.[0]?.files).toContain("/_site");
  });

  test("notebook entrypoint needs Python", async () => {
    setupGlobDir(["report.ipynb"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const inspectJson = makeInspectOutput({
      engines: ["jupyter"],
      files: { input: ["/project/report.ipynb"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "Stock Report" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "report.ipynb");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("jupyter");
  });

  test("fallback when quarto binary missing: .qmd", async () => {
    setupGlobDir(["doc.qmd"]);
    // No _quarto.yml
    mockAccess.mockImplementation((filePath: string) => {
      if (filePath.endsWith("_quarto.yml")) {
        return Promise.reject(new Error("ENOENT"));
      }
      return Promise.reject(new Error("ENOENT"));
    });
    mockReadFile.mockResolvedValue("# Content\n");

    // quarto inspect fails
    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.quarto?.version).toBe("1.7.34");
    expect(configs[0]?.files).toContain("/doc.qmd");
  });

  test("runs the resolved quarto binary (e.g. Positron's bundled one)", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Just markdown\n");
    const bundled =
      "/Applications/Positron.app/Contents/Resources/app/quarto/bin/quarto";
    mockResolveQuartoBinary.mockResolvedValue(bundled);
    mockExecFile.mockResolvedValue({
      stdout: makeInspectOutput({
        files: { input: ["/project/doc.qmd"], configResources: [] },
      }),
    });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(mockExecFile).toHaveBeenCalledWith(
      bundled,
      ["inspect", "/project/doc.qmd"],
      expect.anything(),
    );
    expect(configs[0]?.quarto?.version).toBe("1.4.553");
  });

  test("fallback when quarto binary missing: .qmd with R chunk (#4410)", async () => {
    setupGlobDir(["test-iris.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue(
      '---\ntitle: "Untitled"\nformat: html\n---\n\n```{r}\nlibrary(ggplot2)\n```\n',
    );
    mockExecFile.mockRejectedValue(
      Object.assign(new Error("spawn quarto ENOENT"), { code: "ENOENT" }),
    );

    const configs = await detector.inferType("/project", "test-iris.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.python).toBeUndefined();
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["knitr"],
    });
  });

  test("fallback when quarto binary missing: .qmd with Python chunk (#4410)", async () => {
    setupGlobDir(["analysis.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("```{python}\nimport yaml\n```\n");
    mockExecFile.mockRejectedValue(
      Object.assign(new Error("spawn quarto ENOENT"), { code: "ENOENT" }),
    );

    const configs = await detector.inferType("/project", "analysis.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.r).toBeUndefined();
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["jupyter"],
    });
  });

  test("fallback for a Quarto project scans every .qmd for languages", async () => {
    setupGlobDir(["index.qmd", "analysis.qmd"]);
    mockAccess.mockImplementation((filePath: string) =>
      filePath.endsWith("_quarto.yml")
        ? Promise.resolve()
        : Promise.reject(new Error("ENOENT")),
    );
    mockReadFile.mockImplementation((filePath: string) =>
      Promise.resolve(
        filePath.endsWith("analysis.qmd")
          ? "```{r}\nsummary(cars)\n```\n"
          : "# Home\n",
      ),
    );
    mockExecFile.mockRejectedValue(
      Object.assign(new Error("spawn quarto ENOENT"), { code: "ENOENT" }),
    );

    const configs = await detector.inferType("/project", "_quarto.yml");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto?.engines).toEqual(["knitr"]);
  });

  test("fallback for a Quarto project scans .qmd files in subdirectories", async () => {
    // Paths with a space, keyed by path.normalize so lookups match whatever
    // separator the detector uses on this platform.
    const baseDir = path.join(path.sep, "my project");
    const chaptersDir = path.join(baseDir, "chapters");
    const tree = new Map<string, string[]>([
      [baseDir, ["_quarto.yml", "index.qmd", "chapters", "_site", "renv"]],
      [chaptersDir, ["intro.qmd", "analysis.qmd"]],
      [path.join(baseDir, "_site"), ["stale.qmd"]],
      [path.join(baseDir, "renv"), ["lib.qmd"]],
    ]);
    const analysisPath = path.join(chaptersDir, "analysis.qmd");
    mockReaddir.mockImplementation((dir: string) =>
      Promise.resolve(tree.get(path.normalize(dir)) ?? []),
    );
    mockStat.mockImplementation((filePath: string) => {
      const isDir = tree.has(path.normalize(filePath));
      return Promise.resolve({
        isFile: () => !isDir,
        isDirectory: () => isDir,
      });
    });
    mockAccess.mockImplementation((filePath: string) =>
      filePath.endsWith("_quarto.yml")
        ? Promise.resolve()
        : Promise.reject(new Error("ENOENT")),
    );
    mockReadFile.mockImplementation((filePath: string) => {
      if (path.normalize(filePath) === analysisPath) {
        return Promise.resolve("```{python}\nimport pandas\n```\n");
      }
      if (filePath.endsWith("stale.qmd") || filePath.endsWith("lib.qmd")) {
        return Promise.resolve("```{r}\nsummary(cars)\n```\n");
      }
      return Promise.resolve("# Chapter\n");
    });
    mockExecFile.mockRejectedValue(
      Object.assign(new Error("spawn quarto ENOENT"), { code: "ENOENT" }),
    );

    const configs = await detector.inferType(baseDir, "_quarto.yml");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    // R chunks under skipped dirs (_site, renv) don't count
    expect(configs[0]?.r).toBeUndefined();
    expect(configs[0]?.quarto?.engines).toEqual(["jupyter"]);
  });

  test("fallback when quarto binary missing: .ipynb", async () => {
    setupGlobDir(["notebook.ipynb"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    // quarto inspect fails
    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "notebook.ipynb");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["jupyter"],
    });
  });

  test("fallback when quarto binary missing: .Rmd", async () => {
    setupGlobDir(["report.Rmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    // quarto inspect fails
    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "report.Rmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["knitr"],
    });
  });

  test("fallback when quarto binary missing: .md", async () => {
    setupGlobDir(["notes.md"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "notes.md");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.python).toBeUndefined();
    expect(configs[0]?.r).toBeUndefined();
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["markdown"],
    });
    expect(configs[0]?.files).toContain("/notes.md");
  });

  test("fallback when quarto binary missing: .R with frontmatter", async () => {
    setupGlobDir(["script.R"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue(
      ["#' ---", '#\' title: "My Script"', "#' ---", "", "1 + 1", ""].join(
        "\n",
      ),
    );

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "script.R");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["knitr"],
    });
    expect(configs[0]?.files).toContain("/script.R");
  });

  test("fallback when quarto binary missing: .R without frontmatter", async () => {
    setupGlobDir(["script.R"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("1 + 1\n");

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "script.R");
    expect(configs).toHaveLength(0);
  });

  test("fallback when quarto binary missing: .py with frontmatter", async () => {
    setupGlobDir(["script.py"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue(
      [
        "# %% [markdown]",
        "# ---",
        '# title: "My Script"',
        "# ---",
        "",
        "# %%",
        "1 + 1",
        "",
      ].join("\n"),
    );

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "script.py");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["jupyter"],
    });
    expect(configs[0]?.files).toContain("/script.py");
  });

  test("fallback when quarto binary missing: .py without frontmatter", async () => {
    setupGlobDir(["script.py"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("1 + 1\n");

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "script.py");
    expect(configs).toHaveLength(0);
  });

  test("skips non-quarto entrypoints", async () => {
    const configs = await detector.inferType("/project", "index.html");
    expect(configs).toHaveLength(0);
  });

  test("_quarto.yml as entrypoint", async () => {
    setupGlobDir([]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/index.qmd"], configResources: [] },
      config: {
        project: {
          title: "My Project",
          type: "website",
          "output-dir": "_site",
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "_quarto.yml");
    expect(configs).toHaveLength(1);
    // Entrypoint gets set to "." initially then may be resolved
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.title).toBe("My Project");
  });

  test("_quarto.yml entrypoint inspects the base directory, not the file", async () => {
    setupGlobDir([]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/index.qmd"], configResources: [] },
      formats: { html: { metadata: { title: "Project" }, pandoc: {} } },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    await detector.inferType("/project", "_quarto.yml");

    // quarto inspect should receive the base directory, not _quarto.yml
    expect(mockExecFile).toHaveBeenCalledWith(
      "quarto",
      ["inspect", "/project"],
      expect.objectContaining({ timeout: 30_000 }),
    );
  });

  // Fixtures follow what `quarto inspect` 1.11 prints for a website: for a
  // page, its own engines and fileInformation plus the project's file lists;
  // for the project directory, every page's.
  describe("Quarto project content comes from quarto inspect", () => {
    const projectDir = path.join(path.sep, "quarto site");
    const inProject = (...parts: string[]) => path.join(projectDir, ...parts);
    const indexPath = inProject("index.qmd");
    const rPagePath = inProject("rstuff.qmd");
    const projectFiles = {
      input: [indexPath, rPagePath],
      resources: [] as string[],
      config: [inProject("_quarto.yml")],
      configResources: [] as string[],
    };

    function pageOutput(overrides: Record<string, unknown> = {}): string {
      return JSON.stringify({
        quarto: { version: "1.11.9" },
        engines: ["markdown"],
        formats: { html: { metadata: { title: "Home" }, pandoc: {} } },
        resources: [],
        fileInformation: { [indexPath]: { includeMap: [], metadata: {} } },
        project: {
          dir: projectDir,
          config: { project: { type: "website", "output-dir": "_site" } },
          files: projectFiles,
        },
        ...overrides,
      });
    }

    function projectOutput(overrides: Record<string, unknown> = {}): string {
      return JSON.stringify({
        quarto: { version: "1.11.9" },
        dir: projectDir,
        engines: ["markdown"],
        config: { project: { type: "website", "output-dir": "_site" } },
        files: projectFiles,
        fileInformation: {
          "index.qmd": { includeMap: [], metadata: {} },
          "rstuff.qmd": { includeMap: [], metadata: {} },
        },
        ...overrides,
      });
    }

    // Answers `quarto inspect <path>` from the given outputs, keyed by path
    function mockInspect(outputs: Record<string, string>) {
      mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
        const stdout = outputs[args[1] ?? ""];
        return stdout === undefined
          ? Promise.reject(new Error(`unexpected inspect of ${args[1]}`))
          : Promise.resolve({ stdout });
      });
    }

    function inspectedPaths(): string[] {
      return mockExecFile.mock.calls.map((args) => String(args[1]?.[1]));
    }

    beforeEach(() => {
      setupGlobDir(["index.qmd", "rstuff.qmd", "_quarto.yml"]);
      mockAccess.mockImplementation((filePath: string) =>
        path.basename(filePath) === "_quarto.yml"
          ? Promise.resolve()
          : Promise.reject(new Error("ENOENT")),
      );
      mockReadFile.mockResolvedValue("# Prose\n");
    });

    test("a page as entrypoint gets the engines of the whole project (#3190)", async () => {
      mockInspect({
        [indexPath]: pageOutput(),
        [projectDir]: projectOutput({ engines: ["knitr", "markdown"] }),
      });

      const configs = await detector.inferType(projectDir, "index.qmd");
      expect(configs).toHaveLength(1);
      expect(configs[0]?.entrypoint).toBe("index.qmd");
      expect(configs[0]?.title).toBe("Home");
      expect(configs[0]?.r).toEqual({});
      expect(configs[0]?.python).toBeUndefined();
      expect(configs[0]?.quarto?.engines).toEqual(["knitr", "markdown"]);
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining(["/index.qmd", "/rstuff.qmd", "/_quarto.yml"]),
      );
    });

    test("takes engines from quarto, not from reading the documents", async () => {
      mockReadFile.mockResolvedValue("```{r}\nsummary(mtcars)\n```\n");
      mockInspect({
        [indexPath]: pageOutput(),
        [projectDir]: projectOutput(),
      });

      const configs = await detector.inferType(projectDir, "index.qmd");
      expect(configs[0]?.r).toBeUndefined();
      expect(configs[0]?.python).toBeUndefined();
      expect(configs[0]?.quarto?.engines).toEqual(["markdown"]);
    });

    test("inspects the project once for all of its pages", async () => {
      mockInspect({
        [indexPath]: pageOutput(),
        [rPagePath]: pageOutput({ engines: ["knitr"] }),
        [projectDir]: projectOutput({ engines: ["knitr", "markdown"] }),
      });

      const configs = await detector.inferType(projectDir);
      expect(configs.map((c) => c.entrypoint).sort()).toEqual([
        "index.qmd",
        "rstuff.qmd",
      ]);
      expect(inspectedPaths().filter((p) => p === projectDir)).toHaveLength(1);
    });

    test("a document outside a project is inspected on its own", async () => {
      const docDir = path.join(path.sep, "my docs");
      const docPath = path.join(docDir, "doc.qmd");
      setupGlobDir(["doc.qmd"]);
      mockAccess.mockRejectedValue(new Error("ENOENT"));
      mockInspect({
        [docPath]: JSON.stringify({
          quarto: { version: "1.11.9" },
          engines: ["knitr"],
          resources: [],
          fileInformation: { [docPath]: { includeMap: [], metadata: {} } },
          project: { dir: docDir, files: { input: [] } },
        }),
      });

      const configs = await detector.inferType(docDir, "doc.qmd");
      expect(inspectedPaths()).toEqual([docPath]);
      expect(configs[0]?.r).toEqual({});
    });

    test("includes files pulled in with include shortcodes, resolved from the page (#4536)", async () => {
      // posts/q.qmd includes parts/_sub.qmd, which includes _leaf.qmd and
      // /_shared.qmd; Quarto resolves all of them from posts/
      const postPath = inProject("posts", "q.qmd");
      mockInspect({
        [projectDir]: projectOutput({
          files: { ...projectFiles, input: [indexPath, postPath] },
          fileInformation: {
            "index.qmd": { includeMap: [], metadata: {} },
            [path.join("posts", "q.qmd")]: {
              includeMap: [
                { source: postPath, target: "parts/_sub.qmd" },
                { source: "parts/_sub.qmd", target: "_leaf.qmd" },
                { source: "parts/_sub.qmd", target: "/_shared.qmd" },
              ],
              metadata: {},
            },
          },
        }),
      });

      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files).toEqual(
        expect.arrayContaining([
          "/posts/parts/_sub.qmd",
          "/posts/_leaf.qmd",
          "/_shared.qmd",
        ]),
      );
      expect(files).not.toContain("/posts/parts/_leaf.qmd");
    });

    test("includes files matched by `resources:` in the project and in pages (#4536)", async () => {
      // Quarto expands a page's own `resources:` only when inspecting it
      const postPath = inProject("posts", "page.qmd");
      mockInspect({
        [projectDir]: projectOutput({
          files: {
            ...projectFiles,
            input: [indexPath, postPath],
            resources: [inProject("assets", "a.txt")],
          },
          fileInformation: {
            "index.qmd": { includeMap: [], metadata: {} },
            [path.join("posts", "page.qmd")]: {
              includeMap: [],
              metadata: { resources: ["extra.bin"] },
            },
          },
        }),
        [postPath]: pageOutput({
          resources: [path.join("posts", "extra.bin")],
          fileInformation: {
            [postPath]: {
              includeMap: [],
              metadata: { resources: ["extra.bin"] },
            },
          },
        }),
      });

      const configs = await detector.inferType(projectDir, "_quarto.yml");
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining(["/assets/a.txt", "/posts/extra.bin"]),
      );
    });

    test("skips files outside the project, such as extensions bundled with Quarto (#4537)", async () => {
      const bundledExtension = path.join(
        path.sep,
        "opt",
        "quarto",
        "share",
        "extension-subtrees",
        "julia-engine",
        "_extensions",
        "julia-engine",
        "julia-engine.js",
      );
      mockInspect({
        [projectDir]: projectOutput({
          files: {
            ...projectFiles,
            configResources: [bundledExtension, inProject("styles.css")],
          },
        }),
      });

      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files).toContain("/styles.css");
      expect(files.filter((f) => f.includes(".."))).toEqual([]);
      expect(files.filter((f) => f.includes("julia-engine"))).toEqual([]);
    });

    test("resolves a document's resource_files against the document's directory", async () => {
      mockInspect({
        [projectDir]: projectOutput({
          fileInformation: {
            [path.join("posts", "page.qmd")]: {
              includeMap: [],
              metadata: { resource_files: ["data.csv"] },
            },
          },
        }),
      });

      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files).toContain("/posts/data.csv");
      expect(files).not.toContain("/data.csv");
    });

    test("lists a file once even when quarto reports it more than once", async () => {
      mockInspect({
        [indexPath]: pageOutput(),
        [projectDir]: projectOutput({
          files: { ...projectFiles, resources: [inProject("data", "x.csv")] },
          fileInformation: {
            "index.qmd": {
              includeMap: [],
              metadata: { resource_files: ["data/x.csv"] },
            },
          },
        }),
      });

      const configs = await detector.inferType(projectDir, "index.qmd");
      const files = configs[0]?.files ?? [];
      expect(files.filter((f) => f === "/data/x.csv")).toHaveLength(1);
      expect(files.filter((f) => f === "/index.qmd")).toHaveLength(1);
    });
  });

  test("entrypoint filter works", async () => {
    setupGlobDir(["a.qmd", "b.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/a.qmd"], configResources: [] },
      formats: {
        html: { metadata: { title: "A" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "a.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.entrypoint).toBe("a.qmd");
  });

  test("_extensions directory included when present", async () => {
    setupGlobDir(["doc.qmd"]);
    // _extensions dir exists
    mockStat.mockImplementation((filePath: string) => {
      if (filePath.endsWith("_extensions")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      return Promise.resolve({ isFile: () => true, isDirectory: () => false });
    });
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    // quarto inspect fails, triggering fallback
    mockExecFile.mockRejectedValue(new Error("not found"));

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    // In fallback mode, the config should still be created
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
  });

  test("pre/post render scripts detect Python need", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Just markdown\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      config: {
        project: {
          "pre-render": ["prepare.py"],
          "post-render": [],
        },
      },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.python).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("jupyter");
  });

  test("pre/post render scripts detect R need", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Just markdown\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      config: {
        project: {
          "pre-render": ["setup.R"],
          "post-render": [],
        },
      },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("knitr");
  });

  test("static alternative includes companion *_files/ directories", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    // doc_files/ directory exists on disk
    mockStat.mockImplementation((filePath: string) => {
      if (filePath.endsWith("doc_files")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      if (filePath.endsWith("_extensions")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      return Promise.resolve({ isFile: () => true, isDirectory: () => false });
    });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    const alt = configs[0]?.alternatives?.[0];
    expect(alt?.type).toBe(ContentType.HTML);
    expect(alt?.files).toContain("/doc.html");
    expect(alt?.files).toContain("/doc_files");
  });

  test("static alternative omits companion dir when it does not exist", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    const alt = configs[0]?.alternatives?.[0];
    expect(alt?.type).toBe(ContentType.HTML);
    expect(alt?.files).toContain("/doc.html");
    expect(alt?.files).not.toContain("/doc_files");
  });

  test("static alternative handles multiple files with some companion dirs", async () => {
    setupGlobDir(["a.qmd", "b.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: {
        input: ["/project/a.qmd", "/project/b.qmd"],
        configResources: [],
      },
      formats: {
        html: { metadata: { title: "Multi" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    // Only a_files/ exists, b_files/ does not
    mockStat.mockImplementation((filePath: string) => {
      if (filePath.endsWith("a_files")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      if (filePath.endsWith("_extensions")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      return Promise.resolve({ isFile: () => true, isDirectory: () => false });
    });

    const configs = await detector.inferType("/project", "a.qmd");
    expect(configs).toHaveLength(1);
    const alt = configs[0]?.alternatives?.[0];
    expect(alt?.type).toBe(ContentType.HTML);
    expect(alt?.files).toContain("/a.html");
    expect(alt?.files).toContain("/a_files");
    expect(alt?.files).toContain("/b.html");
    expect(alt?.files).not.toContain("/b_files");
  });

  test("companion dir ignored when path is a file not a directory", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    // doc_files exists but is a file, not a directory
    mockStat.mockImplementation((filePath: string) => {
      if (filePath.endsWith("doc_files")) {
        return Promise.resolve({
          isFile: () => true,
          isDirectory: () => false,
        });
      }
      if (filePath.endsWith("_extensions")) {
        return Promise.resolve({
          isFile: () => false,
          isDirectory: () => true,
        });
      }
      return Promise.resolve({ isFile: () => true, isDirectory: () => false });
    });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    const alt = configs[0]?.alternatives?.[0];
    expect(alt?.files).toContain("/doc.html");
    expect(alt?.files).not.toContain("/doc_files");
  });

  test("script entrypoints do not generate static alternative", async () => {
    setupGlobDir(["script.py"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# %%\nimport matplotlib\n");

    const inspectJson = makeInspectOutput({
      engines: ["jupyter"],
      files: { input: ["/project/script.py"], configResources: [] },
      formats: {
        html: {
          metadata: { title: "Penguin data" },
          pandoc: {},
        },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "script.py");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.alternatives).toBeUndefined();
  });

  // Case-insensitivity tests
  test("pre/post render scripts detect R need case-insensitively", async () => {
    setupGlobDir(["doc.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Just markdown\n");

    const inspectJson = makeInspectOutput({
      engines: ["markdown"],
      files: { input: ["/project/doc.qmd"], configResources: [] },
      config: {
        project: {
          "pre-render": ["setup.r"],
          "post-render": [],
        },
      },
      formats: {
        html: { metadata: { title: "Doc" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "doc.qmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.r).toEqual({});
    expect(configs[0]?.quarto?.engines).toContain("knitr");
  });

  test("script entrypoints skip static alternative case-insensitively", async () => {
    setupGlobDir(["script.r"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# R script\n");

    const inspectJson = makeInspectOutput({
      engines: ["knitr"],
      files: { input: ["/project/script.r"], configResources: [] },
      formats: {
        html: { metadata: { title: "R Script" }, pandoc: {} },
      },
    });
    mockExecFile.mockResolvedValue({ stdout: inspectJson });

    const configs = await detector.inferType("/project", "script.r");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.alternatives).toBeUndefined();
  });

  test("fallback detects .rmd (lowercase) as Quarto content", async () => {
    setupGlobDir(["report.rmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "report.rmd");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.r).toEqual({});
  });

  test("multi-document project produces separate configs per file", async () => {
    setupGlobDir(["report.qmd", "appendix.qmd"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));
    mockReadFile.mockResolvedValue("# Content\n");

    mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
      const target = args[1] ?? "";
      if (target.endsWith("report.qmd")) {
        return Promise.resolve({
          stdout: makeInspectOutput({
            engines: ["markdown"],
            files: {
              input: ["/project/report.qmd"],
              configResources: [],
            },
            formats: {
              html: {
                metadata: { title: "Main Report" },
                pandoc: {},
              },
            },
          }),
        });
      }
      if (target.endsWith("appendix.qmd")) {
        return Promise.resolve({
          stdout: makeInspectOutput({
            engines: ["markdown"],
            files: {
              input: ["/project/appendix.qmd"],
              configResources: [],
            },
            formats: {
              html: {
                metadata: { title: "Appendix" },
                pandoc: {},
              },
            },
          }),
        });
      }
      return Promise.reject(new Error("unexpected"));
    });

    const configs = await detector.inferType("/project");
    expect(configs).toHaveLength(2);

    const report = configs.find((c) => c.entrypoint === "report.qmd");
    const appendix = configs.find((c) => c.entrypoint === "appendix.qmd");
    expect(report).toBeDefined();
    expect(report?.title).toBe("Main Report");
    expect(report?.type).toBe(ContentType.QUARTO_STATIC);
    expect(appendix).toBeDefined();
    expect(appendix?.title).toBe("Appendix");
    expect(appendix?.type).toBe(ContentType.QUARTO_STATIC);
  });

  test("website project discovers multiple entrypoints with full file inclusion", async () => {
    setupGlobDir(["index.qmd", "about.qmd"]);
    mockReadFile.mockResolvedValue("# Content\n");

    // _brand.yml exists; other special files do not
    mockAccess.mockImplementation((filePath: string) => {
      if (filePath.endsWith("_brand.yml")) {
        return Promise.resolve();
      }
      return Promise.reject(new Error("ENOENT"));
    });

    // Each file gets its own quarto inspect call, both return project-level
    // data (output-dir, full input list) plus per-file metadata.
    mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
      const target = args[1] ?? "";
      if (target.endsWith("index.qmd")) {
        return Promise.resolve({
          stdout: makeInspectOutput({
            engines: ["markdown"],
            files: {
              input: ["/project/index.qmd", "/project/about.qmd"],
              configResources: ["/project/styles.css"],
            },
            config: {
              project: {
                type: "website",
                "output-dir": "_site",
                "pre-render": ["prepare.py"],
                "post-render": ["cleanup.R"],
              },
              website: {
                title: "My Website",
              },
            },
            formats: {
              html: {
                metadata: { title: "My Website" },
                pandoc: {},
              },
            },
          }),
        });
      }
      if (target.endsWith("about.qmd")) {
        return Promise.resolve({
          stdout: makeInspectOutput({
            engines: ["markdown"],
            files: {
              input: ["/project/index.qmd", "/project/about.qmd"],
              configResources: [],
            },
            config: {
              project: {
                type: "website",
                "output-dir": "_site",
                "pre-render": ["prepare.py"],
                "post-render": ["cleanup.R"],
              },
              website: {
                title: "My Website",
              },
            },
            formats: {
              html: {
                metadata: { title: "About" },
                pandoc: {},
              },
            },
          }),
        });
      }
      return Promise.reject(new Error("unexpected"));
    });

    // No entrypoint filter — discovers all .qmd files
    const configs = await detector.inferType("/project");
    expect(configs).toHaveLength(2);

    const index = configs.find((c) => c.entrypoint === "index.qmd");
    const about = configs.find((c) => c.entrypoint === "about.qmd");

    // Each config carries the full project file list
    expect(index).toBeDefined();
    expect(index?.title).toBe("My Website");
    expect(index?.type).toBe(ContentType.QUARTO_STATIC);
    expect(index?.files).toContain("/index.qmd");
    expect(index?.files).toContain("/about.qmd");
    expect(index?.files).toContain("/styles.css");
    expect(index?.files).toContain("/prepare.py");
    expect(index?.files).toContain("/cleanup.R");
    expect(index?.files).toContain("/_brand.yml");
    // Python from pre-render .py, R from post-render .R
    expect(index?.python).toEqual({});
    expect(index?.r).toEqual({});
    expect(index?.quarto?.engines).toContain("jupyter");
    expect(index?.quarto?.engines).toContain("knitr");
    // Static alternative points at _site output dir
    expect(index?.alternatives).toHaveLength(1);
    expect(index?.alternatives?.[0]?.type).toBe(ContentType.HTML);
    expect(index?.alternatives?.[0]?.files).toContain("/_site");

    expect(about).toBeDefined();
    expect(about?.title).toBe("About");
    expect(about?.type).toBe(ContentType.QUARTO_STATIC);
    expect(about?.files).toContain("/index.qmd");
    expect(about?.files).toContain("/about.qmd");
    expect(about?.alternatives).toHaveLength(1);
    expect(about?.alternatives?.[0]?.type).toBe(ContentType.HTML);
    expect(about?.alternatives?.[0]?.files).toContain("/_site");
  });

  test("accepts entrypoints with variant-case extensions", async () => {
    setupGlobDir(["doc.QMD"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );
    mockReadFile.mockResolvedValue("# Content\n");

    const configs = await detector.inferType("/project", "doc.QMD");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
  });

  test("accepts uppercase .MD entrypoints", async () => {
    setupGlobDir(["NOTES.MD"]);
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    mockExecFile.mockRejectedValue(
      new Error("executable file not found in $PATH"),
    );

    const configs = await detector.inferType("/project", "NOTES.MD");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.type).toBe(ContentType.QUARTO_STATIC);
    expect(configs[0]?.python).toBeUndefined();
    expect(configs[0]?.r).toBeUndefined();
    expect(configs[0]?.quarto).toEqual({
      version: "1.7.34",
      engines: ["markdown"],
    });
    expect(configs[0]?.files).toContain("/NOTES.MD");
  });

  describe("quarto inspect error logging (#4011)", () => {
    test("expected rejection logs at debug, not warn", async () => {
      setupGlobDir(["app.py"]);
      mockAccess.mockRejectedValue(new Error("ENOENT"));

      const err = Object.assign(
        new Error("Command failed: quarto inspect /project/app.py"),
        {
          stderr:
            "ERROR: /project/app.py is not a valid Quarto input document\n",
          code: 1,
        },
      );
      mockExecFile.mockRejectedValue(err);

      const configs = await detector.inferType("/project", "app.py");
      expect(configs).toHaveLength(0);

      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("quarto inspect failed"),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test("unexpected error logs at warn", async () => {
      setupGlobDir(["script.py"]);
      mockAccess.mockRejectedValue(new Error("ENOENT"));

      const err = Object.assign(new Error("Command failed: quarto inspect"), {
        stderr: "quarto: permission denied\n",
        code: 1,
      });
      mockExecFile.mockRejectedValue(err);

      const configs = await detector.inferType("/project", "script.py");
      expect(configs).toHaveLength(0);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("quarto inspect failed"),
      );
    });

    test("ENOENT (quarto not installed) logs at debug, not warn", async () => {
      setupGlobDir(["doc.qmd"]);
      mockAccess.mockRejectedValue(new Error("ENOENT"));
      mockReadFile.mockResolvedValue("# Content\n");

      const err = Object.assign(new Error("spawn quarto ENOENT"), {
        code: "ENOENT",
      });
      mockExecFile.mockRejectedValue(err);

      const configs = await detector.inferType("/project", "doc.qmd");
      expect(configs).toHaveLength(1);

      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("quarto inspect failed"),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test("timeout error logs at warn", async () => {
      setupGlobDir(["doc.qmd"]);
      mockAccess.mockRejectedValue(new Error("ENOENT"));
      mockReadFile.mockResolvedValue("# Content\n");

      const err = Object.assign(new Error("quarto inspect timed out"), {
        killed: true,
        signal: "SIGTERM",
      });
      mockExecFile.mockRejectedValue(err);

      const configs = await detector.inferType("/project", "doc.qmd");
      expect(configs).toHaveLength(1);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("quarto inspect failed"),
      );
    });
  });
});
