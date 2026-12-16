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
  // The full dotted name of each absolute import, and of each name imported
  // from a module: `import a.b` gives `a.b`, and `from a import b, c` gives
  // `a`, `a.b` and `a.c`.
  dotted: string[];
  // Each relative import, with its level (the number of leading dots) and
  // the module after the dots, which may be empty.
  relative: { level: number; module: string }[];
};

const IMPORT_RE = /^\s*import\s+(.+)$/;
const FROM_IMPORT_RE =
  /^\s*from\s+(\.*)\s*([A-Za-z_][\w.]*)?\s+import\b\s*(.*)$/;
const DOTTED_NAME_RE = /^[A-Za-z_][\w.]*$/;

// The names in an import list (`a, b as c` or `(a,`), without aliases.
function importedNames(list: string): string[] {
  return list
    .replace(/[()\\]/g, "")
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0] ?? "")
    .filter((name) => DOTTED_NAME_RE.test(name));
}

/**
 * Remove the triple-quoted parts of a line of Python. `open` is the quote of
 * a string still open from an earlier line. Returns the code outside the
 * strings, and the quote of a string the line leaves open.
 */
function stripTripleQuoted(
  line: string,
  open: string | undefined,
): { code: string; open: string | undefined } {
  let code = "";
  let rest = line;
  let quote = open;
  for (;;) {
    if (quote) {
      const end = rest.indexOf(quote);
      if (end === -1) {
        return { code, open: quote };
      }
      rest = rest.slice(end + 3);
    }
    const opening = /("""|''')/.exec(rest);
    if (!opening) {
      return { code: code + rest, open: undefined };
    }
    code += rest.slice(0, opening.index);
    quote = opening[1];
    rest = rest.slice(opening.index + 3);
  }
}

/**
 * Find the import statements in Python source, at any indentation. This is a
 * line-based scan: it skips comments and triple-quoted strings, and reads only
 * the first line of a statement, which is where the module names are.
 */
export function parsePythonImports(content: string): PythonImports {
  const absolute = new Set<string>();
  const dotted = new Set<string>();
  const relative: { level: number; module: string }[] = [];
  let openString: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = stripTripleQuoted(rawLine, openString);
    openString = stripped.open;
    const line = stripped.code.replace(/#.*$/, "");

    const from = FROM_IMPORT_RE.exec(line);
    if (from) {
      const dots = from[1] ?? "";
      const moduleName = from[2] ?? "";
      if (dots.length > 0) {
        relative.push({ level: dots.length, module: moduleName });
      } else if (moduleName) {
        absolute.add(moduleName.split(".")[0]!);
        dotted.add(moduleName);
        for (const name of importedNames(from[3] ?? "")) {
          dotted.add(`${moduleName}.${name}`);
        }
      }
      continue;
    }
    const imp = IMPORT_RE.exec(line);
    if (imp) {
      for (const name of importedNames(imp[1]!)) {
        absolute.add(name.split(".")[0]!);
        dotted.add(name);
      }
    }
  }
  return { absolute: [...absolute], dotted: [...dotted], relative };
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

async function isFile(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isFile();
  } catch {
    return false;
  }
}

async function existingFiles(absDir: string, names: string[]) {
  const found: string[] = [];
  for (const name of names) {
    if (await isFile(path.join(absDir, name))) {
      found.push(name);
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
 *   to the entrypoint never breaks. A folder on the entrypoint's own path
 *   counts only if it has an `__init__.py` or the import names one of its
 *   modules, so `examples/streamlit/app.py` importing `streamlit` is not
 *   taken as importing its own folder.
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
  // A folder on the entrypoint's own path that shares its name with an
  // import is often a coincidence: `examples/streamlit/app.py` imports the
  // `streamlit` package, not its own folder, and a folder without
  // `__init__.py` never shadows an installed package. Count such a folder as
  // the imported package only when it is a regular package or the import
  // names one of its modules, as `from pkg import routes` does.
  for (let i = 1; i < dirs.length; i++) {
    const childDir = dirs[i - 1]!;
    const child = path.posix.basename(childDir);
    if (!imports.absolute.includes(child)) {
      continue;
    }
    const childNames = namesByDir.get(childDir) ?? new Set<string>();
    const importsChildModule = imports.dotted.some((name) => {
      const parts = name.split(".");
      return parts[0] === child && childNames.has(parts[1] ?? "");
    });
    const isRegularPackage = await isFile(
      path.join(workspaceRoot, childDir, "__init__.py"),
    );
    if (!importsChildModule && !isRegularPackage) {
      namesByDir.get(dirs[i]!)?.delete(child);
    }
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
