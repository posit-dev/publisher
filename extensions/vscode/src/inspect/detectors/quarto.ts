// Copyright (C) 2026 by Posit Software, PBC.

import * as path from "path";
import * as fs from "fs/promises";
import * as yaml from "js-yaml";
import { execFile } from "child_process";
import { promisify } from "util";
import { ContentType } from "src/api/types/configurations";
import { logger } from "src/logging";
import { ContentTypeDetector, PartialConfig } from "../types";
import { globDir } from "../helpers/globDir";
import { detectMarkdownLanguagesInContent } from "../helpers/markdownLanguages";
import {
  hasQuartoScriptFrontmatter,
  ScriptLanguage,
} from "../helpers/quartoScriptFrontmatter";
import { findLinkedResources } from "../helpers/resourceFinder";
import { resolveQuartoBinary } from "src/utils/quartoBinary";
import { declaresResources, QuartoInspectOutput } from "./quartoInspectOutput";

const execFileAsync = promisify(execFile);

const specialYmlFiles = [
  "_quarto.yml",
  "_quarto.yaml",
  "_metadata.yml",
  "_metadata.yaml",
  "_brand.yml",
  "_brand.yaml",
];

// Fallback version used when `quarto inspect` is unavailable (e.g. quarto not
// installed). Matches the latest stable release at the time this detector was
// written. The exact value is non-critical — Connect uses it only as a hint.
export const defaultQuartoVersion = "1.7.34";

const quartoSuffixes = [".qmd", ".Rmd", ".ipynb", ".R", ".py", ".jl", ".md"];
const quartoSuffixesLower = quartoSuffixes.map((s) => s.toLowerCase());

// Shared across the entrypoints of one inferType call, so that a project
// configured for each of its pages is inspected and scanned once
interface InferContext {
  // `quarto inspect` runs by path, whether they succeed or fail
  inspections: Map<string, Promise<QuartoInspectOutput>>;
  // findLinkedResources results by the files scanned
  linkedResources: Map<string, Promise<string[]>>;
}

// What `quarto inspect` reports for everything Connect renders for an
// entrypoint, and the _metadata.yml files that it doesn't report
interface RenderedContent {
  outputs: QuartoInspectOutput[];
  metadataFiles: string[];
}

// How many `quarto inspect` processes to run at once
const maxConcurrentInspects = 4;

// Quarto may report a path with a differently cased drive letter
function inspectCacheKey(inspectPath: string): string {
  const key = path.resolve(inspectPath);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

function isQuartoShiny(metadata: {
  runtime?: string;
  server?: unknown;
}): boolean {
  if (metadata.runtime === "shiny" || metadata.server === "shiny") {
    return true;
  }
  if (
    typeof metadata.server === "object" &&
    metadata.server !== null &&
    "type" in metadata.server &&
    metadata.server.type === "shiny"
  ) {
    return true;
  }
  return false;
}

// Compares paths the way the platform does: on Windows, ignoring case, since
// VS Code lowercases the drive letter that Quarto may report in uppercase
function isSamePath(a: string, b: string): boolean {
  return path.relative(a, b) === "";
}

// Whether a path is dir itself or inside it, by the same rules as isSamePath
function isInside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

const metadataFileNames = ["_metadata.yml", "_metadata.yaml"];

const languageScanSuffixes = [".qmd", ".md", ".rmd"];

/**
 * The _metadata.yml files that apply to the given documents, which are those
 * in each document's directory and the directories above it up to the
 * project's, and the directories whose _metadata.yml has `resources:`.
 */
async function findDirectoryMetadata(
  projectDir: string,
  docs: string[],
): Promise<{ files: string[]; dirsDeclaringResources: string[] }> {
  const dirs = new Set<string>();
  for (const doc of docs) {
    for (
      let dir = path.dirname(doc);
      isInside(projectDir, dir) && !dirs.has(dir);
      dir = path.dirname(dir)
    ) {
      dirs.add(dir);
      if (isSamePath(dir, projectDir)) {
        break;
      }
    }
  }

  const found = await Promise.all(
    [...dirs].flatMap((dir) =>
      metadataFileNames.map(async (name) => {
        const file = path.join(dir, name);
        let text: string;
        try {
          text = await fs.readFile(file, "utf-8");
        } catch {
          return undefined;
        }
        let options: unknown;
        try {
          options = yaml.load(text);
        } catch (err: unknown) {
          logger.debug(`[quarto] could not parse ${file}: ${err}`);
        }
        return { dir, file, declaresResources: declaresResources(options) };
      }),
    ),
  );
  const metadata = found.filter((m) => m !== undefined);
  return {
    files: metadata.map((m) => m.file),
    dirsDeclaringResources: metadata
      .filter((m) => m.declaresResources)
      .map((m) => m.dir),
  };
}

function isQuartoYaml(entrypointBase: string): boolean {
  return ["_quarto.yml", "_quarto.yaml"].includes(entrypointBase);
}

function isExpectedInspectFailure(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    if ("code" in err && err.code === "ENOENT") {
      return true;
    }
    if ("stderr" in err && typeof err.stderr === "string") {
      return err.stderr.includes("is not a valid Quarto input document");
    }
  }
  return false;
}

