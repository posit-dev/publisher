// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";
import {
  ConfigurationDetails,
  ConfigurationInspectionResult,
  ContentType,
} from "src/api/types/configurations";
import { logger } from "src/logging";
import { ProductType } from "src/api/types/contentRecords";
import { runDetectors } from "./detectorRunner";
import {
  isPythonContentType,
  isQuartoContentType,
  isRRequiredContentType,
  normalizeConfig,
  NormalizedConfig,
} from "./normalize";
import { sortConfigs } from "./sorting";
import { InspectOptions, PartialConfig } from "./types";
import { defaultQuartoVersion } from "./detectors/quarto";
import { ScriptLanguage } from "./helpers/quartoScriptFrontmatter";
import {
  entrypointFile,
  isShinyExpressEntrypoint,
  shinyExpressEntrypoint,
} from "src/api/types/entrypoint";
import { parsePythonImports } from "./projectRoot";

export type { ScriptLanguage };

export const CONFIG_SCHEMA_URL =
  "https://cdn.posit.co/publisher/schemas/posit-publishing-schema-v3.json";

// Convert a raw PartialConfig alternative into a ConfigurationDetails.
// Alternatives get $schema and validate, plus the fields set by the detector
// (type, title, source, entrypoint, files). They are NOT normalized (no
// comments, no interpreter detection, no productType).
function alternativeToDetails(alt: PartialConfig): ConfigurationDetails {
  return {
    $schema: CONFIG_SCHEMA_URL,
    type: alt.type,
    entrypoint: alt.entrypoint,
    title: alt.title,
    source: alt.source,
    files: alt.files,
    validate: true,
    productType: "" as ProductType,
  };
}

function toConfigurationDetails(
  normalized: NormalizedConfig,
): ConfigurationDetails {
  return {
    $schema: CONFIG_SCHEMA_URL,
    type: normalized.type,
    entrypoint: normalized.entrypoint,
    entrypointObjectRef: normalized.entrypointObjectRef,
    title: normalized.title,
    source: normalized.source,
    hasParameters: normalized.hasParameters,
    files: normalized.files,
    python: normalized.python,
    r: normalized.r,
    quarto: normalized.quarto,
    comments: normalized.comments,
    validate: true,
    productType: ProductType.CONNECT,
    alternatives: normalized.alternatives?.map(alternativeToDetails),
  };
}

/**
 * Inspect a project directory to detect content types and return configuration suggestions.
 */
export function inspectProject(
  options: InspectOptions,
): Promise<ConfigurationInspectionResult[]> {
  const { projectDir, pythonPath, rPath, entrypoint, recursive, relativeDir } =
    options;
  const mode = recursive ? "recursive" : "single";
  logger.info(`[inspect] starting inspection of ${projectDir} (mode=${mode})`);

  if (recursive) {
    return inspectRecursive(projectDir, pythonPath, rPath, entrypoint);
  }

  return inspectSingleDir(
    projectDir,
    pythonPath,
    rPath,
    entrypoint,
    relativeDir,
  );
}

async function inspectSingleDir(
  projectDir: string,
  pythonPath?: string,
  rPath?: string,
  entrypoint?: string,
  relativeDir?: string,
): Promise<ConfigurationInspectionResult[]> {
  const configs = await runDetectors(projectDir, entrypoint);

  const results: ConfigurationInspectionResult[] = [];
  for (const cfg of configs) {
    const normalized = await normalizeConfig(
      cfg,
      projectDir,
      pythonPath,
      rPath,
      entrypoint,
    );
    results.push({
      configuration: toConfigurationDetails(normalized),
      projectDir: relativeDir ?? ".",
    });
  }
  logger.info(
    `[inspect] inspection complete, found ${results.length} configuration(s)`,
  );
  return results;
}

/**
 * Build a configuration for an entrypoint using a content type chosen manually
 * by the user, rather than one produced by a detector. Used when detection
 * could not determine a content type (`ContentType.UNKNOWN`) and the user was
 * prompted to pick one from the list of valid types. Fills in the same
 * placeholder sections (`python`, `r`, `quarto`) that a detector would have
 * set, so the resulting configuration is valid per the schema and behaves as
 * if it had been detected automatically.
 */
export async function inspectManualContentType(
  options: InspectOptions,
  type: ContentType,
): Promise<ConfigurationInspectionResult> {
  const { projectDir, pythonPath, rPath, entrypoint, relativeDir } = options;

  const cfg: PartialConfig = {
    type,
    entrypoint: entrypoint ?? "",
  };
  if (isPythonContentType(type)) {
    cfg.python = {};
  }
  if (isRRequiredContentType(type)) {
    cfg.r = {};
  }
  if (isQuartoContentType(type)) {
    cfg.quarto = { version: defaultQuartoVersion };
  }

  const normalized = await normalizeConfig(
    cfg,
    projectDir,
    pythonPath,
    rPath,
    entrypoint,
  );
  return {
    configuration: toConfigurationDetails(normalized),
    projectDir: relativeDir ?? ".",
  };
}

