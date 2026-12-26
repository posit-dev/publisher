// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";

import { logger } from "src/logging";

interface QuartoMetadata {
  title?: string;
  runtime?: string;
  server?: unknown; // string or { type: string }
}

interface QuartoProjectConfig {
  project?: {
    type?: string;
    title?: string;
    "pre-render"?: string[];
    "post-render"?: string[];
    "output-dir"?: string;
  };
  website?: {
    title?: string;
  };
  // Document options that apply to every page, such as `resources:`
  resources?: unknown;
  format?: unknown;
}

interface QuartoFilesData {
  input?: string[];
  // Files matched by `resources:` in the project config
  resources?: string[];
  // The project's _quarto.yml and the like; empty or missing outside a project
  config?: string[];
  configResources?: string[];
}

interface FileInformation {
  // Every `{{< include >}}`, nested ones too. Targets are relative to the
  // directory of the page being rendered, which is where Quarto resolves
  // them, even for an include inside an included file.
  includeMap?: { source: string; target: string }[];
  // Every code cell, those in included files too
  codeCells?: { language?: string }[];
  // The document's front matter alone, without what it inherits from
  // _quarto.yml or a _metadata.yml
  metadata?: {
    resource_files?: string[];
    resources?: unknown;
    format?: unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasGlobs(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length > 0
    : typeof value === "string" && value !== "";
}

/**
 * Whether document options, from front matter, _quarto.yml or a
 * _metadata.yml, have `resources:` globs, at the top level or under a format.
 * Quarto expands those globs, relative to each document, only when that
 * document itself is inspected, into the top-level `resources` of its output.
 */
export function declaresResources(options: unknown): boolean {
  if (!isRecord(options)) {
    return false;
  }
  if (hasGlobs(options.resources)) {
    return true;
  }
  const formats = options.format;
  return (
    isRecord(formats) &&
    Object.values(formats).some(
      (format) => isRecord(format) && hasGlobs(format.resources),
    )
  );
}

/**
 * Parsed output from `quarto inspect <path>`.
 * Only the fields we use are included; the rest are
 * discarded by the JSON parser.
 */
export interface QuartoInspectData {
  quarto?: {
    version?: string;
  };
  // The project directory, when a project directory is inspected
  dir?: string;
  // The enclosing project, when a file inside one is inspected
  project?: {
    dir?: string;
    config?: QuartoProjectConfig;
    files?: QuartoFilesData;
  };
  engines?: string[];
  files?: QuartoFilesData;
  // Files matched by the `resources:` that apply to an inspected document,
  // relative to the project directory. Only set when a file is inspected.
  resources?: string[];
  formats?: {
    html?: {
      metadata?: QuartoMetadata;
      pandoc?: {
        "output-file"?: string;
      };
    };
    revealjs?: {
      metadata?: QuartoMetadata;
      pandoc?: {
        "output-file"?: string;
      };
    };
    dashboard?: {
      metadata?: QuartoMetadata;
      pandoc?: {
        "output-file"?: string;
      };
    };
  };
  // Keyed by document path: relative to the project directory when a
  // project is inspected, as given on the command line when a file is
  fileInformation?: Record<string, FileInformation>;
  config?: QuartoProjectConfig;
}

/**
 * Helper class wrapping the parsed `quarto inspect` JSON output.
 * Provides accessor methods that handle the fact that fields can appear
 * in different locations depending on whether the inspection was run
 * against a directory or a single file.
 */
export class QuartoInspectOutput {
  readonly data: QuartoInspectData;
  // Where relative paths are resolved if Quarto doesn't report a project dir
  private readonly baseDir: string;

  constructor(jsonOutput: string, baseDir: string) {
    this.data = JSON.parse(jsonOutput) as QuartoInspectData;
    this.baseDir = baseDir;
  }

  get version(): string {
    return this.data.quarto?.version ?? "";
  }

  /**
   * Engines needed to render what was inspected, including code pulled in
   * with `{{< include >}}`. Quarto reports them from the documents' content,
   * whether or not R or Python is installed.
   */
  get engines(): string[] {
    return this.data.engines ?? [];
  }

  /**
   * The project directory. A document outside any project is reported as a
   * project of its own, in its own directory.
   */
  get projectDir(): string | undefined {
    return this.data.dir ?? this.data.project?.dir;
  }

  /**
   * Whether what was inspected belongs to a project with a _quarto.yml.
   * Quarto reports no config files for a document outside any project.
   */
  get isInProject(): boolean {
    return (this.projectFiles.config ?? []).length > 0;
  }

  // The project's file lists: under `project.files` when a file is inspected,
  // under top-level `files` when the project directory is
  private get projectFiles(): QuartoFilesData {
    return this.data.project?.files ?? this.data.files ?? {};
  }

  get htmlMetadata(): QuartoMetadata {
    return this.data.formats?.html?.metadata ?? {};
  }

  get revealjsMetadata(): QuartoMetadata {
    return this.data.formats?.revealjs?.metadata ?? {};
  }

  get dashboardMetadata(): QuartoMetadata {
    return this.data.formats?.dashboard?.metadata ?? {};
  }

  outputDir(): string {
    return (
      this.data.project?.config?.project?.["output-dir"] ??
      this.data.config?.project?.["output-dir"] ??
      ""
    );
  }

  /**
   * The documents Quarto renders: the project's inputs, or for a document
   * outside any project, whose project lists no inputs, the document itself.
   */
  inputFiles(): string[] {
    const inputs = this.projectFiles.input ?? [];
    return inputs.length > 0
      ? inputs
      : Object.keys(this.data.fileInformation ?? {});
  }

  /** Absolute paths of the documents Quarto renders. */
  inputPaths(): string[] {
    return this.inputFiles().map((file) => this.resolve(file));
  }

  configResources(): string[] {
    return this.projectFiles.configResources ?? [];
  }

  /**
   * Files matched by `resources:` globs, which Quarto copies into the output
   * as-is: the project's, plus the inspected document's when a file is
   * inspected.
   */
  resources(): string[] {
    return [
      ...(this.projectFiles.resources ?? []),
      ...(this.data.resources ?? []),
    ];
  }

  /** Absolute path of each document Quarto reported details for. */
  private documents(): { docPath: string; info: FileInformation }[] {
    return Object.entries(this.data.fileInformation ?? {}).map(
      ([file, info]) => ({ docPath: this.resolve(file), info }),
    );
  }

  /** `resource_files` from each document's front matter, as absolute paths. */
  fileInfoResources(): string[] {
    return this.documents().flatMap(({ docPath, info }) =>
      (info.metadata?.resource_files ?? []).map((rf) =>
        path.resolve(path.dirname(docPath), rf),
      ),
    );
  }

  /**
   * Files that documents pull in with `{{< include >}}`, as absolute paths.
   * They aren't inputs, since their names start with `_`, but they must be
   * deployed for the including page to render.
   */
  includeFiles(): string[] {
    return this.documents().flatMap(({ docPath, info }) => {
      const pageDir = path.dirname(docPath);
      return (info.includeMap ?? []).map(({ target }) =>
        target.startsWith("/")
          ? this.resolve(target.slice(1))
          : path.resolve(pageDir, target),
      );
    });
  }

  /**
   * Whether Quarto reported the documents' code cells, which it does from
   * version 1.5 on.
   */
  get reportsCodeCells(): boolean {
    const docs = this.documents();
    return (
      docs.length > 0 && docs.every(({ info }) => info.codeCells !== undefined)
    );
  }

  /**
   * Languages of the documents' code cells. A knitr document can run
   * `{python}` cells through reticulate, which `engines` doesn't show.
   */
  codeCellLanguages(): Set<string> {
    return new Set(
      this.documents().flatMap(({ info }) =>
        (info.codeCells ?? []).flatMap((cell) =>
          cell.language ? [cell.language.toLowerCase()] : [],
        ),
      ),
    );
  }

  /** Documents whose front matter has `resources:`. */
  documentsDeclaringResources(): string[] {
    return this.documents()
      .filter(({ info }) => declaresResources(info.metadata))
      .map(({ docPath }) => docPath);
  }

  /**
   * Whether _quarto.yml has `resources:` outside `project:`, which apply to
   * every document. Quarto reports their matches only when a document is
   * inspected, unlike those under `project:`.
   */
  configDeclaresResources(): boolean {
    return declaresResources(this.data.project?.config ?? this.data.config);
  }

  prePostRenderFiles(): string[] {
    const files: string[] = [];
    const projectConfig = this.data.config?.project;
    const altProjectConfig = this.data.project?.config?.project;
    if (projectConfig?.["pre-render"]) {
      files.push(...projectConfig["pre-render"]);
    }
    if (altProjectConfig?.["pre-render"]) {
      files.push(...altProjectConfig["pre-render"]);
    }
    if (projectConfig?.["post-render"]) {
      files.push(...projectConfig["post-render"]);
    }
    if (altProjectConfig?.["post-render"]) {
      files.push(...altProjectConfig["post-render"]);
    }
    return files;
  }

  /**
   * Every file Quarto needs to render what was inspected, as absolute paths.
   * Some may be outside the project, such as extensions that ship with Quarto.
   */
  projectRequiredFiles(): string[] {
    return [
      ...this.inputFiles(),
      ...this.resources(),
      ...this.configResources(),
      ...this.prePostRenderFiles(),
    ]
      .map((file) => this.resolve(file))
      .concat(this.fileInfoResources(), this.includeFiles());
  }

  // Quarto reports paths either absolute or relative to the project directory
  private resolve(file: string): string {
    return path.resolve(this.projectDir ?? this.baseDir, file);
  }

  getTitle(entrypointName: string): string {
    const isValidTitle = (title?: string): title is string =>
      title !== undefined && title !== "" && title !== entrypointName;

    const htmlTitle = this.data.formats?.html?.metadata?.title;
    if (isValidTitle(htmlTitle)) {
      return htmlTitle;
    }
    const revealjsTitle = this.data.formats?.revealjs?.metadata?.title;
    if (isValidTitle(revealjsTitle)) {
      return revealjsTitle;
    }
    const dashboardTitle = this.data.formats?.dashboard?.metadata?.title;
    if (isValidTitle(dashboardTitle)) {
      return dashboardTitle;
    }
    const websiteTitle = this.data.config?.website?.title;
    if (isValidTitle(websiteTitle)) {
      return websiteTitle;
    }
    const projectTitle = this.data.config?.project?.title;
    if (isValidTitle(projectTitle)) {
      return projectTitle;
    }
    const altWebsiteTitle = this.data.project?.config?.website?.title;
    if (isValidTitle(altWebsiteTitle)) {
      return altWebsiteTitle;
    }
    const altProjectTitle = this.data.project?.config?.project?.title;
    if (isValidTitle(altProjectTitle)) {
      return altProjectTitle;
    }
    return "";
  }

  /**
   * Return the companion `*_files/` assets directory for an HTML file,
   * or undefined if it does not exist on disk.
   */
  async fileAssetsDir(htmlFilePath: string): Promise<string | undefined> {
    const stem = path.basename(htmlFilePath, ".html");
    const assetsDir = path.join(path.dirname(htmlFilePath), stem + "_files");
    try {
      const stat = await fs.stat(assetsDir);
      if (stat.isDirectory()) {
        return assetsDir;
      }
    } catch (err: unknown) {
      logger.debug(
        `[quarto] could not stat assets directory ${assetsDir}: ${err}`,
      );
    }
    return undefined;
  }

  /**
   * Generate a list of HTML file paths corresponding to the input files.
   */
  htmlPathsFromInputList(baseDir: string): string[] {
    return this.inputFiles().map((file) => {
      const abs = path.isAbsolute(file) ? file : path.join(baseDir, file);
      const dir = path.dirname(abs);
      const stem = path.basename(abs, path.extname(abs));
      return path.join(dir, stem + ".html");
    });
  }

  /**
   * Find an index.html from the input files.
   */
  indexHTMLFilepath(baseDir: string): string | undefined {
    for (const file of this.inputFiles()) {
      if (file.includes("index.")) {
        const abs = path.isAbsolute(file) ? file : path.join(baseDir, file);
        const dir = path.dirname(abs);
        const stem = path.basename(abs, path.extname(abs));
        return path.join(dir, stem + ".html");
      }
    }
    return undefined;
  }
}