// Directories Quarto doesn't render from: hidden and `_`-prefixed ones
// (e.g. _site, _freeze, _extensions) are ignored by Quarto itself, and the
// rest hold environments or dependencies rather than project content.
const skippedQmdDirs = new Set(["node_modules", "renv", "venv", "env"]);

function isSkippedQmdDir(name: string): boolean {
  return (
    name.startsWith(".") || name.startsWith("_") || skippedQmdDirs.has(name)
  );
}

// Recursively find the .qmd files a Quarto project would render.
async function findProjectQmdFiles(baseDir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        if (entry.toLowerCase().endsWith(".qmd")) {
          results.push(fullPath.replace(/\\/g, "/"));
        }
      } else if (stat.isDirectory() && !isSkippedQmdDir(entry)) {
        await walk(fullPath);
      }
    }
  }

  await walk(baseDir);
  results.sort();
  return results;
}

export class QuartoDetector implements ContentTypeDetector {
  async inferType(
    baseDir: string,
    entrypoint?: string,
  ): Promise<PartialConfig[]> {
    // The `quarto inspect` CLI does not accept _quarto.yml as a direct target.
    // Instead, pass the project directory which inspects the full project.
    const ctx: InferContext = {
      inspections: new Map(),
      linkedResources: new Map(),
    };
    if (entrypoint && isQuartoYaml(path.basename(entrypoint))) {
      const cfg = await this.configFromInspect(baseDir, baseDir, ctx);
      if (cfg) {
        // Override entrypoint to the directory dot (will be resolved later)
        cfg.entrypoint = ".";
        return [cfg];
      }
    }

    if (entrypoint) {
      const ext = path.extname(entrypoint).toLowerCase();
      if (!quartoSuffixesLower.includes(ext)) {
        return [];
      }
    }

    const configs: PartialConfig[] = [];
    const entrypointPaths = await this.findEntrypoints(baseDir);

    for (const epPath of entrypointPaths) {
      const relEntrypoint = path.basename(epPath);
      if (entrypoint && relEntrypoint !== entrypoint) {
        continue;
      }
      const cfg = await this.configFromInspect(baseDir, epPath, ctx);
      if (cfg) {
        configs.push(cfg);
      }
    }
    return configs;
  }

  private quartoInspect(
    baseDir: string,
    inspectPath: string,
    ctx: InferContext,
  ): Promise<QuartoInspectOutput> {
    const key = inspectCacheKey(inspectPath);
    let output = ctx.inspections.get(key);
    if (!output) {
      output = this.runQuartoInspect(baseDir, inspectPath);
      ctx.inspections.set(key, output);
    }
    return output;
  }

