// Copyright (C) 2026 by Posit Software, PBC.

// Choosing the project root (the bundle root) for a Python entrypoint that is
// not at the top level of the workspace. Connect runs import-based Python
// content from the bundle root with only that folder on `sys.path`, so the
// root decides which of the entrypoint's imports resolve. See
// listProjectRootCandidates.

import * as fs from "fs/promises";
import * as path from "path";
import { ContentType } from "src/api/types/configurations";
import {
  fileToModule,
  isFileBasedPythonType,
  isImportBasedPythonType,
} from "src/api/types/entrypoint";
import { readPyProjectDependencies } from "src/interpreters/pythonDependencySources";
import { readRequirementsFile } from "src/interpreters/pythonPackages";
import { ancestorDirs } from "src/utils/entrypointPaths";
import { runPythonAstScript } from "./helpers/pythonAst";

/**
 * Whether content of this type can be deployed from a project root above its
 * entrypoint's folder. R Shiny and Plumber must sit at the bundle root, and
 * documents and projects are documented as root-only.
 */
export function canMoveProjectRoot(type: ContentType): boolean {
  return isImportBasedPythonType(type) || isFileBasedPythonType(type);
}

const PYTHON_DEPENDENCY_FILES = [
  "requirements.txt",
  "pyproject.toml",
  "uv.lock",
];

// Dependency files listed for each candidate root.
const ROOT_DEPENDENCY_FILES = [...PYTHON_DEPENDENCY_FILES, "renv.lock"];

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
const DOTTED_NAME_RE = /^[A-Za-z_][\w.]*$/;

// The names in an import list (`a, b as c`), without aliases.
function importedNames(list: string): string[] {
  return list
    .replace(/\\/g, "")
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0] ?? "")
    .filter((name) => DOTTED_NAME_RE.test(name));
}

const IMPORTS_SCRIPT = String.raw`
import ast, json, sys

with open(sys.argv[1], "rb") as f:
    tree = ast.parse(f.read(), sys.argv[1])
absolute, relative = [], []
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        absolute.extend(alias.name.split(".")[0] for alias in node.names)
    elif isinstance(node, ast.ImportFrom):
        if node.level:
            relative.append({"level": node.level, "module": node.module or ""})
        else:
            absolute.append(node.module.split(".")[0])
print(json.dumps({"absolute": list(dict.fromkeys(absolute)), "relative": relative}))
`;

function isRelativeImport(
  value: unknown,
): value is PythonImports["relative"][number] {
  return (
    typeof value === "object" &&
    value !== null &&
    "level" in value &&
    typeof value.level === "number" &&
    "module" in value &&
    typeof value.module === "string"
  );
}

function isPythonImports(value: unknown): value is PythonImports {
  return (
    typeof value === "object" &&
    value !== null &&
    "absolute" in value &&
    Array.isArray(value.absolute) &&
    value.absolute.every((name) => typeof name === "string") &&
    "relative" in value &&
    Array.isArray(value.relative) &&
    value.relative.every(isRelativeImport)
  );
}

/**
 * Read a Python file's imports with Python's `ast` module, or with
 * parsePythonImports when Python can't run or can't parse the file.
 */
async function readPythonImports(
  filePath: string,
  pythonPath?: string,
): Promise<PythonImports> {
  const parsed = await runPythonAstScript(IMPORTS_SCRIPT, filePath, pythonPath);
  if (isPythonImports(parsed)) {
    return parsed;
  }
  try {
    return parsePythonImports(await fs.readFile(filePath, "utf-8"));
  } catch {
    // Without the source there are no import signals.
    return { absolute: [], relative: [] };
  }
}

/**
 * Find the import statements in Python source, at any indentation, without
 * running Python. This is a line-based scan that skips comments and reads
 * only the first line of a statement. It doesn't track strings, so an import
 * written inside a docstring counts: the result only suggests a project root.
 */
