// Copyright (C) 2026 by Posit Software, PBC.

// Choosing the app object for import-based Python content (#2178). Connect
// loads these with `module[:object]`. With no object, Connect's
// `find_best_app()` takes the first of these that the module defines:
//
// - an attribute named `app`, `application` or `demo`, whatever its type;
// - a function named `create_app` or `make_app`, called with no arguments.
//
// With an object, Connect looks up that dotted attribute path, and the result
// must be callable. A factory with any other name is not supported: Connect
// would serve the function itself as the app.

import * as path from "path";
import {
  ConfigurationInspectionResult,
  ContentType,
} from "src/api/types/configurations";
import {
  entrypointFile,
  fileToModule,
  isImportBasedPythonType,
  isShinyExpressEntrypoint,
} from "src/api/types/entrypoint";
import { runPythonAstScript } from "./helpers/pythonAst";

export type ModuleName = {
  name: string;
  kind: "assign" | "import" | "function" | "class";
  // For an assignment from a call, the dotted name of what was called. A
  // chain of calls is written with `()`, so
  // `FastMCP("x").streamable_http_app()` gives `FastMCP().streamable_http_app`.
  call?: string;
  // For a function: whether it is `async def`, and how many arguments it
  // needs (positional or keyword-only arguments with no default).
  isAsync?: boolean;
  requiredArgs?: number;
};

// Parses a file without running it (no imports, no side effects) and prints
// its top-level names as JSON. Descends into module-level `if`, `try` and
// `with` blocks, but not into functions, classes, or an
// `if __name__ == "__main__":` block, which Connect never runs.
const AST_SCRIPT = String.raw`
import ast, json, sys

def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted(node.value)
        return None if base is None else base + "." + node.attr
    if isinstance(node, ast.Call):
        base = dotted(node.func)
        return None if base is None else base + "()"
    return None

def call_name(value):
    if isinstance(value, ast.Await):
        value = value.value
    if isinstance(value, ast.Call):
        return dotted(value.func)
    return None

def is_main_guard(node):
    t = node.test
    if not (isinstance(t, ast.Compare) and len(t.ops) == 1
            and isinstance(t.ops[0], ast.Eq)):
        return False
    sides = [t.left, t.comparators[0]]
    return (any(isinstance(s, ast.Name) and s.id == "__name__" for s in sides)
            and any(isinstance(s, ast.Constant) and s.value == "__main__"
                    for s in sides))

def required_args(args):
    positional = args.posonlyargs + args.args
    n = len(positional) - len(args.defaults)
    n += sum(1 for d in args.kw_defaults if d is None)
    return max(n, 0)

out = []

def add_target(target, call):
    if isinstance(target, ast.Name):
        item = {"name": target.id, "kind": "assign"}
        if call:
            item["call"] = call
        out.append(item)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            add_target(elt, None)

def walk(body):
    for node in body:
        if isinstance(node, ast.Assign):
            call = call_name(node.value)
            for target in node.targets:
                add_target(target, call)
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            add_target(node.target, call_name(node.value))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.append({
                "name": node.name,
                "kind": "function",
                "isAsync": isinstance(node, ast.AsyncFunctionDef),
                "requiredArgs": required_args(node.args),
            })
        elif isinstance(node, ast.ClassDef):
            out.append({"name": node.name, "kind": "class"})
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if alias.name == "*":
                    continue
                name = alias.asname or alias.name.split(".")[0]
                out.append({"name": name, "kind": "import"})
        elif isinstance(node, ast.If):
            if not is_main_guard(node):
                walk(node.body)
            walk(node.orelse)
        elif isinstance(node, ast.Try):
            walk(node.body)
            for handler in node.handlers:
                walk(handler.body)
            walk(node.orelse)
            walk(node.finalbody)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    add_target(item.optional_vars, call_name(item.context_expr))
            walk(node.body)

with open(sys.argv[1], "rb") as f:
    tree = ast.parse(f.read(), sys.argv[1])
walk(tree.body)
print(json.dumps(out))
`;

function isModuleName(value: unknown): value is ModuleName {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const name: unknown = Reflect.get(value, "name");
  const kind: unknown = Reflect.get(value, "kind");
  return (
    typeof name === "string" &&
    (kind === "assign" ||
      kind === "import" ||
      kind === "function" ||
      kind === "class")
  );
}

/**
 * Read a Python file's top-level names without running it, using Python's
 * `ast` module with the given interpreter, or `python3` from the PATH.
 * Returns undefined when the names can't be read: no interpreter starts, or
 * the file doesn't parse.
 */
export async function readModuleNames(
  filePath: string,
  pythonPath?: string,
): Promise<ModuleName[] | undefined> {
  const parsed = await runPythonAstScript(AST_SCRIPT, filePath, pythonPath);
  return Array.isArray(parsed) && parsed.every(isModuleName)
    ? parsed
    : undefined;
}

