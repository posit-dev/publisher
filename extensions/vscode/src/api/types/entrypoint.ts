// Copyright (C) 2026 by Posit Software, PBC.

// Helpers for mapping a configuration's `entrypoint` back to the file it
// names. An entrypoint is usually a file path relative to the project
// directory (`app.py`, `sub/app.py`), but import-based Python content can use
// a module reference (`pkg.mod`, `pkg.mod:obj`), and Shiny Express uses
// `shiny.express.app:<escaped path>`.
//
// This module has no Node or VSCode dependencies so that the webview can use
// it too.

const SHINY_EXPRESS_PREFIX = "shiny.express.app:";

// Extensions that mark an entrypoint as a file path rather than a dotted
// module name.
const FILE_EXTENSIONS = new Set([
  "cjs",
  "cts",
  "htm",
  "html",
  "ipynb",
  "js",
  "json",
  "md",
  "mjs",
  "mts",
  "py",
  "qmd",
  "r",
  "rmd",
  "ts",
  "yaml",
  "yml",
]);

// A dotted module name such as `pkg.mod`. Parts need not be identifiers;
// see fileToModule.
const DOTTED_MODULE_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;

// Characters that are not valid in a Python identifier are written as
// `_<hex code>_` in a Shiny Express entrypoint, and so is a leading digit.
const invalidPythonIdentifierRE = /(^[0-9]|[^A-Za-z0-9])/g;

/**
 * Build a Shiny Express entrypoint for a file path relative to the project
 * directory, e.g. `sub/app.py` becomes `shiny.express.app:sub_2f_app_2e_py`.
 */
export function shinyExpressEntrypoint(relPath: string): string {
  const safe = relPath.replace(
    invalidPythonIdentifierRE,
    (match) => `_${match.charCodeAt(0).toString(16)}_`,
  );
  return SHINY_EXPRESS_PREFIX + safe;
}

export function isShinyExpressEntrypoint(entrypoint: string): boolean {
  return entrypoint.startsWith(SHINY_EXPRESS_PREFIX);
}

function unescapeShinyExpress(escaped: string): string {
  return escaped.replace(/_([0-9a-fA-F]+)_/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

function hasFileExtension(entrypoint: string): boolean {
  const base = entrypoint.slice(entrypoint.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return false;
  }
  return FILE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * Convert a dotted module name to the path of its file, e.g. `pkg.mod` to
 * `pkg/mod.py`.
 */
export function moduleToFile(moduleName: string): string {
  return moduleName.split(".").join("/") + ".py";
}

/**
 * Convert a `.py` file path relative to the project directory to a dotted
 * module name, e.g. `pkg/mod.py` to `pkg.mod`. Returns undefined when the
 * path cannot be written as a module name, because a folder or file name
 * contains a dot or a colon. (Connect imports the module with
 * `importlib.import_module`, which does not require each part to be a valid
 * identifier, so names such as `my-app` work.)
 */
export function fileToModule(relPath: string): string | undefined {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized.endsWith(".py")) {
    return undefined;
  }
  const parts = normalized.slice(0, -3).split("/");
  if (parts.some((part) => part === "" || /[.:\s]/.test(part))) {
    return undefined;
  }
  return parts.join(".");
}

/**
 * Return the path of the file a configuration's entrypoint names, relative
 * to the configuration's project directory and using forward slashes.
 * Handles:
 *
 * - file paths: `app.py`, `sub/app.py`;
 * - module references: `pkg.mod` and `pkg.mod:obj` both give `pkg/mod.py`;
 * - Shiny Express: `shiny.express.app:<escaped path>` gives the unescaped path.
 *
 * Returns undefined when there is no entrypoint.
 */
export function entrypointFile(config: {
  entrypoint?: string;
}): string | undefined {
  const entrypoint = config.entrypoint?.trim();
  if (!entrypoint) {
    return undefined;
  }
  if (isShinyExpressEntrypoint(entrypoint)) {
    return unescapeShinyExpress(entrypoint.slice(SHINY_EXPRESS_PREFIX.length));
  }

  const colon = entrypoint.indexOf(":");
  if (colon > 0) {
    let moduleName = entrypoint.slice(0, colon);
    // Connect strips a trailing `.py` from the module part.
    if (moduleName.endsWith(".py")) {
      moduleName = moduleName.slice(0, -3);
    }
    return moduleToFile(moduleName);
  }

  const normalized = entrypoint.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !normalized.includes("/") &&
    !hasFileExtension(normalized) &&
    DOTTED_MODULE_RE.test(normalized)
  ) {
    return moduleToFile(normalized);
  }
  return normalized;
}
