// Copyright (C) 2026 by Posit Software, PBC.

// Choosing the project root (the bundle root) for a Python entrypoint that is
// not at the top level of the workspace. Connect runs import-based Python
// content from the bundle root with only that folder on `sys.path`, so the
// root decides which of the entrypoint's imports resolve. See
// listProjectRootCandidates.

import * as fs from "fs/promises";
import * as path from "path";
import { ContentType } from "src/api/types/configurations";
import { fileToModule } from "src/api/types/entrypoint";
import { ancestorDirs } from "src/utils/entrypointPaths";

// Python content that Connect loads by importing `module[:object]` from the
// bundle root.
const IMPORT_BASED_PYTHON_TYPES: ContentType[] = [
  ContentType.PYTHON_DASH,
  ContentType.PYTHON_FASTAPI,
  ContentType.PYTHON_FLASK,
  ContentType.PYTHON_GRADIO,
  ContentType.PYTHON_SHINY,
];

// Python content that Connect runs from a file path relative to the bundle
// root.
const FILE_BASED_PYTHON_TYPES: ContentType[] = [
  ContentType.JUPYTER_VOILA,
  ContentType.PYTHON_BOKEH,
  ContentType.PYTHON_PANEL,
  ContentType.PYTHON_STREAMLIT,
];

export function isImportBasedPythonType(type: ContentType): boolean {
  return IMPORT_BASED_PYTHON_TYPES.includes(type);
}

export function isFileBasedPythonType(type: ContentType): boolean {
  return FILE_BASED_PYTHON_TYPES.includes(type);
}

/**
 * Whether content of this type can be deployed from a project root above its
 * entrypoint's folder. R Shiny and Plumber must sit at the bundle root, and
 * documents and projects are documented as root-only.
 */
export function canMoveProjectRoot(type: ContentType): boolean {
  return isImportBasedPythonType(type) || isFileBasedPythonType(type);
}

// Dependency files listed for each candidate root.
export const ROOT_DEPENDENCY_FILES = [
  "requirements.txt",
  "pyproject.toml",
  "uv.lock",
  "renv.lock",
];

export type PythonImports = {
  // First part of each absolute import: `import a.b` and `from a.b import c`
  // both give `a`.
  absolute: string[];
  // Each relative import, with its level (the number of leading dots) and
  // the module after the dots, which may be empty.
  relative: { level: number; module: string }[];
};

const IMPORT_RE = /^\s*import\s+(.+)$/;
const FROM_IMPORT_RE = /^\s*from\s+(\.*)\s*([A-Za-z_][\w.]*)?\s+import\b/;

/**
 * Find the import statements in Python source, at any indentation. This is a
 * line-based scan: it skips comments and triple-quoted strings, and reads only
 * the first line of a statement, which is where the module names are.
 */