  private async runQuartoInspect(
    baseDir: string,
    inspectPath: string,
  ): Promise<QuartoInspectOutput> {
    const quarto = await resolveQuartoBinary();
    const { stdout } = await execFileAsync(quarto, ["inspect", inspectPath], {
      timeout: 30_000,
    });
    return new QuartoInspectOutput(stdout, baseDir);
  }

  /**
   * Like quartoInspect, but a failure is logged, once per path, and returns
   * undefined, for an inspection that adds to what the entrypoint's own
   * inspection reports.
   */
  private async quartoInspectOptional(
    baseDir: string,
    inspectPath: string,
    ctx: InferContext,
    consequence: string,
  ): Promise<QuartoInspectOutput | undefined> {
    const firstAttempt = !ctx.inspections.has(inspectCacheKey(inspectPath));
    try {
      return await this.quartoInspect(baseDir, inspectPath, ctx);
    } catch (err: unknown) {
      if (firstAttempt) {
        logger.warn(
          `[quarto] quarto inspect failed for ${inspectPath}, so ${consequence}: ${err}`,
        );
      }
      return undefined;
    }
  }

  /**
   * Inspect everything Connect renders for this entrypoint, which for a page
   * of a project is the whole project. If inspecting more than the entrypoint
   * fails, what the entrypoint's inspection reports is used alone.
   */
  private async inspectRenderedContent(
    baseDir: string,
    inspectOutput: QuartoInspectOutput,
    ctx: InferContext,
  ): Promise<RenderedContent> {
    // Inspecting a page reports only that page's engines and includes
    const projectDir = inspectOutput.projectDir;
    const inspectProject =
      inspectOutput.isInProject &&
      projectDir !== undefined &&
      isSamePath(projectDir, baseDir);
    const projectOutput = inspectProject
      ? ((await this.quartoInspectOptional(
          baseDir,
          baseDir,
          ctx,
          "the configuration covers only what inspecting the page reports",
        )) ?? inspectOutput)
      : inspectOutput;

    // Quarto doesn't report the _metadata.yml files of a project's
    // directories, which hold options for the documents in them
    const inputs = projectOutput
      .inputPaths()
      .filter((doc) => isInside(baseDir, doc));
    const metadata =
      projectOutput.isInProject && projectDir !== undefined
        ? await findDirectoryMetadata(projectDir, inputs)
        : { files: [], dirsDeclaringResources: [] };

    // Quarto expands `resources:` globs that are outside `project:`, whether
    // in a document's front matter, a _metadata.yml or _quarto.yml, only when
    // a document they apply to is inspected
    const docsByKey = new Map<string, string>();
    const addDoc = (doc: string) => docsByKey.set(inspectCacheKey(doc), doc);
    projectOutput
      .documentsDeclaringResources()
      .filter((doc) => isInside(baseDir, doc))
      .forEach(addDoc);
    const allDeclare = projectOutput.configDeclaresResources();
    inputs
      .filter(
        (doc) =>
          allDeclare ||
          metadata.dirsDeclaringResources.some((dir) => isInside(dir, doc)),
      )
      .forEach(addDoc);

    // Each inspection is a Quarto process, so run only a few at a time
    const outputs = [projectOutput];
    const docs = [...docsByKey.values()];
    for (let i = 0; i < docs.length; i += maxConcurrentInspects) {
      const docOutputs = await Promise.all(
        docs
          .slice(i, i + maxConcurrentInspects)
          .map((doc) =>
            this.quartoInspectOptional(
              baseDir,
              doc,
              ctx,
              "files matched by its `resources:` are not included",
            ),
          ),
      );
      for (const docOutput of docOutputs) {
        if (docOutput) {
          outputs.push(docOutput);
        }
      }
    }
    return { outputs, metadataFiles: metadata.files };
  }

