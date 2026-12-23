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

  // One real Quarto website: the files on disk, and what `quarto inspect`
  // prints for the project directory and for each page, trimmed to the
  // fields the detector reads. To check or refresh these fixtures, write
  // `sources` to a directory, run `quarto inspect` on it and on each page,
  // and `quarto render` it.
  describe("Quarto project content comes from quarto inspect", () => {
    const quarto = { version: "1.11.9" };

    // What `quarto inspect` reports for a page of a website. `resources` is
    // the page's own `resources:` globs expanded, which Quarto reports only
    // when the page itself is inspected.
    interface PageInspect {
      engines: string[];
      resources: string[];
      info: {
        includeMap: { source: string; target: string }[];
        // Missing before Quarto 1.5
        codeCells?: { language: string; source: string }[];
        metadata: { title: string } & Record<string, unknown>;
      };
    }

    interface WebsiteInspect {
      dir: string;
      engines: string[];
      projectConfig: Record<string, unknown>;
      // The rest of _quarto.yml
      configOptions?: Record<string, unknown>;
      files: {
        input: string[];
        resources: string[];
        config: string[];
        configResources: string[];
      };
      // Keyed by path relative to the project, with forward slashes
      pages: Record<string, PageInspect>;
    }

    // What `quarto inspect` prints for the project directory and for each
    // page, keyed by the path inspected
    function websiteInspectOutputs(
      site: WebsiteInspect,
    ): Record<string, string> {
      const pagePath = (relPath: string) =>
        path.join(site.dir, ...relPath.split("/"));
      const pageEntries = Object.entries(site.pages);
      const config = { ...site.configOptions, project: site.projectConfig };
      return {
        // fileInformation is keyed by path relative to the project
        [site.dir]: JSON.stringify({
          quarto,
          dir: site.dir,
          engines: site.engines,
          config,
          files: site.files,
          fileInformation: Object.fromEntries(
            pageEntries.map(([relPath, page]) => [
              path.join(...relPath.split("/")),
              page.info,
            ]),
          ),
        }),
        // fileInformation is keyed by the path given
        ...Object.fromEntries(
          pageEntries.map(([relPath, page]) => [
            pagePath(relPath),
            JSON.stringify({
              quarto,
              engines: page.engines,
              formats: {
                html: {
                  metadata: { title: page.info.metadata.title },
                  pandoc: {},
                },
              },
              resources: page.resources,
              fileInformation: { [pagePath(relPath)]: page.info },
              project: {
                dir: site.dir,
                config,
                files: site.files,
              },
            }),
          ]),
        ),
      };
    }

    const projectDir = path.resolve(path.sep, "quarto site");
    const inProject = (relPath: string) =>
      path.join(projectDir, ...relPath.split("/"));

    const sources: Record<string, string> = {
      "_quarto.yml": `project:
  type: website
  output-dir: _site
  resources:
    - "assets/*.txt"
website:
  title: "Site"
`,
      "index.qmd": `---
title: "Home"
resource_files:
  - assets/a.txt
---

Welcome to the site.
`,
      "rstuff.qmd": `---
title: "R stuff"
---

\`\`\`{r}
summary(mtcars)
\`\`\`
`,
      "reticulate.qmd": `---
title: "Reticulate"
---

\`\`\`{r}
library(reticulate)
\`\`\`

\`\`\`{python}
import sys
print(sys.version)
\`\`\`
`,
      "posts/q.qmd": `---
title: "Q"
resources:
  - extra.bin
resource_files:
  - data.csv
---

{{< include parts/_sub.qmd >}}
`,
      "posts/parts/_sub.qmd": `Sub.

{{< include _leaf.qmd >}}

{{< include /includes/_shared.qmd >}}
`,
      "posts/_leaf.qmd": "Leaf (posts dir).\n",
      "posts/parts/_leaf.qmd": "Leaf (parts dir).\n",
      "includes/_shared.qmd": "Shared.\n",
      "assets/a.txt": "x\n",
      "posts/extra.bin": "x\n",
      "posts/data.csv": "a,b\n",
    };
    const onDisk = new Map(
      Object.entries(sources).map(([relPath, text]) => [
        inProject(relPath),
        text,
      ]),
    );

    // Quarto lists the Julia engine extension it ships with as a config
    // resource of every project, by its path in the Quarto installation
    const bundledExtension = path.join(
      path.sep,
      "Applications",
      "quarto",
      "share",
      "extension-subtrees",
      "julia-engine",
      "_extensions",
      "julia-engine",
      "julia-engine.js",
    );
    const projectConfig = {
      type: "website",
      "output-dir": "_site",
      resources: ["assets/*.txt"],
      "lib-dir": "site_libs",
    };
    const projectFiles = {
      input: ["posts/q.qmd", "index.qmd", "reticulate.qmd", "rstuff.qmd"].map(
        inProject,
      ),
      resources: [inProject("assets/a.txt")],
      config: [inProject("_quarto.yml")],
      configResources: [bundledExtension],
    };

    const pages: Record<string, PageInspect> = {
      "posts/q.qmd": {
        engines: ["markdown"],
        resources: [path.join("posts", "extra.bin")],
        info: {
          includeMap: [
            { source: inProject("posts/q.qmd"), target: "parts/_sub.qmd" },
            { source: "parts/_sub.qmd", target: "_leaf.qmd" },
            { source: "parts/_sub.qmd", target: "/includes/_shared.qmd" },
          ],
          codeCells: [],
          metadata: {
            title: "Q",
            resources: ["extra.bin"],
            resource_files: ["data.csv"],
          },
        },
      },
      "index.qmd": {
        engines: ["markdown"],
        resources: [],
        info: {
          includeMap: [],
          codeCells: [],
          metadata: { title: "Home", resource_files: ["assets/a.txt"] },
        },
      },
      "reticulate.qmd": {
        engines: ["knitr"],
        resources: [],
        info: {
          includeMap: [],
          codeCells: [
            { language: "r", source: "library(reticulate)\n" },
            { language: "python", source: "import sys\nprint(sys.version)\n" },
          ],
          metadata: { title: "Reticulate" },
        },
      },
      "rstuff.qmd": {
        engines: ["knitr"],
        resources: [],
        info: {
          includeMap: [],
          codeCells: [{ language: "r", source: "summary(mtcars)\n" }],
          metadata: { title: "R stuff" },
        },
      },
    };

    const siteOutputs = websiteInspectOutputs({
      dir: projectDir,
      engines: ["markdown", "knitr"],
      projectConfig,
      files: projectFiles,
      pages,
    });

    // The path `quarto inspect` was run on, in the platform's form: the
    // detector may pass a page's path with forward slashes on Windows
    function inspectArg(args: string[]): string {
      return path.resolve(args[1] ?? "");
    }

    // Answers `quarto inspect <path>` from the given outputs, keyed by path
    function mockInspect(outputs: Record<string, string>) {
      mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
        const stdout = outputs[inspectArg(args)];
        return stdout === undefined
          ? Promise.reject(new Error(`unexpected inspect of ${args[1]}`))
          : Promise.resolve({ stdout });
      });
    }

    function inspectedPaths(): string[] {
      return mockExecFile.mock.calls.map((args) =>
        path.resolve(String(args[1]?.[1])),
      );
    }

    function enoent(filePath: string): Promise<never> {
      return Promise.reject(
        Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" }),
      );
    }

    // Serves the file system from the given files, keyed by absolute path,
    // with the directories that hold them
    function mockDisk(files: Map<string, string>) {
      const dirs = new Set(
        [...files.keys()].flatMap((file) => {
          const parents: string[] = [];
          for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
            parents.push(dir);
            if (dir === path.dirname(dir)) {
              return parents;
            }
          }
        }),
      );
      mockReaddir.mockImplementation((dir: string) =>
        Promise.resolve(
          [...files.keys(), ...dirs]
            .filter((p) => p !== dir && path.dirname(p) === dir)
            .map((p) => path.basename(p)),
        ),
      );
      mockStat.mockImplementation((p: string) =>
        files.has(p) || dirs.has(p)
          ? Promise.resolve({
              isFile: () => files.has(p),
              isDirectory: () => dirs.has(p),
            })
          : enoent(p),
      );
      mockAccess.mockImplementation((p: string) =>
        files.has(p) || dirs.has(p) ? Promise.resolve() : enoent(p),
      );
      mockReadFile.mockImplementation((p: string) => {
        const text = files.get(p);
        return text === undefined ? enoent(p) : Promise.resolve(text);
      });
    }

    beforeEach(() => {
      mockDisk(onDisk);
      mockInspect(siteOutputs);
    });

    test("a page as entrypoint gets the engines of the whole project (#3190)", async () => {
      const configs = await detector.inferType(projectDir, "index.qmd");
      expect(configs).toHaveLength(1);
      expect(configs[0]?.entrypoint).toBe("index.qmd");
      expect(configs[0]?.title).toBe("Home");
      expect(configs[0]?.r).toEqual({});
      // reticulate.qmd's {python} cells
      expect(configs[0]?.python).toEqual({});
      expect(configs[0]?.quarto?.engines).toEqual(["knitr", "markdown"]);
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining([
          "/_quarto.yml",
          "/index.qmd",
          "/posts/q.qmd",
          "/reticulate.qmd",
          "/rstuff.qmd",
        ]),
      );
    });

    // reticulate.qmd runs a {python} chunk through reticulate, which Quarto
    // reports as the knitr engine alone
    test("a knitr page with {python} chunks gets Python but not jupyter (#3081)", async () => {
      const configs = await detector.inferType(projectDir, "reticulate.qmd");
      expect(configs[0]?.r).toEqual({});
      expect(configs[0]?.python).toEqual({});
      expect(configs[0]?.quarto?.engines).toEqual(["knitr", "markdown"]);
    });

    test("inspects each path once for all of the project's pages", async () => {
      const configs = await detector.inferType(projectDir);
      expect(configs.map((c) => c.entrypoint).sort()).toEqual([
        "index.qmd",
        "reticulate.qmd",
        "rstuff.qmd",
      ]);
      // posts/q.qmd is inspected for its own `resources:`
      expect(inspectedPaths().sort()).toEqual(
        [
          projectDir,
          inProject("index.qmd"),
          inProject("posts/q.qmd"),
          inProject("reticulate.qmd"),
          inProject("rstuff.qmd"),
        ].sort(),
      );
    });

    test("inspects pages for their `resources:` at most four at a time", async () => {
      const siteDir = path.resolve(path.sep, "many pages");
      const inSite = (relPath: string) =>
        path.join(siteDir, ...relPath.split("/"));
      // Nine pages each with their own `resources:`: batches of 4, 4 and 1
      const names = Array.from({ length: 9 }, (_, i) => `page${i}`);
      const disk = new Map([
        [inSite("_quarto.yml"), "project:\n  type: website\n"],
      ]);
      const pages: Record<string, PageInspect> = {};
      for (const name of names) {
        disk.set(
          inSite(`${name}.qmd`),
          `---\ntitle: "${name}"\nresources: ${name}.bin\n---\n`,
        );
        disk.set(inSite(`${name}.bin`), "x\n");
        pages[`${name}.qmd`] = {
          engines: ["markdown"],
          resources: [`${name}.bin`],
          info: {
            includeMap: [],
            codeCells: [],
            metadata: { title: name, resources: `${name}.bin` },
          },
        };
      }
      mockDisk(disk);
      const outputs = websiteInspectOutputs({
        dir: siteDir,
        engines: ["markdown"],
        projectConfig: { type: "website" },
        files: {
          input: names.map((name) => inSite(`${name}.qmd`)),
          resources: [],
          config: [inSite("_quarto.yml")],
          configResources: [],
        },
        pages,
      });

      // Each inspection takes a turn of the event loop, so ones started
      // together overlap
      let inFlight = 0;
      let maxInFlight = 0;
      mockExecFile.mockImplementation(async (_cmd: string, args: string[]) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        const stdout = outputs[inspectArg(args)];
        if (stdout === undefined) {
          throw new Error(`unexpected inspect of ${args[1]}`);
        }
        return { stdout };
      });

      const configs = await detector.inferType(siteDir, "_quarto.yml");
      expect(maxInFlight).toBe(4);
      expect(inspectedPaths().sort()).toEqual(
        [siteDir, ...names.map((name) => inSite(`${name}.qmd`))].sort(),
      );
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining(names.map((name) => `/${name}.bin`)),
      );
    });

    // What execFile rejects with when `quarto inspect` runs past its timeout
    function inspectTimeout(inspectPath: string): Error {
      return Object.assign(
        new Error(`Command failed: quarto inspect ${inspectPath}`),
        { killed: true, signal: "SIGTERM", stderr: "" },
      );
    }

    // Inspecting the given path fails; everything else answers as usual
    function failInspectOf(failingPath: string) {
      const outputs = siteOutputs;
      mockExecFile.mockImplementation((_cmd: string, args: string[]) => {
        const inspectPath = inspectArg(args);
        const stdout = outputs[inspectPath];
        return inspectPath === failingPath || stdout === undefined
          ? Promise.reject(inspectTimeout(inspectPath))
          : Promise.resolve({ stdout });
      });
    }

    test("when inspecting the project fails, each page is configured from its own inspection", async () => {
      failInspectOf(projectDir);

      const configs = await detector.inferType(projectDir);
      const byEntrypoint = new Map(configs.map((c) => [c.entrypoint, c]));
      expect([...byEntrypoint.keys()].sort()).toEqual([
        "index.qmd",
        "reticulate.qmd",
        "rstuff.qmd",
      ]);
      expect(byEntrypoint.get("index.qmd")?.title).toBe("Home");
      expect(byEntrypoint.get("index.qmd")?.quarto?.engines).toEqual([
        "markdown",
      ]);
      expect(byEntrypoint.get("rstuff.qmd")?.r).toEqual({});
      // Tried once, and reported once, for all three pages
      expect(inspectedPaths().filter((p) => p === projectDir)).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`quarto inspect failed for ${projectDir}`),
      );
    });

    test("when inspecting a page for its `resources:` fails, the rest of the configuration stands", async () => {
      const postPath = inProject("posts/q.qmd");
      failInspectOf(postPath);

      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(configs[0]?.quarto?.engines).toEqual(["knitr", "markdown"]);
      expect(files).toEqual(
        expect.arrayContaining(["/posts/q.qmd", "/assets/a.txt"]),
      );
      expect(files).not.toContain("/posts/extra.bin");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`quarto inspect failed for ${postPath}`),
      );
    });

    test("a document outside a project is inspected on its own", async () => {
      const docDir = path.resolve(path.sep, "my docs");
      const docPath = path.join(docDir, "doc.qmd");
      const docSource = `---
title: "Doc"
resource_files:
  - data.csv
---

\`\`\`{r}
read.csv("data.csv")
\`\`\`
`;
      mockDisk(
        new Map([
          [docPath, docSource],
          [path.join(docDir, "data.csv"), "a,b\n"],
        ]),
      );
      mockInspect({
        [docPath]: JSON.stringify({
          quarto,
          engines: ["knitr"],
          formats: { html: { metadata: { title: "Doc" }, pandoc: {} } },
          resources: [],
          fileInformation: {
            [docPath]: {
              includeMap: [],
              codeCells: [{ language: "r", source: 'read.csv("data.csv")\n' }],
              metadata: { title: "Doc", resource_files: ["data.csv"] },
            },
          },
          // Quarto reports a lone document as a project of its own, with no
          // config files and no inputs
          project: {
            dir: docDir,
            config: { project: {} },
            files: { input: [] },
          },
        }),
      });

      const configs = await detector.inferType(docDir, "doc.qmd");
      expect(inspectedPaths()).toEqual([docPath]);
      expect(configs[0]?.title).toBe("Doc");
      expect(configs[0]?.r).toEqual({});
      expect(configs[0]?.files).toEqual(["/doc.qmd", "/data.csv"]);
    });

    // Rendering posts/q.qmd shows that Quarto resolves the `_leaf.qmd` that
    // parts/_sub.qmd includes from posts/, the page's directory
    test("includes files pulled in with include shortcodes, resolved from the page (#4536)", async () => {
      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files).toEqual(
        expect.arrayContaining([
          "/posts/parts/_sub.qmd",
          "/posts/_leaf.qmd",
          "/includes/_shared.qmd",
        ]),
      );
      expect(files).not.toContain("/posts/parts/_leaf.qmd");
    });

    test("includes files matched by `resources:` in the project and in pages (#4536)", async () => {
      const configs = await detector.inferType(projectDir, "_quarto.yml");
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining(["/assets/a.txt", "/posts/extra.bin"]),
      );
    });

    test("skips files outside the project, such as extensions bundled with Quarto (#4537)", async () => {
      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files.filter((f) => f.includes(".."))).toEqual([]);
      expect(files.filter((f) => f.includes("julia-engine"))).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // posts/ is deployed on its own, though it belongs to the project above it
    test("deploying a directory inside a project takes only that directory's files", async () => {
      const postsDir = inProject("posts");
      const configs = await detector.inferType(postsDir, "q.qmd");
      // The page alone: the project isn't the one being deployed
      expect(inspectedPaths()).toEqual([inProject("posts/q.qmd")]);
      expect(configs[0]?.quarto?.engines).toEqual(["markdown"]);
      expect(configs[0]?.r).toBeUndefined();
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining([
          "/q.qmd",
          "/extra.bin",
          "/data.csv",
          "/parts/_sub.qmd",
          "/_leaf.qmd",
        ]),
      );
      expect(
        (configs[0]?.files ?? []).filter(
          (f) => f.includes("..") || f.includes("julia-engine"),
        ),
      ).toEqual([]);
      // The page includes /includes/_shared.qmd, which can't be deployed
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `not deploying ${inProject("includes/_shared.qmd")}`,
        ),
      );
    });

    // A site whose pages under notes/ get `resources:` from elsewhere than
    // their front matter, which Quarto expands only when a page is inspected
    const notesDir = path.resolve(path.sep, "notes site");
    const inNotes = (relPath: string) =>
      path.join(notesDir, ...relPath.split("/"));

    function mockNotesSite(options: {
      configOptions?: Record<string, unknown>;
      metadataYml?: string;
      // What inspecting each page reports for its `resources:`
      pageResources: Record<string, string[]>;
    }) {
      const disk = new Map([
        [inNotes("_quarto.yml"), "project:\n  type: website\n"],
        [inNotes("index.qmd"), '---\ntitle: "Home"\n---\n'],
        [inNotes("notes/n.qmd"), '---\ntitle: "N"\n---\n'],
        [inNotes("notes/deep/d.qmd"), '---\ntitle: "D"\n---\n'],
        [inNotes("notes/n.csv"), "a\n"],
        [inNotes("notes/deep/d.csv"), "a\n"],
        [inNotes("shared/s.txt"), "x\n"],
      ]);
      if (options.metadataYml !== undefined) {
        disk.set(inNotes("notes/_metadata.yml"), options.metadataYml);
      }
      mockDisk(disk);
      const page = (title: string, relPath: string): PageInspect => ({
        engines: ["markdown"],
        resources: options.pageResources[relPath] ?? [],
        info: { includeMap: [], codeCells: [], metadata: { title } },
      });
      mockInspect(
        websiteInspectOutputs({
          dir: notesDir,
          engines: ["markdown"],
          projectConfig: { type: "website" },
          configOptions: options.configOptions,
          files: {
            input: ["index.qmd", "notes/n.qmd", "notes/deep/d.qmd"].map(
              inNotes,
            ),
            resources: [],
            config: [inNotes("_quarto.yml")],
            configResources: [],
          },
          pages: {
            "index.qmd": page("Home", "index.qmd"),
            "notes/n.qmd": page("N", "notes/n.qmd"),
            "notes/deep/d.qmd": page("D", "notes/deep/d.qmd"),
          },
        }),
      );
    }

    // Quarto lists neither notes/_metadata.yml nor the files its `resources:`
    // match, which it resolves from each page's own directory
    test("deploys a directory's _metadata.yml and the files its `resources:` match", async () => {
      mockNotesSite({
        metadataYml: 'resources:\n  - "*.csv"\n',
        pageResources: {
          "notes/n.qmd": [path.join("notes", "n.csv")],
          "notes/deep/d.qmd": [path.join("notes", "deep", "d.csv")],
        },
      });

      const configs = await detector.inferType(notesDir, "index.qmd");
      expect(inspectedPaths().sort()).toEqual(
        [
          notesDir,
          inNotes("index.qmd"),
          inNotes("notes/n.qmd"),
          inNotes("notes/deep/d.qmd"),
        ].sort(),
      );
      expect(configs[0]?.files).toEqual(
        expect.arrayContaining([
          "/notes/_metadata.yml",
          "/notes/n.csv",
          "/notes/deep/d.csv",
        ]),
      );
    });

    test("deploys a directory's _metadata.yml without inspecting its pages when it has no `resources:`", async () => {
      mockNotesSite({
        metadataYml: "execute:\n  echo: false\n",
        pageResources: {},
      });

      const configs = await detector.inferType(notesDir, "_quarto.yml");
      expect(inspectedPaths()).toEqual([notesDir]);
      expect(configs[0]?.files).toContain("/notes/_metadata.yml");
    });

    test("inspects every page for `resources:` that _quarto.yml has outside `project:`", async () => {
      mockNotesSite({
        configOptions: { format: { html: { resources: ["shared/*.txt"] } } },
        pageResources: {
          "index.qmd": [path.join("shared", "s.txt")],
          "notes/n.qmd": [path.join("shared", "s.txt")],
          "notes/deep/d.qmd": [path.join("shared", "s.txt")],
        },
      });

      const configs = await detector.inferType(notesDir, "_quarto.yml");
      expect(inspectedPaths()).toHaveLength(4);
      expect(configs[0]?.files).toContain("/shared/s.txt");
    });

    // Quarto before 1.5 reports no code cells, so the {python} chunk in
    // reticulate.qmd is found by reading it
    test("finds {python} chunks in the pages when Quarto doesn't report code cells", async () => {
      const pagesWithoutCells = Object.fromEntries(
        Object.entries(pages).map(([relPath, page]) => [
          relPath,
          { ...page, info: { ...page.info, codeCells: undefined } },
        ]),
      );
      mockInspect(
        websiteInspectOutputs({
          dir: projectDir,
          engines: ["markdown", "knitr"],
          projectConfig,
          files: projectFiles,
          pages: pagesWithoutCells,
        }),
      );

      const configs = await detector.inferType(projectDir, "index.qmd");
      expect(configs[0]?.python).toEqual({});
      expect(configs[0]?.quarto?.engines).toEqual(["knitr", "markdown"]);
    });

    test("scans the project's documents for linked files once for all its pages", async () => {
      const configs = await detector.inferType(projectDir);
      expect(configs).toHaveLength(3);
      const rstuffReads = mockReadFile.mock.calls.filter(
        ([file]) => file === inProject("rstuff.qmd"),
      );
      expect(rstuffReads).toHaveLength(1);
    });

    test("resolves a document's resource_files against the document's directory", async () => {
      const configs = await detector.inferType(projectDir, "_quarto.yml");
      const files = configs[0]?.files ?? [];
      expect(files).toContain("/posts/data.csv");
      expect(files).not.toContain("/data.csv");
    });

    test("every page of a website gets the project's files, render scripts and static alternative", async () => {
      const siteDir = path.resolve(path.sep, "my website");
      const inSite = (relPath: string) =>
        path.join(siteDir, ...relPath.split("/"));
      const sources: Record<string, string> = {
        "_quarto.yml": `project:
  type: website
  output-dir: _site
  pre-render: prepare.py
  post-render: cleanup.R
website:
  title: "My Website"
format:
  html:
    css: styles.css
`,
        "_brand.yml": 'color:\n  primary: "#447099"\n',
        "styles.css": "body { margin: 0; }\n",
        "prepare.py": 'print("preparing")\n',
        "cleanup.R": 'message("cleaning up")\n',
        "index.qmd": '---\ntitle: "My Website"\n---\n\nWelcome.\n',
        "about.qmd": '---\ntitle: "About"\n---\n\nAbout this site.\n',
      };
      mockDisk(
        new Map(
          Object.entries(sources).map(([relPath, text]) => [
            inSite(relPath),
            text,
          ]),
        ),
      );
      // Quarto reports the stylesheet as a config resource of the project,
      // and as a resource of each page inspected; it doesn't report
      // _brand.yml at all
      const page = (title: string): PageInspect => ({
        engines: ["markdown"],
        resources: ["styles.css"],
        info: { includeMap: [], codeCells: [], metadata: { title } },
      });
      mockInspect(
        websiteInspectOutputs({
          dir: siteDir,
          engines: ["markdown"],
          projectConfig: {
            type: "website",
            "output-dir": "_site",
            "pre-render": ["prepare.py"],
            "post-render": ["cleanup.R"],
            "lib-dir": "site_libs",
          },
          files: {
            input: [inSite("index.qmd"), inSite("about.qmd")],
            resources: [],
            config: [inSite("_quarto.yml")],
            configResources: [inSite("styles.css"), bundledExtension],
          },
          pages: {
            "index.qmd": page("My Website"),
            "about.qmd": page("About"),
          },
        }),
      );

      const configs = await detector.inferType(siteDir);
      expect(inspectedPaths().filter((p) => p === siteDir)).toHaveLength(1);
      const byEntrypoint = new Map(configs.map((c) => [c.entrypoint, c]));
      expect([...byEntrypoint.keys()].sort()).toEqual([
        "about.qmd",
        "index.qmd",
      ]);
      for (const [entrypoint, title] of Object.entries({
        "index.qmd": "My Website",
        "about.qmd": "About",
      })) {
        const cfg = byEntrypoint.get(entrypoint);
        expect(cfg?.title).toBe(title);
        expect(cfg?.type).toBe(ContentType.QUARTO_STATIC);
        expect(cfg?.files).toEqual(
          expect.arrayContaining([
            "/_quarto.yml",
            "/_brand.yml",
            "/index.qmd",
            "/about.qmd",
            "/styles.css",
            "/prepare.py",
            "/cleanup.R",
          ]),
        );
        // Python for the pre-render script, R for the post-render one
        expect(cfg?.python).toEqual({});
        expect(cfg?.r).toEqual({});
        expect(cfg?.quarto?.engines).toEqual(["jupyter", "knitr", "markdown"]);
        expect(cfg?.alternatives).toHaveLength(1);
        expect(cfg?.alternatives?.[0]?.type).toBe(ContentType.HTML);
        expect(cfg?.alternatives?.[0]?.files).toContain("/_site");
      }
    });

    test("lists a file once even when quarto reports it more than once", async () => {
      // assets/a.txt is both a project `resources:` match and a
      // `resource_files` entry of index.qmd; index.qmd is an input in both the
      // page's and the project's output
      const configs = await detector.inferType(projectDir, "index.qmd");
      const files = configs[0]?.files ?? [];
      expect(files.filter((f) => f === "/assets/a.txt")).toHaveLength(1);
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
