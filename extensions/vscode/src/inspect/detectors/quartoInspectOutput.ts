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
}

interface QuartoFilesData {
  input?: string[];
  // Files matched by `resources:` in the project config
  resources?: string[];
  configResources?: string[];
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
  dir?: string;
  project?: {
    dir?: string;
    engines?: string[];
    config?: QuartoProjectConfig;
    files?: QuartoFilesData;
  };
  engines?: string[];
  files?: QuartoFilesData;
  // Files matched by `resources:` in an inspected document's metadata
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
  fileInformation?: Record<
    string,
    {
      metadata?: {
        resource_files?: string[];
      };
    }
  >;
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

  constructor(jsonOutput: string) {
    this.data = JSON.parse(jsonOutput) as QuartoInspectData;
  }

  get version(): string {
    return this.data.quarto?.version ?? "";
  }

  /**
   * Engines needed to render the content. When a file inside a Quarto project
   * is inspected, the top-level `engines` covers only that file, but the
   * whole project is bundled and rendered, so include `project.engines` too.
   */
  get engines(): string[] {
    const engines = [...(this.data.engines ?? [])];
    for (const engine of this.data.project?.engines ?? []) {
      if (!engines.includes(engine)) {
        engines.push(engine);
      }
    }
    return engines;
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

  inputFiles(): string[] {
    if (this.data.files?.input) {
      return this.data.files.input;
    }
    if (this.data.project?.files?.input) {
      return this.data.project.files.input;
    }
    if (this.data.fileInformation) {
      return Object.keys(this.data.fileInformation);
    }
    return [];
  }

  configResources(): string[] {
    if (this.data.project?.files?.configResources) {
      return this.data.project.files.configResources;
    }
    if (this.data.files?.configResources) {
      return this.data.files.configResources;
    }
    return [];
  }

  /**
   * Files matched by `resources:` globs, which Quarto copies into the output
   * as-is. Covers both the project config and the inspected document.
   * Project files are under `project.files` when a file is inspected and
   * under top-level `files` when the project directory is; only one is set.
   */
  resources(): string[] {
    return [
      ...(this.data.project?.files?.resources ??
        this.data.files?.resources ??
        []),
      ...(this.data.resources ?? []),
    ];
  }

  fileInfoResources(): string[] {
    if (!this.data.fileInformation) {
      return [];
    }
    const result: string[] = [];
    for (const [file, fileInfo] of Object.entries(this.data.fileInformation)) {
      // Entries are relative to the document that declares them
      const docDir = path.dirname(file);
      for (const rf of fileInfo.metadata?.resource_files ?? []) {
        const resolved = path.isAbsolute(rf) ? rf : path.join(docDir, rf);
        if (!result.includes(resolved)) {
          result.push(resolved);
        }
      }
    }
    return result;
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

  projectRequiredFiles(): string[] {
    return [
      ...this.inputFiles(),
      ...this.resources(),
      ...this.configResources(),
      ...this.fileInfoResources(),
      ...this.prePostRenderFiles(),
    ];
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