  private async configFromInspect(
    baseDir: string,
    inspectPath: string,
    ctx: InferContext,
  ): Promise<PartialConfig | undefined> {
    let inspectOutput: QuartoInspectOutput;
    try {
      inspectOutput = await this.quartoInspect(baseDir, inspectPath, ctx);
      logger.debug(`[quarto] quarto inspect succeeded for ${inspectPath}`);
    } catch (err: unknown) {
      const expected = isExpectedInspectFailure(err);
      const log = expected ? logger.debug : logger.warn;
      log(
        `[quarto] quarto inspect failed for ${inspectPath}, attempting fallback: ${err}`,
      );
      const fallbackCfg = await this.genNonInspectConfig(baseDir, inspectPath);
      if (fallbackCfg) {
        logger.info(
          `[quarto] generated configuration without quarto binary inspection: ${inspectPath}`,
        );
      } else {
        log(
          `[quarto] could not identify Quarto project by files context: ${inspectPath}`,
        );
      }
      return fallbackCfg;
    }

    const rendered = await this.inspectRenderedContent(
      baseDir,
      inspectOutput,
      ctx,
    );

    const relEntrypoint =
      inspectPath === baseDir ? "." : path.basename(inspectPath);

    const cfg: PartialConfig = {
      type: ContentType.QUARTO_STATIC,
      entrypoint: relEntrypoint,
    };

    cfg.title = inspectOutput.getTitle(relEntrypoint);

    // Determine content type: shiny or static
    if (
      isQuartoShiny(inspectOutput.htmlMetadata) ||
      isQuartoShiny(inspectOutput.revealjsMetadata) ||
      isQuartoShiny(inspectOutput.dashboardMetadata)
    ) {
      logger.info(`[quarto] detected Quarto Shiny content: ${relEntrypoint}`);
      cfg.type = ContentType.QUARTO_SHINY;
    }

    // Which files are needed, which engines render them and which languages
    // their code cells use come from `quarto inspect`
    cfg.files = await this.collectProjectFiles(baseDir, cfg, rendered);

    // Quarto doesn't report what documents merely reference, such as images
    // and the data files that code reads, so find those in the documents
    const discoveredAssets = await this.linkedResources(
      baseDir,
      cfg.files,
      ctx,
    );
    cfg.files.push(...discoveredAssets);

    const outputs = rendered.outputs;
    const engines = new Set(outputs.flatMap((output) => output.engines));
    const needsJupyter = outputs.some((output) => this.needsPython(output));
    if (needsJupyter) {
      engines.add("jupyter");
    }
    // A knitr document can run `{python}` cells through reticulate: that
    // needs Python, though not the jupyter engine
    const cellLanguages = await this.codeCellLanguages(
      baseDir,
      inspectPath,
      outputs,
    );
    if (needsJupyter || cellLanguages.has("python")) {
      cfg.python = {};
    }
    if (outputs.some((output) => this.needsR(output))) {
      cfg.r = {};
      engines.add("knitr");
    }

    cfg.quarto = {
      version: inspectOutput.version,
      engines: [...engines].sort(),
    };

    // Include static alternative for non-Shiny content
    if (cfg.type !== ContentType.QUARTO_SHINY) {
      const alt = await this.buildStaticAlternative(
        baseDir,
        cfg,
        inspectOutput,
      );
      if (alt) {
        logger.debug(
          `[quarto] generated static alternative with entrypoint: ${alt.entrypoint}`,
        );
        cfg.alternatives = [alt];
      }
    }

    return cfg;
  }

