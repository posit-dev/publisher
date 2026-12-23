// Copyright (C) 2026 by Posit Software, PBC.

import path from "path";
import { describe, expect, test, vi } from "vitest";
import { ContentType } from "src/api/types/configurations";
import { ancestorDirs, configDeploysFile } from "./entrypointPaths";

vi.mock("src/logging");

describe("ancestorDirs", () => {
  test("lists the folder and its parents, deepest first", () => {
    expect(ancestorDirs("a/b c/d")).toEqual(["a/b c/d", "a/b c", "a", "."]);
    expect(ancestorDirs(path.join("a", "b"))).toEqual(["a/b", "a", "."]);
  });

  test("ignores a trailing slash", () => {
    expect(ancestorDirs("a/b/")).toEqual(["a/b", "a", "."]);
  });

  test("the workspace root gives only itself", () => {
    expect(ancestorDirs(".")).toEqual(["."]);
    expect(ancestorDirs("")).toEqual(["."]);
  });

  test("a folder outside the workspace gives nothing", () => {
    expect(ancestorDirs("../x")).toEqual([]);
  });
});

describe("configDeploysFile", () => {
  const fastapi = (entrypoint: string) => ({
    type: ContentType.PYTHON_FASTAPI,
    entrypoint,
  });

  test("matches a file entrypoint in the same folder", () => {
    expect(configDeploysFile(fastapi("app.py"), "sub", "sub/app.py")).toBe(
      true,
    );
    expect(configDeploysFile(fastapi("app.py"), ".", "app.py")).toBe(true);
    expect(configDeploysFile(fastapi("app.py"), ".", "sub/app.py")).toBe(false);
  });

  test("matches an entrypoint below the project directory", () => {
    expect(
      configDeploysFile(fastapi("sub/app.py"), "proj", "proj/sub/app.py"),
    ).toBe(true);
    expect(
      configDeploysFile(
        fastapi("zendesk_mcp.server:app"),
        "my proj",
        path.join("my proj", "zendesk_mcp", "server.py"),
      ),
    ).toBe(true);
    expect(
      configDeploysFile(
        {
          type: ContentType.PYTHON_SHINY,
          entrypoint: "shiny.express.app:sub_2f_app_2e_py",
        },
        ".",
        "sub/app.py",
      ),
    ).toBe(true);
  });

  test("does not match a file outside the project directory", () => {
    expect(configDeploysFile(fastapi("app.py"), "a", "b/app.py")).toBe(false);
  });

  test("keeps the R Shiny companion file match", () => {
    expect(
      configDeploysFile(
        { type: ContentType.R_SHINY, entrypoint: "server.R" },
        "shiny",
        "shiny/ui.R",
      ),
    ).toBe(true);
  });
});
