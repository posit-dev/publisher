// Copyright (C) 2026 by Posit Software, PBC.

import { describe, expect, test } from "vitest";
import {
  entrypointFile,
  fileToModule,
  isShinyExpressEntrypoint,
  moduleToFile,
  shinyExpressEntrypoint,
} from "./entrypoint";

describe("entrypointFile", () => {
  test.each([
    [undefined, undefined],
    ["", undefined],
    ["app.py", "app.py"],
    ["sub/app.py", "sub/app.py"],
    ["./sub/app.py", "sub/app.py"],
    ["sub\\app.py", "sub/app.py"],
    ["report.qmd", "report.qmd"],
    ["index.html", "index.html"],
    ["app.R", "app.R"],
    ["my report.Rmd", "my report.Rmd"],
    ["_quarto.yml", "_quarto.yml"],
    [".", "."],
    ["app", "app"],
    ["pkg.mod", "pkg/mod.py"],
    ["my-pkg.mod", "my-pkg/mod.py"],
    ["pkg.mod:obj", "pkg/mod.py"],
    ["pkg.mod:obj.attr", "pkg/mod.py"],
    ["app:api", "app.py"],
    ["app.py:api", "app.py"],
    ["zendesk_mcp.server:app", "zendesk_mcp/server.py"],
    ["shiny.express.app:app_2e_py", "app.py"],
    ["shiny.express.app:sub_2f_my_20_app_2e_py", "sub/my app.py"],
  ])("%s -> %s", (entrypoint, expected) => {
    expect(entrypointFile({ entrypoint })).toBe(expected);
  });
});

describe("shinyExpressEntrypoint", () => {
  test("escapes characters that are not valid in identifiers", () => {
    expect(shinyExpressEntrypoint("app.py")).toBe(
      "shiny.express.app:app_2e_py",
    );
    expect(shinyExpressEntrypoint("sub/app.py")).toBe(
      "shiny.express.app:sub_2f_app_2e_py",
    );
    expect(shinyExpressEntrypoint("1app.py")).toBe(
      "shiny.express.app:_31_app_2e_py",
    );
  });

  test("round-trips through entrypointFile", () => {
    for (const p of ["app.py", "a b/c-d.py", "x/y/z_1.py", "9lives.py"]) {
      expect(entrypointFile({ entrypoint: shinyExpressEntrypoint(p) })).toBe(p);
    }
  });

  test("isShinyExpressEntrypoint", () => {
    expect(isShinyExpressEntrypoint("shiny.express.app:app_2e_py")).toBe(true);
    expect(isShinyExpressEntrypoint("app.py")).toBe(false);
  });
});

describe("module conversions", () => {
  test("moduleToFile", () => {
    expect(moduleToFile("app")).toBe("app.py");
    expect(moduleToFile("a.b.c")).toBe("a/b/c.py");
  });

  test("fileToModule", () => {
    expect(fileToModule("app.py")).toBe("app");
    expect(fileToModule("a/b/c.py")).toBe("a.b.c");
    expect(fileToModule("a\\b.py")).toBe("a.b");
    expect(fileToModule("my-app/app.py")).toBe("my-app.app");
    expect(fileToModule("my.app/app.py")).toBeUndefined();
    expect(fileToModule("my app/app.py")).toBeUndefined();
    expect(fileToModule("app.R")).toBeUndefined();
  });
});
