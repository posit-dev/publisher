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

import { execFile } from "child_process";
import * as fs from "fs/promises";
import { ContentType } from "src/api/types/configurations";
import { fileToModule } from "src/api/types/entrypoint";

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

export type ModuleInfo = {
  names: ModuleName[];
  // How the names were read: by Python's `ast` module, or by a regex over
  // top-level lines when no interpreter was available.
  source: "ast" | "regex";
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
    return (isinstance(t, ast.Compare) and isinstance(t.left, ast.Name)
            and t.left.id == "__name__")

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

// The names the `ast` script read, or, when it read none, whether the
// interpreter started at all.
type AstScriptResult = { names: ModuleName[] } | { started: boolean };

function runAstScript(
  pythonPath: string,
  filePath: string,
): Promise<AstScriptResult> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-I", "-c", AST_SCRIPT, filePath],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // A traceback means the interpreter ran the script and the file
          // didn't parse. Without one it didn't start: not found (ENOENT), a
          // stub such as the Windows Store's `python3` that exits with a
          // message, or killed by the timeout.
          resolve({ started: /^Traceback /m.test(stderr) });
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout);
          if (Array.isArray(parsed) && parsed.every(isModuleName)) {
            resolve({ names: parsed });
            return;
          }
        } catch {
          // fall through
        }
        resolve({ started: true });
      },
    );
  });
}

// Count the arguments with no default in a one-line parameter list.
function countRequiredArgs(params: string): number {
  let count = 0;
  for (const raw of params.split(",")) {
    const param = raw.trim();
    if (!param || param === "/") {
      continue;
    }
    if (param.startsWith("*")) {
      // *, *args and **kwargs are never required
      continue;
    }
    if (!param.includes("=")) {
      count++;
    }
  }
  return count;
}