export function parsePythonImports(content: string): PythonImports {
  const absolute = new Set<string>();
  const relative: { level: number; module: string }[] = [];
  const statements = content
    .split(/\r?\n/)
    .flatMap((line) => line.replace(/#.*$/, "").split(";"));
  for (const line of statements) {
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
      for (const name of importedNames(imp[1]!)) {
        absolute.add(name.split(".")[0]!);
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
};

export type ProjectRootChoice = {
  // Deepest first: the entrypoint's own folder, then each parent, ending
  // with the workspace root.
  candidates: ProjectRootCandidate[];
  // The relDir to preselect.
  preselected: string;
  // The roots worth asking about, nearest first: the entrypoint's own folder
  // when confirmMove is set, the preselected root, then each parent that
  // doesn't break an import and holds a dependency file the folders below it
  // lack. With one option, there is nothing to ask.
  options: ProjectRootCandidate[];
  // The imports point to a parent, but the entrypoint's folder has a Python
  // dependency file of its own, so it may be a complete project. Deploying
  // the parent uploads everything in it, so don't move there without asking.
  confirmMove: boolean;
};

const SKIPPED_DIRS = ["__pycache__", "node_modules"];

// Whether a folder holds a `.py` file, at most `depth` levels down. A folder
// without one, such as `redis/` with only a `redis.conf`, is not a package.
async function containsPython(absDir: string, depth = 3): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return false;
  }
  if (entries.some((e) => !e.isDirectory() && e.name.endsWith(".py"))) {
    return true;
  }
  if (depth <= 1) {
    return false;
  }
  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      !entry.name.startsWith(".") &&
      !SKIPPED_DIRS.includes(entry.name) &&
      (await containsPython(path.join(absDir, entry.name), depth - 1))
    ) {
      return true;
    }
  }
  return false;
}

// Which of the imported names a folder could satisfy, with a `.py` file or a
// subfolder that holds Python code.
async function resolvableNames(
  absDir: string,
  imported: string[],
): Promise<Set<string>> {
  const names = new Set<string>();
  for (const name of imported) {
    if (
      (await isFile(path.join(absDir, `${name}.py`))) ||
      (await containsPython(path.join(absDir, name)))
    ) {
      names.add(name);
    }
  }
  return names;
}

// Distribution and module names compare equal ignoring case and separators.
function normalizePackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "_");
}