  /**
   * Languages of the code cells of the documents rendered. Quarto before 1.5
   * doesn't report code cells, so then they are found in the documents.
   */
  private async codeCellLanguages(
    baseDir: string,
    inspectPath: string,
    outputs: QuartoInspectOutput[],
  ): Promise<Set<string>> {
    const languages = new Set(
      outputs.flatMap((output) => [...output.codeCellLanguages()]),
    );
    const unreported = outputs.filter((output) => !output.reportsCodeCells);
    if (unreported.length === 0) {
      return languages;
    }
    const docs = new Set([
      inspectPath,
      ...unreported.flatMap((output) => output.inputPaths()),
    ]);
    for (const doc of docs) {
      const ext = path.extname(doc).toLowerCase();
      if (!languageScanSuffixes.includes(ext) || !isInside(baseDir, doc)) {
        continue;
      }
      try {
        const langs = detectMarkdownLanguagesInContent(
          await fs.readFile(doc, "utf-8"),
        );
        if (langs.needsPython) {
          languages.add("python");
        }
        if (langs.needsR) {
          languages.add("r");
        }
      } catch (err: unknown) {
        logger.debug(
          `[quarto] could not read file for language detection: ${doc}: ${err}`,
        );
      }
    }
    return languages;
  }

  // findLinkedResources, once for each set of files
  private linkedResources(
    baseDir: string,
    files: string[],
    ctx: InferContext,
  ): Promise<string[]> {
    const key = files.join("\n");
    let found = ctx.linkedResources.get(key);
    if (!found) {
      found = findLinkedResources(baseDir, files);
      ctx.linkedResources.set(key, found);
    }
    return found;
  }

  private needsPython(inspectOutput: QuartoInspectOutput): boolean {
    if (inspectOutput.engines.includes("jupyter")) {
      return true;
    }
    for (const script of inspectOutput.prePostRenderFiles()) {
      if (script.toLowerCase().endsWith(".py")) {
        return true;
      }
    }
    return false;
  }

  private needsR(inspectOutput: QuartoInspectOutput): boolean {
    if (inspectOutput.engines.includes("knitr")) {
      return true;
    }
    for (const script of inspectOutput.prePostRenderFiles()) {
      if (script.toLowerCase().endsWith(".r")) {
        return true;
      }
    }
    return false;
  }

  private async collectProjectFiles(
    baseDir: string,
    cfg: PartialConfig,
    rendered: RenderedContent,
  ): Promise<string[]> {
    const files: string[] = [];
    const requiredFiles = new Set([
      ...rendered.outputs.flatMap((output) => output.projectRequiredFiles()),
      ...rendered.metadataFiles,
    ]);
    // Files the documents themselves name, rather than Quarto's own
    const referencedFiles = new Set(
      rendered.outputs.flatMap((output) => [
        ...output.includeFiles(),
        ...output.fileInfoResources(),
      ]),
    );
    for (const file of requiredFiles) {
      // Quarto lists some of its own files, such as the extensions it ships
      // with, by absolute path. Only files in the project can be bundled.
      if (!isInside(baseDir, file)) {
        if (referencedFiles.has(file)) {
          logger.warn(
            `[quarto] not deploying ${file}, which a document includes or lists in resource_files: it is outside ${baseDir}`,
          );
        } else {
          logger.debug(
            `[quarto] skipping file outside the project directory: ${file}`,
          );
        }
        continue;
      }

      const relPath = path.relative(baseDir, file).split(path.sep).join("/");
      // Skip files within _extensions directory (handled separately)
      if (relPath.startsWith("_extensions")) {
        continue;
      }
      files.push(`/${relPath}`);
    }

    await this.includeSpecialYmlFiles(baseDir, files, cfg);
    await this.includeExtensionsDir(baseDir, files);

    // Quarto can report the same file more than once, e.g. as a `resources:`
    // match and in a document's `resource_files`, or in more than one output
    return [...new Set(files)];
  }