// Calls that construct an app, by content type. A pattern matches a call's
// dotted name when it equals it or is a suffix after a dot, so `FastAPI`
// matches `FastAPI` and `fastapi.FastAPI`.
const APP_CONSTRUCTORS: Partial<Record<ContentType, string[]>> = {
  [ContentType.PYTHON_FASTAPI]: [
    "FastAPI",
    "Starlette",
    "Quart",
    "Sanic",
    "falcon.asgi.App",
    "asgi.App",
  ],
  [ContentType.PYTHON_FLASK]: ["Flask", "falcon.App", "Bottle"],
  [ContentType.PYTHON_DASH]: ["Dash"],
  [ContentType.PYTHON_SHINY]: ["App"],
  [ContentType.PYTHON_GRADIO]: [
    "Blocks",
    "Interface",
    "ChatInterface",
    "TabbedInterface",
  ],
};

// Methods that return an ASGI app from an MCP server, such as
// `FastMCP(...).streamable_http_app()`.
const MCP_APP_METHODS = ["streamable_http_app", "sse_app", "http_app"];

const DEFAULT_APP_NAMES = ["app", "application", "demo"];
const FACTORY_NAMES = ["create_app", "make_app"];

function matchesPattern(call: string, pattern: string): boolean {
  return call === pattern || call.endsWith(`.${pattern}`);
}

export function isAppConstructorCall(type: ContentType, call: string): boolean {
  const patterns = APP_CONSTRUCTORS[type] ?? [];
  if (patterns.some((p) => matchesPattern(call, p))) {
    return true;
  }
  if (type === ContentType.PYTHON_FASTAPI) {
    const last = call.slice(call.lastIndexOf(".") + 1);
    return MCP_APP_METHODS.includes(last);
  }
  return false;
}

export type AppObjectCandidate = {
  name: string;
  // The call the name was assigned from.
  call: string;
  strong: boolean;
};

export type ChosenAppObject = {
  object: string;
  // Connect would find this object unaided (rule 1 or 2).
  isDefault: boolean;
  // Name only the module in the entrypoint and let Connect find the object:
  // it is a `create_app`/`make_app` factory, which Connect calls only when it
  // finds it unaided, or the module's names couldn't be read.
  moduleOnly: boolean;
};

export type AppObjectChoice =
  // Settled without asking.
  | { kind: "chosen"; chosen: ChosenAppObject }
  // The user has to choose.
  | {
      kind: "pick";
      candidates: AppObjectCandidate[];
      // Set when the module has a `create_app`/`make_app` function that
      // Connect can't use, with the reason.
      factoryProblem?: string;
    };

// When the module's names can't be read, leave the search to Connect. `app` is
// the first name it tries, but the module may use another.
const ASSUMED_DEFAULT: ChosenAppObject = {
  object: "app",
  isDefault: true,
  moduleOnly: true,
};

/**
 * Decide the app object for an import-based Python module, mirroring
 * Connect's `find_best_app()`:
 *
 * 1. The module defines `app`, `application` or `demo`: Connect takes the
 *    first of these, so there is nothing to choose.
 * 2. It has a non-async `create_app` or `make_app` function with no required
 *    arguments: Connect calls it, so there is nothing to choose.
 * 3. Otherwise, names assigned from a known constructor for the content type
 *    are strong candidates, and other names assigned from a call are weak
 *    ones. Functions with other names are left out, since Connect can't
 *    call them.
 * 4. Exactly one strong candidate is picked without asking.
 * 5. Otherwise the user picks: strong candidates first, then weak ones.
 *
 * When the names couldn't be read, leaves it to Connect to find the app.
 */
export function chooseAppObject(
  type: ContentType,
  names: ModuleName[] | undefined,
): AppObjectChoice {
  if (names === undefined) {
    return { kind: "chosen", chosen: ASSUMED_DEFAULT };
  }
  const byName = new Map<string, ModuleName>();
  for (const item of names) {
    // A later binding replaces an earlier one, as at run time.
    byName.set(item.name, item);
  }

  for (const name of DEFAULT_APP_NAMES) {
    if (byName.has(name)) {
      return {
        kind: "chosen",
        chosen: { object: name, isDefault: true, moduleOnly: false },
      };
    }
  }

  let factoryProblem: string | undefined;
  for (const name of FACTORY_NAMES) {
    const item = byName.get(name);
    if (item?.kind !== "function") {
      continue;
    }
    if (item.isAsync) {
      factoryProblem = `${name}() is async, and Connect calls it without awaiting it.`;
    } else if (!item.requiredArgs) {
      return {
        kind: "chosen",
        chosen: { object: name, isDefault: true, moduleOnly: true },
      };
    } else {
      factoryProblem = `${name}() takes arguments, and Connect calls it with none.`;
    }
    break;
  }

  const candidates: AppObjectCandidate[] = [];
  for (const item of byName.values()) {
    if (item.kind !== "assign" || !item.call) {
      continue;
    }
    candidates.push({
      name: item.name,
      call: item.call,
      strong: isAppConstructorCall(type, item.call),
    });
  }
  const strong = candidates.filter((c) => c.strong);
  if (strong.length === 1) {
    return {
      kind: "chosen",
      chosen: { object: strong[0]!.name, isDefault: false, moduleOnly: false },
    };
  }
  return {
    kind: "pick",
    candidates: [...strong, ...candidates.filter((c) => !c.strong)],
    factoryProblem,
  };
}