const ASSIGN_RE =
  /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)\s*(?:await\s+)?([A-Za-z_][\w.]*(?:\([^)]*\)\.[A-Za-z_][\w.]*)*)?\s*(\()?/;
const DEF_RE = /^(async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)(\))?/;
const CLASS_RE = /^class\s+([A-Za-z_]\w*)/;
const IMPORT_RE = /^import\s+(.+)$/;
const FROM_IMPORT_RE = /^from\s+[\w.]+\s+import\s+\(?([^)#]+)/;
const WITH_RE =
  /^(?:async\s+)?with\s+([A-Za-z_][\w.]*)\s*\(.*\)\s+as\s+([A-Za-z_]\w*)\s*:/;

/**
 * Read the top-level names of Python source with regular expressions, for
 * when there is no interpreter to run the `ast` script. Only unindented lines
 * count.
 */
export function readModuleNamesWithRegex(content: string): ModuleName[] {
  const names: ModuleName[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (/^\s/.test(line) || line.startsWith("#")) {
      continue;
    }
    let m = DEF_RE.exec(line);
    if (m) {
      const item: ModuleName = {
        name: m[2]!,
        kind: "function",
        isAsync: Boolean(m[1]),
      };
      // Only count arguments when the parameter list is on one line.
      if (m[4]) {
        item.requiredArgs = countRequiredArgs(m[3]!);
      }
      names.push(item);
      continue;
    }
    m = CLASS_RE.exec(line);
    if (m) {
      names.push({ name: m[1]!, kind: "class" });
      continue;
    }
    m = WITH_RE.exec(line);
    if (m) {
      names.push({ name: m[2]!, kind: "assign", call: m[1] });
      continue;
    }
    m = FROM_IMPORT_RE.exec(line);
    if (m) {
      for (const part of m[1]!.split(",")) {
        const words = part.trim().split(/\s+/);
        const name = words[2] ?? words[0];
        if (name && name !== "*" && /^[A-Za-z_]\w*$/.test(name)) {
          names.push({ name, kind: "import" });
        }
      }
      continue;
    }
    m = IMPORT_RE.exec(line);
    if (m) {
      for (const part of m[1]!.split(",")) {
        const words = part.trim().split(/\s+/);
        const name = words[2] ?? words[0]?.split(".")[0];
        if (name && /^[A-Za-z_]\w*$/.test(name)) {
          names.push({ name, kind: "import" });
        }
      }
      continue;
    }
    m = ASSIGN_RE.exec(line);
    if (m) {
      const item: ModuleName = { name: m[1]!, kind: "assign" };
      if (m[2] && m[3]) {
        item.call = m[2].replace(/\([^)]*\)/g, "()");
      }
      names.push(item);
    }
  }
  return names;
}

const PYTHON_FALLBACKS = ["python3", "python"];

/**
 * Read a Python file's top-level names without running it. Uses Python's
 * `ast` module with the given interpreter (or `python3`/`python` from the
 * PATH), and falls back to a regex over top-level lines. Once an interpreter
 * starts, the others are not tried: a file it can't parse (a syntax error)
 * goes straight to the regex.
 */
export async function readModuleInfo(
  filePath: string,
  pythonPath?: string,
): Promise<ModuleInfo> {
  const candidates = pythonPath
    ? [pythonPath, ...PYTHON_FALLBACKS]
    : PYTHON_FALLBACKS;
  for (const candidate of candidates) {
    const result = await runAstScript(candidate, filePath);
    if ("names" in result) {
      return { names: result.names, source: "ast" };
    }
    if (result.started) {
      break;
    }
  }
  let content = "";
  try {
    content = await fs.readFile(filePath, "utf-8");
  } catch {
    // an unreadable file has no names
  }
  return { names: readModuleNamesWithRegex(content), source: "regex" };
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

export type AppObjectChoice =
  // Connect finds the app unaided: the module defines `app`, `application`
  // or `demo` (`factory` false), or a `create_app`/`make_app` function that
  // takes no arguments (`factory` true). `object` is that name.
  | { kind: "default"; object: string; factory: boolean }
  // Exactly one name is assigned from a known app constructor.
  | { kind: "auto"; object: string }
  // The user has to choose.
  | {
      kind: "pick";
      candidates: AppObjectCandidate[];
      // Set when the module has a `create_app`/`make_app` function that
      // Connect can't use, with the reason.
      factoryProblem?: string;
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
 */
export function chooseAppObject(
  type: ContentType,
  info: ModuleInfo,
): AppObjectChoice {
  const byName = new Map<string, ModuleName>();
  for (const item of info.names) {
    // A later binding replaces an earlier one, as at run time.
    byName.set(item.name, item);
  }

  for (const name of DEFAULT_APP_NAMES) {
    if (byName.has(name)) {
      return { kind: "default", object: name, factory: false };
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
    } else if (item.requiredArgs === undefined || item.requiredArgs === 0) {
      return { kind: "default", object: name, factory: true };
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
    return { kind: "auto", object: strong[0]!.name };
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

export type ChosenAppObject = {
  object: string;
  // Connect would find this object unaided (rule 1 or 2).
  isDefault: boolean;
  // The object is a `create_app`/`make_app` factory Connect calls unaided.
  factory: boolean;
};

/**
 * The object a choice settles on without asking, or undefined when the user
 * has to pick.
 */
export function automaticAppObject(
  choice: AppObjectChoice,
): ChosenAppObject | undefined {
  switch (choice.kind) {
    case "default":
      return {
        object: choice.object,
        isDefault: true,
        factory: choice.factory,
      };
    case "auto":
      return { object: choice.object, isDefault: false, factory: false };
    case "pick":
      return undefined;
  }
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
 *   function itself.
 * - Otherwise: `module:object`, e.g. `zendesk_mcp.server:app`, with the
 *   object explicit even when Connect would find it unaided.
 *
 * Fails when a module reference is needed but the entrypoint's path can't be
 * written as one (see fileToModule): a file name alone would make Connect
 * look for a default app object that isn't the one chosen.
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
    const remedy = rootMoved
      ? "deploy from the entrypoint's own folder"
      : `name the app object ${DEFAULT_APP_NAMES[0]}`;
    return {
      ok: false,
      error: `Connect can't import ${entrypointPath} as a module, because a folder or file name in its path contains a dot, a colon or a space. Rename it, or ${remedy}.`,
    };
  }
  if (chosen.factory) {
    return { ok: true, ref: moduleName };
  }
  return { ok: true, ref: `${moduleName}:${chosen.object}` };
}