  private async includeSpecialYmlFiles(
    baseDir: string,
    files: string[],
    cfg: PartialConfig,
  ): Promise<void> {
    for (const filename of specialYmlFiles) {
      const filePath = path.join(baseDir, filename);
      try {
        await fs.access(filePath);
        files.push(`/${filename}`);
        // Update entrypoint to keep the original _quarto.* file
        if (cfg.entrypoint === ".") {
          cfg.entrypoint = filename;
        }
      } catch {
        // File doesn't exist — not an error, just skip
      }
    }
  }

  private async includeExtensionsDir(
    baseDir: string,
    files: string[],
  ): Promise<void> {
    const extensionsDir = path.join(baseDir, "_extensions");
    try {
      const stat = await fs.stat(extensionsDir);
      if (stat.isDirectory()) {
        logger.debug("[quarto] including _extensions directory");
        files.push("/_extensions");
      }
    } catch (err: unknown) {
      logger.debug(`[quarto] could not check _extensions directory: ${err}`);
    }
  }

  // Builds an HTML alternative config that represents the pre-rendered static
  // output of a Quarto project. Two strategies are tried:
  //   1. If the project declares an output-dir (e.g. "_site"), point at that
  //      directory and resolve the HTML entrypoint within it.
  //   2. Otherwise, derive HTML filenames from the input file list (e.g.
  //      "doc.qmd" → "doc.html").
  private async buildStaticAlternative(
    baseDir: string,
    cfg: PartialConfig,
    inspectOutput: QuartoInspectOutput,
  ): Promise<PartialConfig | undefined> {
    const ext = path.extname(cfg.entrypoint).toLowerCase();
    // Script entrypoints (.R, .py) don't produce standalone HTML output
    if (ext === ".r" || ext === ".py") {
      return undefined;
    }

    const outputDir = inspectOutput.outputDir();
    if (outputDir) {
      return this.staticConfigFromOutputDir(baseDir, cfg, inspectOutput);
    }

    return await this.staticConfigFromFilesLookup(baseDir, cfg, inspectOutput);
  }

  // Strategy 1: The project has an explicit output-dir (e.g. "_site" for
  // website projects). The whole directory is included as a file entry, and
  // the HTML entrypoint is resolved differently depending on whether the
  // source entrypoint is a directory/yaml config or a regular file.
  private staticConfigFromOutputDir(
    baseDir: string,
    cfg: PartialConfig,
    inspectOutput: QuartoInspectOutput,
  ): PartialConfig | undefined {
    const outputDir = inspectOutput.outputDir();

    const staticCfg: PartialConfig = {
      type: ContentType.HTML,
      entrypoint: "",
      title: cfg.title,
      source: this.renderSource(cfg),
      files: [`/${outputDir}`],
    };

    // For directory/yaml entrypoints, find an index or first input file
    if (isQuartoYaml(cfg.entrypoint) || cfg.entrypoint === ".") {
      const indexFile = inspectOutput.indexHTMLFilepath(baseDir);
      if (indexFile) {
        const relIndex = path.relative(baseDir, indexFile);
        staticCfg.entrypoint = path.join(outputDir, relIndex);
      } else {
        const htmlFiles = inspectOutput.htmlPathsFromInputList(baseDir);
        if (htmlFiles.length > 0) {
          const firstHtml = htmlFiles[0];
          if (firstHtml) {
            const relFirst = path.relative(baseDir, firstHtml);
            staticCfg.entrypoint = path.join(outputDir, relFirst);
          }
        }
      }
    } else {
      // Standard entrypoint: compute its HTML version in output dir
      const stem = path.basename(cfg.entrypoint, path.extname(cfg.entrypoint));
      staticCfg.entrypoint = path.join(outputDir, stem + ".html");
    }

    return staticCfg;
  }

