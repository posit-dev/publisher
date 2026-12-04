// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { entrypointDeploysFile, RShinyDetector } from "./rshiny";
import { ContentType } from "src/api/types/configurations";

vi.mock("src/logging");

describe("RShinyDetector", () => {
  const detector = new RShinyDetector();
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rshiny detector "));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const touch = (...names: string[]) => {
    for (const name of names) {
      fs.writeFileSync(path.join(tmpDir, name), "");
    }
  };

  const mkdir = (...names: string[]) => {
    for (const name of names) {
      fs.mkdirSync(path.join(tmpDir, name));
    }
  };

  test("detects app.R", async () => {
    touch("app.R");

    const configs = await detector.inferType(tmpDir);
    expect(configs).toEqual([
      {
        type: ContentType.R_SHINY,
        entrypoint: "app.R",
        files: ["/app.R"],
        r: {},
      },
    ]);
  });

  test("detects server.R", async () => {
    touch("server.R");

    const configs = await detector.inferType(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.entrypoint).toBe("server.R");
    expect(configs[0]?.files).toEqual(["/server.R"]);
  });

  test("includes ui.R and global.R with server.R", async () => {
    touch("server.R", "ui.R", "global.R");

    const configs = await detector.inferType(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.entrypoint).toBe("server.R");
    expect(configs[0]?.files).toEqual(["/server.R", "/ui.R", "/global.R"]);
  });

  test("includes www/ and R/ directories with server.R", async () => {
    touch("server.R", "ui.R");
    mkdir("www", "R");

    const configs = await detector.inferType(tmpDir);
    expect(configs[0]?.files).toEqual(["/server.R", "/ui.R", "/www", "/R"]);
  });

  test("includes www/ and R/ but not global.R with app.R", async () => {
    // shiny only sources global.R for the server.R layout
    touch("app.R", "global.R");
    mkdir("www", "R");

    const configs = await detector.inferType(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.files).toEqual(["/app.R", "/www", "/R"]);
  });

  test("ignores companions of the wrong kind", async () => {
    touch("server.R", "www", "R");
    mkdir("ui.R");

    const configs = await detector.inferType(tmpDir);
    expect(configs[0]?.files).toEqual(["/server.R"]);
  });

  test("matches names case-insensitively and keeps on-disk spelling", async () => {
    touch("Server.r", "UI.R", "Global.R");
    mkdir("WWW");

    const configs = await detector.inferType(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.entrypoint).toBe("Server.r");
    expect(configs[0]?.files).toEqual([
      "/Server.r",
      "/UI.R",
      "/Global.R",
      "/WWW",
    ]);
  });

  test("includes www/ and R/ when they are symlinks to directories", async () => {
    touch("server.R");
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "rshiny target "));
    try {
      // "junction" lets this run on Windows without admin rights; it is
      // ignored elsewhere.
      fs.symlinkSync(target, path.join(tmpDir, "www"), "junction");
      fs.symlinkSync(target, path.join(tmpDir, "R"), "junction");

      const configs = await detector.inferType(tmpDir);
      expect(configs[0]?.files).toEqual(["/server.R", "/www", "/R"]);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  test("prefers the entry of the expected kind when names differ only by case", async (ctx) => {
    touch("server.R", "r");
    if (fs.existsSync(path.join(tmpDir, "R"))) {
      ctx.skip(); // case-insensitive filesystem
    }
    mkdir("R");

    const configs = await detector.inferType(tmpDir);
    expect(configs[0]?.files).toEqual(["/server.R", "/R"]);
  });

  test("detects both app.R and server.R", async () => {
    touch("app.R", "server.R");

    const configs = await detector.inferType(tmpDir);
    expect(configs.map((c) => c.entrypoint)).toEqual(["app.R", "server.R"]);
  });

  test("returns empty when no R files exist", async () => {
    const configs = await detector.inferType(tmpDir);
    expect(configs).toHaveLength(0);
  });

  test("returns empty when the directory does not exist", async () => {
    const configs = await detector.inferType(path.join(tmpDir, "missing"));
    expect(configs).toHaveLength(0);
  });

  test("skips when entrypoint is not .R", async () => {
    touch("app.R");
    const configs = await detector.inferType(tmpDir, "app.py");
    expect(configs).toHaveLength(0);
  });

  test("filters to specific entrypoint", async () => {
    touch("app.R", "server.R");

    const configs = await detector.inferType(tmpDir, "app.R");
    expect(configs).toHaveLength(1);
    expect(configs[0]?.entrypoint).toBe("app.R");
  });

  test.each(["ui.R", "global.R"])(
    "selecting %s detects the server.R app",
    async (selected) => {
      touch("server.R", "ui.R", "global.R");

      const configs = await detector.inferType(tmpDir, selected);
      expect(configs).toHaveLength(1);
      expect(configs[0]?.type).toBe(ContentType.R_SHINY);
      expect(configs[0]?.entrypoint).toBe("server.R");
      expect(configs[0]?.files).toEqual(["/server.R", "/ui.R", "/global.R"]);
    },
  );

  test("selecting ui.R without server.R detects nothing", async () => {
    touch("ui.R", "global.R");

    const configs = await detector.inferType(tmpDir, "ui.R");
    expect(configs).toHaveLength(0);
  });

  test("selecting another R file detects nothing", async () => {
    touch("server.R", "ui.R", "helpers.R");

    const configs = await detector.inferType(tmpDir, "helpers.R");
    expect(configs).toHaveLength(0);
  });
});

describe("entrypointDeploysFile", () => {
  const shiny = (entrypoint?: string) => ({
    type: ContentType.R_SHINY,
    entrypoint,
  });

  test("matches the same file", () => {
    expect(entrypointDeploysFile(shiny("app.R"), "app.R")).toBe(true);
    expect(entrypointDeploysFile(shiny("server.R"), "server.R")).toBe(true);
    expect(
      entrypointDeploysFile(
        { type: ContentType.PYTHON_SHINY, entrypoint: "app.py" },
        "app.py",
      ),
    ).toBe(true);
  });

  test("matches ui.R and global.R to a Shiny server.R entrypoint", () => {
    expect(entrypointDeploysFile(shiny("server.R"), "ui.R")).toBe(true);
    expect(entrypointDeploysFile(shiny("server.R"), "global.R")).toBe(true);
    expect(entrypointDeploysFile(shiny("Server.r"), "UI.R")).toBe(true);
  });

  test("does not match ui.R to a non-Shiny server.R entrypoint", () => {
    for (const type of [ContentType.R_PLUMBER, ContentType.UNKNOWN]) {
      expect(
        entrypointDeploysFile({ type, entrypoint: "server.R" }, "ui.R"),
      ).toBe(false);
    }
  });

  test("does not match other files", () => {
    expect(entrypointDeploysFile(shiny(undefined), "ui.R")).toBe(false);
    expect(entrypointDeploysFile(shiny("app.R"), "ui.R")).toBe(false);
    expect(entrypointDeploysFile(shiny("server.R"), "helpers.R")).toBe(false);
    expect(entrypointDeploysFile(shiny("ui.R"), "server.R")).toBe(false);
    expect(entrypointDeploysFile(shiny("app.R"), "server.R")).toBe(false);
  });
});