// The package a requirement names. Options (`-e ./lib`), paths and local
// references (`lib @ file:./lib`) give undefined.
function requirementName(requirement: string): string | undefined {
  if (/@\s*(file:|\.)/.test(requirement)) {
    return undefined;
  }
  const match = /^\s*([A-Za-z0-9][\w.-]*)\s*(?=$|[[<>=!~;@,(#])/.exec(
    requirement,
  );
  return match?.[1] && normalizePackageName(match[1]);
}

// The packages listed in the nearest requirements.txt or pyproject.toml.
async function declaredPackages(absDirs: string[]): Promise<Set<string>> {
  for (const dir of absDirs) {
    const requirements =
      (await readRequirementsFile(path.join(dir, "requirements.txt"))) ??
      (await readPyProjectDependencies(dir));
    if (requirements) {
      return new Set(
        requirements
          .map(requirementName)
          .filter((name): name is string => Boolean(name)),
      );
    }
  }
  return new Set();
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
 * workspace root, deepest first. For Flask, FastAPI, Dash, Shiny and
 * Gradio, a parent is left out when the entrypoint's path from it can't be
 * written as a module name. Each one lists its dependency files and the
 * entrypoint's imports that would break if it were the root:
 *
 * - An absolute import is local when some candidate folder contains a `.py`
 *   file of that name, or a folder of that name with Python code in it. A
 *   package listed in the nearest dependency file is not local, unless it is
 *   next to the entrypoint. A local import breaks at a root that doesn't
 *   contain it, since only the root is on `sys.path`. Streamlit, Bokeh, Panel
 *   and Voilà also make the script's own folder importable, so for those an
 *   import found next to the entrypoint never breaks. A folder on the
 *   entrypoint's own path counts only if it has an `__init__.py`, so
 *   `examples/streamlit/app.py` importing `streamlit` is not taken as
 *   importing its own folder.
 * - A relative import with N dots needs the root to be at least N levels above
 *   the entrypoint's folder. This applies only to import-based types: the
 *   others run the entrypoint as a script, where no root makes it work.
 *
 * The preselected root is the nearest one at which no import breaks. With no
 * local or relative imports, that is the entrypoint's own folder. If every
 * candidate breaks some import, it is the entrypoint's own folder too.
 *
 * Only some roots are worth asking about. A root that breaks an import gives
 * an app that won't start, and a parent with no new dependency file only adds
 * files to the bundle. So the options are the preselected root and, above it,
 * each root that breaks nothing and holds a dependency file that the roots
 * below it lack. When the preselected root is a parent and the entrypoint's
 * folder has its own Python dependency file, that folder is an option too (see
 * confirmMove).
 *
 * @param workspaceRoot Absolute path of the workspace root.
 * @param relEntrypoint The entrypoint's path relative to the workspace root.
 * @param pythonPath The interpreter to read the imports with.
 */
export async function listProjectRootCandidates(
  workspaceRoot: string,
  relEntrypoint: string,
  type: ContentType,
  pythonPath?: string,
): Promise<ProjectRootChoice> {
  const relPosix = relEntrypoint.split(path.sep).join("/");
  const entryDir = path.posix.dirname(relPosix);
  const dirs = ancestorDirs(entryDir);

  const imports = await readPythonImports(
    path.join(workspaceRoot, relPosix),
    pythonPath,
  );

  const namesByDir = new Map<string, Set<string>>();
  for (const dir of dirs) {
    namesByDir.set(
      dir,
      await resolvableNames(path.join(workspaceRoot, dir), imports.absolute),
    );
  }
  // A folder on the entrypoint's own path that shares its name with an
  // import is often a coincidence: `examples/streamlit/app.py` imports the
  // `streamlit` package, not its own folder. Count such a folder as the
  // imported package only when it has an `__init__.py`.
  for (let i = 1; i < dirs.length; i++) {
    const childDir = dirs[i - 1]!;
    const child = path.posix.basename(childDir);
    if (
      imports.absolute.includes(child) &&
      !(await isFile(path.join(workspaceRoot, childDir, "__init__.py")))
    ) {
      namesByDir.get(dirs[i]!)?.delete(child);
    }
  }
  const entryNames = namesByDir.get(entryDir) ?? new Set<string>();
  const ownModule = path.posix.basename(relPosix, ".py");
  const declared = await declaredPackages(
    dirs.map((dir) => path.join(workspaceRoot, dir)),
  );
  const localImports = imports.absolute.filter(
    (name) =>
      name !== ownModule &&
      dirs.some((dir) => namesByDir.get(dir)?.has(name)) &&
      (entryNames.has(name) || !declared.has(normalizePackageName(name))),
  );
  const runsAsScript = isFileBasedPythonType(type);

  const candidates: ProjectRootCandidate[] = [];
  for (const [levelsUp, dir] of dirs.entries()) {
    const names = namesByDir.get(dir) ?? new Set<string>();
    const brokenImports: string[] = [];
    for (const name of localImports) {
      if (!names.has(name) && !(runsAsScript && entryNames.has(name))) {
        brokenImports.push(name);
      }
    }
    for (const rel of imports.relative) {
      if (!runsAsScript && levelsUp < rel.level) {
        brokenImports.push(".".repeat(rel.level) + rel.module);
      }
    }
    const entrypointPath = path.posix.relative(dir, relPosix);
    // Connect imports the entrypoint as a module from a parent root, so leave
    // out a parent the path can't be written from (a folder name contains a
    // dot or a space).
    if (
      levelsUp > 0 &&
      isImportBasedPythonType(type) &&
      fileToModule(entrypointPath) === undefined
    ) {
      continue;
    }
    candidates.push({
      relDir: dir,
      entrypointPath,
      dependencyFiles: await existingFiles(
        path.join(workspaceRoot, dir),
        ROOT_DEPENDENCY_FILES,
      ),
      brokenImports,
    });
  }

  const usable = candidates.find((c) => c.brokenImports.length === 0);
  const preselected = usable?.relDir ?? entryDir;
  const options = rootOptions(candidates, preselected);
  const own = candidates.find((c) => c.relDir === entryDir);
  const confirmMove =
    own !== undefined &&
    preselected !== entryDir &&
    own.dependencyFiles.some((file) => PYTHON_DEPENDENCY_FILES.includes(file));
  return {
    candidates,
    preselected,
    options: confirmMove ? [own, ...options] : options,
    confirmMove,
  };
}

function rootOptions(
  candidates: ProjectRootCandidate[],
  preselected: string,
): ProjectRootCandidate[] {
  const start = candidates.findIndex((c) => c.relDir === preselected);
  if (start < 0) {
    return [];
  }
  // Dependency files already available from a nearer option.
  const seen = new Set<string>();
  const options: ProjectRootCandidate[] = [];
  for (const candidate of candidates.slice(start)) {
    if (options.length && candidate.brokenImports.length) {
      continue;
    }
    const adds = candidate.dependencyFiles.some((file) => !seen.has(file));
    if (options.length === 0 || adds) {
      options.push(candidate);
      candidate.dependencyFiles.forEach((file) => seen.add(file));
    }
  }
  return options;
}