/**
 * Build a configuration for rendering a bare R or Python script as a Quarto
 * document, for the "Script" entry in the manual content-type picker
 * (getManualContentTypeQuickPicks). Unlike inspectManualContentType, this
 * always sets the `[quarto] engines` field, since a script is only valid
 * Quarto input with the right engine declared. Inserting the required
 * frontmatter into the script itself, if missing, is handled by the caller
 * (see quartoScriptFrontmatter.ts).
 */
export async function inspectManualScript(
  options: InspectOptions,
  language: ScriptLanguage,
): Promise<ConfigurationInspectionResult> {
  const { projectDir, pythonPath, rPath, entrypoint, relativeDir } = options;

  // A script is a single file, so its own name is a more natural default
  // title than the project directory name normalizeConfig would otherwise
  // fall back to.
  const cfg: PartialConfig = {
    type: ContentType.QUARTO_STATIC,
    entrypoint: entrypoint ?? "",
    title: entrypoint
      ? path.basename(entrypoint, path.extname(entrypoint))
      : undefined,
    quarto: {
      version: defaultQuartoVersion,
      engines: [language === "r" ? "knitr" : "jupyter"],
    },
  };
  if (language === "r") {
    cfg.r = {};
  } else {
    cfg.python = {};
  }

  const normalized = await normalizeConfig(
    cfg,
    projectDir,
    pythonPath,
    rPath,
    entrypoint,
  );
  return {
    configuration: toConfigurationDetails(normalized),
    projectDir: relativeDir ?? ".",
  };
}

export type RebaseOptions = {
  pythonPath?: string;
  rPath?: string;
};

async function isFile(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isDirectory();
  } catch {
    return false;
  }
}

// The `.py` files directly in a folder below the root, as paths relative to
// the root with forward slashes.
async function pythonFilesIn(
  absRoot: string,
  relFolder: string,
): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(path.join(absRoot, ...relFolder.split("/")));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".py"))
    .map((name) => path.posix.join(relFolder, name));
}

/**
 * Find the local modules that the given files import and that are outside
 * `entryFolder`, as paths relative to the root: `utils.py` or `shared` for
 * `import utils` or `import shared.x`, and `pkg/other.py` for
 * `from pkg import other` when the entrypoint is in `pkg/app`. Modules inside
 * `entryFolder`, and the folders that contain it, are left out: the caller
 * includes those.
 */
async function importedModulesOutside(
  absRoot: string,
  entryFolder: string,
  relFiles: string[],
): Promise<string[]> {
  const dotted = new Set<string>();
  for (const relFile of relFiles) {
    let source: string;
    try {
      source = await fs.readFile(
        path.join(absRoot, ...relFile.split("/")),
        "utf-8",
      );
    } catch {
      continue;
    }
    for (const name of parsePythonImports(source).dotted) {
      dotted.add(name);
    }
  }

  const isEntryFolderOrAbove = (relPath: string) =>
    entryFolder === relPath ||
    entryFolder.startsWith(`${relPath}/`) ||
    relPath.startsWith(`${entryFolder}/`);

  const found = new Set<string>();
  for (const name of dotted) {
    const parts = name.split(".");
    // The longest prefix of the dotted name that is a module or a package.
    for (let k = parts.length; k >= 1; k--) {
      const relPath = parts.slice(0, k).join("/");
      if (isEntryFolderOrAbove(relPath)) {
        break;
      }
      if (await isFile(path.join(absRoot, ...parts.slice(0, k)) + ".py")) {
        found.add(`${relPath}.py`);
        break;
      }
      if (await isDirectory(path.join(absRoot, ...parts.slice(0, k)))) {
        found.add(relPath);
        break;
      }
    }
  }
  return [...found];
}

/**
 * Rebuild an inspection result for a Python entrypoint against a project
 * root above the entrypoint's folder. The content type stays as detected;
 * the rest is redone for the new root:
 *
 * - `projectDir` becomes the new root, so the configuration is written to
 *   `<root>/.posit/publish/`.
 * - `entrypoint` becomes the entrypoint's path relative to the new root.
 *   Shiny Express gets a `shiny.express.app:` reference to that path in
 *   `entrypointObjectRef`. (For other import-based types the caller sets the
 *   `module:object` reference; see entrypointObjectRef.)
 * - `files` lists the entrypoint's folder, so the modules next to it are
 *   included; any `__init__.py` files in the folders between the root and
 *   the entrypoint's folder; any other local modules that the `.py` files in
 *   the entrypoint's folder import, such as a `utils.py` at the root or
 *   another module of a parent package; and the dependency file found at the
 *   new root. Imports are followed one level: a module found this way that
 *   imports others brings only itself.
 * - The title stays as it was, based on the entrypoint's folder.
 * - The Python dependency and `rpy2` checks run again at the new root.
 *
 * @param result The inspection result for the entrypoint's own folder.
 * @param workspaceRoot Absolute path of the workspace root.
 * @param newRelRoot The new root, relative to the workspace root.
 */