// A Python name, or names joined by dots, as Connect accepts after the colon
// in `module:object`.
const APP_OBJECT_RE = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

export function isValidAppObject(value: string): boolean {
  return APP_OBJECT_RE.test(value);
}

/**
 * Whether a configuration has an app object to settle: Flask, FastAPI, Dash,
 * Shiny (not Shiny Express) and Gradio.
 */
export function needsAppObject(config: {
  type: ContentType;
  entrypointObjectRef?: string;
}): boolean {
  const ref = config.entrypointObjectRef;
  return (
    isImportBasedPythonType(config.type) &&
    !(ref !== undefined && isShinyExpressEntrypoint(ref))
  );
}

/**
 * Read the entrypoint of an inspection result and decide its app object, or
 * return undefined when the content type has none (see needsAppObject).
 *
 * @param workspaceRoot Absolute path of the workspace root.
 */
export async function appObjectChoiceFor(
  result: ConfigurationInspectionResult,
  workspaceRoot: string,
  pythonPath?: string,
): Promise<AppObjectChoice | undefined> {
  const config = result.configuration;
  const file = entrypointFile(config);
  if (!file || !needsAppObject(config)) {
    return undefined;
  }
  const names = await readModuleNames(
    path.join(workspaceRoot, result.projectDir, ...file.split("/")),
    pythonPath,
  );
  return chooseAppObject(config.type, names);
}

/**
 * Explain why an entrypoint can't be written as `module:object`, or return
 * undefined when it can (see fileToModule).
 *
 * @param entrypointPath The entrypoint file relative to the project root.
 */
export function moduleRefProblem(entrypointPath: string): string | undefined {
  if (fileToModule(entrypointPath) !== undefined) {
    return undefined;
  }
  return `Connect can't import ${entrypointPath} as a module, because a folder or file name in its path contains a dot, a colon or a space, so it can only serve an app object named app. Rename the file, or name the app object app.`;
}

/**
 * Explain that a Connect Cloud configuration can't name an app object. Its
 * entrypoint is always a file.
 *
 * @param object The object that would be named for Connect, when known.
 */
export function cloudAppObjectWarning(
  entrypointPath: string,
  object?: string,
): string {
  const subject = object
    ? `the app object ${object} in ${entrypointPath}`
    : `an app object in ${entrypointPath}`;
  return `Connect Cloud takes a file as the entrypoint, so the configuration can't name ${subject}. If the app doesn't start, name the app object app.`;
}

export type EntrypointObjectRefResult =
  { ok: true; ref: string | undefined } | { ok: false; error: string };

/**
 * The value to store in `entrypointObjectRef` for import-based content, or
 * an undefined `ref` to leave the entrypoint as a file name.
 *
 * - The root didn't move and Connect finds the app unaided: undefined, so
 *   the entrypoint stays the file name (`app.py`), as before.
 * - A factory found unaided after the root moved: the module alone
 *   (`pkg.server`), since naming the function would make Connect serve the
 *   function itself. Likewise when the module's names couldn't be read, so
 *   that Connect searches for the app.
 * - Otherwise: `module:object`, e.g. `zendesk_mcp.server:app`, with the
 *   object explicit even when Connect would find it unaided.
 *
 * Fails when a module reference is needed but the entrypoint's path can't be
 * written as one (see moduleRefProblem). The project root picker leaves out
 * parent folders the path can't be written from, so this happens only when
 * the root didn't move.
 *
 * @param entrypointPath The entrypoint file relative to the project root.
 * @param rootMoved Whether the project root is above the entrypoint's folder.
 */
export function entrypointObjectRef(
  entrypointPath: string,
  rootMoved: boolean,
  chosen: ChosenAppObject,
): EntrypointObjectRefResult {
  if (!rootMoved && chosen.isDefault) {
    return { ok: true, ref: undefined };
  }
  const moduleName = fileToModule(entrypointPath);
  if (moduleName === undefined) {
    return { ok: false, error: moduleRefProblem(entrypointPath)! };
  }
  if (chosen.moduleOnly) {
    return { ok: true, ref: moduleName };
  }
  return { ok: true, ref: `${moduleName}:${chosen.object}` };
}

/**
 * Apply a chosen app object to an inspection result, setting its
 * `entrypointObjectRef` (see entrypointObjectRef).
 *
 * @param rootMoved Whether the result's project root is above the
 *   entrypoint's folder.
 */
export function withAppObject(
  result: ConfigurationInspectionResult,
  rootMoved: boolean,
  chosen: ChosenAppObject,
):
  | { ok: true; result: ConfigurationInspectionResult }
  | { ok: false; error: string } {
  const file = entrypointFile(result.configuration) ?? "";
  const objectRef = entrypointObjectRef(file, rootMoved, chosen);
  if (!objectRef.ok) {
    return objectRef;
  }
  return {
    ok: true,
    result: {
      projectDir: result.projectDir,
      configuration: {
        ...result.configuration,
        entrypointObjectRef: objectRef.ref,
      },
    },
  };
}