export function parsePythonImports(content: string): PythonImports {
  const absolute = new Set<string>();
  const relative: { level: number; module: string }[] = [];
  let inString: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine;
    if (inString) {
      const end = line.indexOf(inString);
      if (end === -1) {
        continue;
      }
      line = line.slice(end + 3);
      inString = undefined;
    }
    // A line that opens a triple-quoted string without closing it.
    const quote = /("""|''')/.exec(line);
    if (quote) {
      const rest = line.slice(quote.index + 3);
      if (!rest.includes(quote[1]!)) {
        inString = quote[1];
      }
      line = line.slice(0, quote.index);
    }
    line = line.replace(/#.*$/, "");

    const from = FROM_IMPORT_RE.exec(line);
    if (from) {
      const dots = from[1] ?? "";
      const moduleName = from[2] ?? "";
      if (dots.length > 0) {
        relative.push({ level: dots.length, module: moduleName });
      } else if (moduleName) {
        absolute.add(moduleName.split(".")[0]!);
      }
      continue;
    }
    const imp = IMPORT_RE.exec(line);
    if (imp) {
      for (const part of imp[1]!.replace(/[()\\]/g, "").split(",")) {
        const name = part.trim().split(/\s+/)[0];
        if (name && /^[A-Za-z_][\w.]*$/.test(name)) {
          absolute.add(name.split(".")[0]!);
        }
      }
    }
  }
  return { absolute: [...absolute], relative };
}

export type ProjectRootCandidate = {
  // Workspace-relative folder, with forward slashes; "." is the workspace
  // root.
  relDir: string;
  // The entrypoint's path relative to this folder, with forward slashes.
  entrypointPath: string;
  // The dependency files (ROOT_DEPENDENCY_FILES) in this folder.
  dependencyFiles: string[];
  // Imports in the entrypoint that would not resolve from this root, written
  // as in the source (`helpers`, `..utils`).
  brokenImports: string[];
  // For import-based types, set when the entrypoint's path from this root
  // cannot be written as a module name (a folder name contains a dot).
  invalidModulePath?: boolean;
};

export type ProjectRootChoice = {
  // Deepest first: the entrypoint's own folder, then each parent, ending
  // with the workspace root.
  candidates: ProjectRootCandidate[];
  // The relDir to preselect.
  preselected: string;
};

// Names in a folder that an absolute import could resolve to: subfolders and
// `.py` files, without the extension.
async function importableNames(absDir: string): Promise<Set<string>> {
  const names = new Set<string>();
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "__pycache__") {
      continue;
    }
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(path.join(absDir, entry.name))).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) {
      names.add(entry.name);
    } else if (entry.name.endsWith(".py")) {
      names.add(entry.name.slice(0, -3));
    }
  }
  return names;
}

async function existingFiles(absDir: string, names: string[]) {
  const found: string[] = [];
  for (const name of names) {
    try {
      const stat = await fs.stat(path.join(absDir, name));
      if (stat.isFile()) {
        found.push(name);
      }
    } catch {
      // not there
    }
  }
  return found;
}

/**
 * List the folders that could serve as the project root for an entrypoint,
 * and pick one to preselect.
 *
 * The candidates are the entrypoint's own folder, each parent folder, and the
 * workspace root, deepest first. Each one lists its dependency files and the
 * entrypoint's imports that would break if it were the root:
 *
 * - An absolute import is local when some candidate folder contains a folder
 *   or `.py` file of that name. A local import breaks at a root that doesn't
 *   contain it, since only the root is on `sys.path`. Streamlit also puts the
 *   script's own folder on `sys.path`, so for Streamlit an import found next
 *   to the entrypoint never breaks.
 * - A relative import with N dots needs the root to be at least N levels above
 *   the entrypoint's folder.
 *
 * The preselected root is the nearest one at which no import breaks. With no
 * local or relative imports, that is the entrypoint's own folder. If every
 * candidate breaks some import, it is the entrypoint's own folder too.
 *
 * @param workspaceRoot Absolute path of the workspace root.
 * @param relEntrypoint The entrypoint's path relative to the workspace root.
 */
export async function listProjectRootCandidates(
  workspaceRoot: string,
  relEntrypoint: string,
  type: ContentType,
): Promise<ProjectRootChoice> {
  const relPosix = relEntrypoint.split(path.sep).join("/");
  const entryDir = path.posix.dirname(relPosix);
  const dirs = ancestorDirs(entryDir);

  let content = "";
  try {
    content = await fs.readFile(path.join(workspaceRoot, relPosix), "utf-8");
  } catch {
    // Without the source there are no import signals.
  }
  const imports = parsePythonImports(content);

  const namesByDir = new Map<string, Set<string>>();
  for (const dir of dirs) {
    namesByDir.set(dir, await importableNames(path.join(workspaceRoot, dir)));
  }
  const entryNames = namesByDir.get(entryDir) ?? new Set<string>();
  const ownModule = path.posix.basename(relPosix, ".py");
  const localImports = imports.absolute.filter(
    (name) =>
      name !== ownModule && dirs.some((dir) => namesByDir.get(dir)?.has(name)),
  );
  const streamlit = type === ContentType.PYTHON_STREAMLIT;

  const candidates: ProjectRootCandidate[] = [];
  for (const [levelsUp, dir] of dirs.entries()) {
    const names = namesByDir.get(dir) ?? new Set<string>();
    const brokenImports: string[] = [];
    for (const name of localImports) {
      if (!names.has(name) && !(streamlit && entryNames.has(name))) {
        brokenImports.push(name);
      }
    }
    for (const rel of imports.relative) {
      if (levelsUp < rel.level) {
        brokenImports.push(".".repeat(rel.level) + rel.module);
      }
    }
    const entrypointPath = path.posix.relative(dir, relPosix);
    const candidate: ProjectRootCandidate = {
      relDir: dir,
      entrypointPath,
      dependencyFiles: await existingFiles(
        path.join(workspaceRoot, dir),
        ROOT_DEPENDENCY_FILES,
      ),
      brokenImports,
    };
    if (
      isImportBasedPythonType(type) &&
      fileToModule(entrypointPath) === undefined
    ) {
      candidate.invalidModulePath = true;
    }
    candidates.push(candidate);
  }

  const usable = candidates.find(
    (c) => c.brokenImports.length === 0 && !c.invalidModulePath,
  );
  return {
    candidates,
    preselected: usable?.relDir ?? entryDir,
  };
}

/**
 * Describe a candidate root for a picker: its dependency files and any
 * imports that would break.
 */
export function describeProjectRootCandidate(candidate: ProjectRootCandidate): {
  description: string;
  detail?: string;
} {
  const description = candidate.dependencyFiles.length
    ? candidate.dependencyFiles.join(", ")
    : "no dependency files";
  const problems: string[] = [];
  if (candidate.brokenImports.length) {
    problems.push(`imports would break: ${candidate.brokenImports.join(", ")}`);
  }
  if (candidate.invalidModulePath) {
    problems.push(
      `${candidate.entrypointPath} can't be imported as a module from here`,
    );
  }
  return {
    description,
    detail: problems.length ? `$(warning) ${problems.join("; ")}` : undefined,
  };
}