export async function rebaseInspectionResult(
  result: ConfigurationInspectionResult,
  workspaceRoot: string,
  newRelRoot: string,
  options: RebaseOptions = {},
): Promise<ConfigurationInspectionResult> {
  const config = result.configuration;
  const oldFile = entrypointFile(config);
  if (!oldFile) {
    throw new Error("Cannot change the project root without an entrypoint.");
  }
  const toPosix = (p: string) =>
    path.posix.normalize(p.split(path.sep).join("/") || ".");
  const oldDir = toPosix(result.projectDir);
  const newDir = toPosix(newRelRoot);
  const entryRel = path.posix.join(oldDir, oldFile);
  const entryFromRoot = path.posix.relative(newDir, entryRel);
  if (entryFromRoot.startsWith("..") || path.posix.isAbsolute(entryFromRoot)) {
    throw new Error(
      `The project root ${newRelRoot} does not contain ${entryRel}.`,
    );
  }
  const absRoot = path.resolve(workspaceRoot, newDir);
  const entryFolder = path.posix.dirname(entryFromRoot);

  const files: string[] = [];
  if (entryFolder === ".") {
    files.push(`/${entryFromRoot}`);
  } else {
    files.push(`/${entryFolder}`);
    // __init__.py files between the root and the entrypoint's folder.
    const parts = entryFolder.split("/");
    for (let i = 1; i < parts.length; i++) {
      const initFile = path.posix.join(...parts.slice(0, i), "__init__.py");
      if (await isFile(path.join(absRoot, initFile))) {
        files.push(`/${initFile}`);
      }
    }
  }

  // Other local modules that the entrypoint or the modules next to it
  // import: a shared `utils.py` at the root, or another module of a parent
  // package, such as `pkg/other.py` for `pkg/app/server.py`.
  for (const modulePath of await importedModulesOutside(
    absRoot,
    entryFolder,
    await pythonFilesIn(absRoot, entryFolder),
  )) {
    files.push(`/${modulePath}`);
  }

  const partial: PartialConfig = {
    type: config.type,
    entrypoint: entryFromRoot,
    title: config.title,
    files: [...new Set(files)],
    python: {},
  };
  if (
    config.entrypointObjectRef &&
    isShinyExpressEntrypoint(config.entrypointObjectRef)
  ) {
    partial.entrypointObjectRef = shinyExpressEntrypoint(entryFromRoot);
  }

  const normalized = await normalizeConfig(
    partial,
    absRoot,
    options.pythonPath,
    options.rPath,
    entryFromRoot,
  );
  const details = toConfigurationDetails(normalized);
  details.productType = config.productType || details.productType;
  return {
    configuration: details,
    projectDir: newDir.split("/").join(path.sep),
  };
}

async function inspectRecursive(
  projectDir: string,
  pythonPath?: string,
  rPath?: string,
  entrypoint?: string,
): Promise<ConfigurationInspectionResult[]> {
  const allResults: ConfigurationInspectionResult[] = [];
  const allPartials: PartialConfig[] = [];

  await walkDirectory(projectDir, projectDir, async (dir, relDir) => {
    const configs = await runDetectors(dir, entrypoint);

    for (const cfg of configs) {
      if (cfg.type === ContentType.UNKNOWN) {
        continue;
      }
      const normalized = await normalizeConfig(
        cfg,
        dir,
        pythonPath,
        rPath,
        entrypoint,
      );
      allResults.push({
        configuration: toConfigurationDetails(normalized),
        projectDir: relDir,
      });
      allPartials.push(cfg);
    }
  });

  // Sort all results using the same logic
  if (allPartials.length > 0) {
    const sortedPartials = sortConfigs(allPartials, path.basename(projectDir));
    // Reorder results to match sorted partials
    const sortedResults: ConfigurationInspectionResult[] = [];
    for (const partial of sortedPartials) {
      const idx = allPartials.indexOf(partial);
      if (idx !== -1 && allResults[idx]) {
        sortedResults.push(allResults[idx]);
      }
    }
    logger.info(
      `[inspect] recursive inspection complete, found ${sortedResults.length} configuration(s)`,
    );
    return sortedResults;
  }
  logger.info(
    `[inspect] recursive inspection complete, found ${allResults.length} configuration(s)`,
  );
  return allResults;
}

// Directories to skip during recursive inspection.
const SKIP_DIRS = new Set([
  ".posit",
  ".git",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "env",
  "venv",
  ".Rproj.user",
  "renv",
  "packrat",
  ".quarto",
  ".ipynb_checkpoints",
  "rsconnect",
  "rsconnect-python",
]);

async function walkDirectory(
  baseDir: string,
  currentDir: string,
  callback: (dir: string, relDir: string) => Promise<void>,
): Promise<void> {
  const relDir = path.relative(baseDir, currentDir) || ".";

  await callback(currentDir, relDir);

  let entries: string[];
  try {
    entries = await fs.readdir(currentDir);
  } catch {
    return;
  }

  for (const entry of entries.sort()) {
    if (SKIP_DIRS.has(entry)) {
      continue;
    }
    const fullPath = path.join(currentDir, entry);
    try {
      const stat = await fs.stat(fullPath);
      if (stat.isDirectory()) {
        await walkDirectory(baseDir, fullPath, callback);
      }
    } catch {
      // Entry may have been deleted
    }
  }
}