  // Strategy 2: No output-dir declared. Derive HTML filenames directly from
  // the input file list by replacing each file's extension with ".html".
  // The first input file becomes the entrypoint.
  private async staticConfigFromFilesLookup(
    baseDir: string,
    cfg: PartialConfig,
    inspectOutput: QuartoInspectOutput,
  ): Promise<PartialConfig | undefined> {
    const files: string[] = [];
    let entrypoint = "";

    const inputFiles = inspectOutput.inputFiles();
    for (const file of inputFiles) {
      const stem = path.basename(file, path.extname(file));
      const htmlFile = stem + ".html";

      if (!entrypoint) {
        entrypoint = htmlFile;
      }
      files.push(`/${htmlFile}`);

      // Include any accompanying *_files directory for each HTML file.
      const htmlAbsPath = path.join(baseDir, htmlFile);
      const assetsDir = await inspectOutput.fileAssetsDir(htmlAbsPath);
      if (assetsDir) {
        const relAssetsDir = path.relative(baseDir, assetsDir);
        logger.debug(`[quarto] including companion directory: ${relAssetsDir}`);
        files.push(`/${relAssetsDir}`);
      }
    }

    if (files.length === 0) {
      return undefined;
    }

    const discoveredAssets = await findLinkedResources(baseDir, files);
    files.push(...discoveredAssets);

    return {
      type: ContentType.HTML,
      entrypoint,
      title: cfg.title,
      source: this.renderSource(cfg),
      files,
    };
  }

  private renderSource(cfg: PartialConfig): string {
    if (cfg.entrypoint === ".") {
      return "_quarto.yml";
    }
    return cfg.entrypoint;
  }

  private async findEntrypoints(baseDir: string): Promise<string[]> {
    const results = await Promise.all(
      quartoSuffixes.map((suffix) =>
        globDir(baseDir, "*" + suffix, { nocase: true }),
      ),
    );

    return results.flat();
  }

  private async genNonInspectConfig(
    baseDir: string,
    inspectPath: string,
  ): Promise<PartialConfig | undefined> {
    // Check if _quarto.yml or _quarto.yaml exists
    let quartoYmlExists = false;
    for (const name of ["_quarto.yml", "_quarto.yaml"]) {
      try {
        await fs.access(path.join(baseDir, name));
        quartoYmlExists = true;
        break;
      } catch {
        // doesn't exist
      }
    }

    const ext = path.extname(inspectPath).toLowerCase();

    // Bare .R/.py scripts aren't recognized by _quarto.yml presence, since
    // scripts aren't part of a Quarto project — they carry their own
    // frontmatter instead. Detect that frontmatter directly rather than
    // falling through to the extension allowlist below.
    if (ext === ".r" || ext === ".py") {
      return this.genScriptConfig(baseDir, inspectPath, ext);
    }

    if (
      !quartoYmlExists &&
      ext !== ".qmd" &&
      ext !== ".ipynb" &&
      ext !== ".rmd" &&
      ext !== ".md"
    ) {
      return undefined;
    }

    const relEntrypoint =
      inspectPath === baseDir ? "." : path.basename(inspectPath);

    logger.debug(
      `[quarto] attempting fallback file-based detection for ${relEntrypoint}`,
    );

    const files: string[] = [];
    const cfg: PartialConfig = {
      type: ContentType.QUARTO_STATIC,
      entrypoint: relEntrypoint,
      quarto: {
        version: defaultQuartoVersion,
      },
      files,
    };

    // Standalone Jupyter notebooks need Python and the jupyter engine
    if (ext === ".ipynb") {
      cfg.python = {};
      cfg.quarto = { version: defaultQuartoVersion, engines: ["jupyter"] };
      files.push(`/${relEntrypoint}`);
      const assets = await findLinkedResources(baseDir, files);
      files.push(...assets);
      return cfg;
    }

    // Standalone RMarkdown files need R and the knitr engine
    if (ext === ".rmd") {
      cfg.r = {};
      cfg.quarto = { version: defaultQuartoVersion, engines: ["knitr"] };
      files.push(`/${relEntrypoint}`);
      const assets = await findLinkedResources(baseDir, files);
      files.push(...assets);
      return cfg;
    }

    // Standalone Markdown files use the markdown engine (no Python or R)
    if (ext === ".md") {
      cfg.quarto = { version: defaultQuartoVersion, engines: ["markdown"] };
      files.push(`/${relEntrypoint}`);
      const assets = await findLinkedResources(baseDir, files);
      files.push(...assets);
      return cfg;
    }

    // Include .qmd files
    const qmdFiles = await globDir(baseDir, "*.qmd");
    for (const qmdPath of qmdFiles) {
      const relPath = path.basename(qmdPath);
      files.push(`/${relPath}`);
    }

    // Without `quarto inspect` there's no engine list, so infer R/Python
    // needs from code chunks. A project renders every .qmd, including those
    // in subdirectories (e.g. book chapters); a standalone document renders
    // only the entrypoint.
    const scanPaths = quartoYmlExists ? await findProjectQmdFiles(baseDir) : [];
    if (inspectPath !== baseDir && !scanPaths.includes(inspectPath)) {
      scanPaths.push(inspectPath);
    }
    const langs = await this.detectLanguagesInFiles(scanPaths);
    const engines: string[] = [];
    if (langs.needsPython) {
      cfg.python = {};
      engines.push("jupyter");
    }
    if (langs.needsR) {
      cfg.r = {};
      engines.push("knitr");
    }
    if (engines.length > 0) {
      cfg.quarto = { version: defaultQuartoVersion, engines: engines.sort() };
    }

    // Include special yml files
    await this.includeSpecialYmlFiles(baseDir, files, cfg);

    const assets = await findLinkedResources(baseDir, files);
    files.push(...assets);

    return cfg;
  }

  private async detectLanguagesInFiles(
    filePaths: string[],
  ): Promise<{ needsR: boolean; needsPython: boolean }> {
    let needsR = false;
    let needsPython = false;
    for (const filePath of filePaths) {
      try {
        const content = await fs.readFile(filePath, "utf-8");
        const langs = detectMarkdownLanguagesInContent(content);
        needsR = needsR || langs.needsR;
        needsPython = needsPython || langs.needsPython;
      } catch (err: unknown) {
        logger.debug(
          `[quarto] could not read file for language detection: ${filePath}: ${err}`,
        );
      }
    }
    return { needsR, needsPython };
  }

  // Fallback detection for a bare .R/.py script (no _quarto.yml, so it's not
  // part of a Quarto project): only recognized as Quarto content if it
  // already carries the frontmatter Connect needs to render it. Produces the
  // same shape as the manual "Script" picker (inspectManualScript in
  // ../index.ts).
  private async genScriptConfig(
    baseDir: string,
    inspectPath: string,
    ext: ".r" | ".py",
  ): Promise<PartialConfig | undefined> {
    const language: ScriptLanguage = ext === ".r" ? "r" : "python";
    const relEntrypoint = path.basename(inspectPath);

    let content: string;
    try {
      content = await fs.readFile(inspectPath, "utf-8");
    } catch (err: unknown) {
      logger.debug(
        `[quarto] could not read script for frontmatter detection: ${inspectPath}: ${err}`,
      );
      return undefined;
    }

    if (!hasQuartoScriptFrontmatter(content, language)) {
      return undefined;
    }
    logger.debug(
      `[quarto] detected Quarto script frontmatter: ${relEntrypoint}`,
    );

    const files = [`/${relEntrypoint}`];
    const cfg: PartialConfig = {
      type: ContentType.QUARTO_STATIC,
      entrypoint: relEntrypoint,
      quarto: {
        version: defaultQuartoVersion,
        engines: [language === "r" ? "knitr" : "jupyter"],
      },
      files,
    };
    if (language === "r") {
      cfg.r = {};
    } else {
      cfg.python = {};
    }

    const assets = await findLinkedResources(baseDir, files);
    files.push(...assets);

    return cfg;
  }
}
