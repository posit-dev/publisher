// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createBundle } from "../bundler/bundler";
import { newManifest } from "../bundler/manifest";
import type { ConfigurationDetails } from "../api/types/configurations";
import { buildBundleArchive } from "./publishShared";

// Writing a real archive here would race with bundler.test.ts, which sweeps
// every bundle temp dir in os.tmpdir() after each test.
vi.mock("../bundler/bundler", () => ({
  createBundle: vi.fn(),
}));

describe("buildBundleArchive", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "build bundle "));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  test("reports the original lockfile in place of its staged copy", async () => {
    const lockfile = path.join(projectDir, "renv", "profiles", "prod lock");
    fs.mkdirSync(path.dirname(lockfile), { recursive: true });
    fs.writeFileSync(lockfile, "{}\n");
    vi.mocked(createBundle).mockResolvedValue({
      bundlePath: "unused",
      bundleSize: 0,
      bundleChecksum: "",
      manifest: newManifest(),
      fileCount: 2,
      totalSize: 0,
      sourceFiles: ["app.R", ".posit/publish/deployments/renv.lock"],
    });
    // Only `files` is read; the rest of the configuration doesn't apply.
    const config = { files: ["app.R"] } as unknown as ConfigurationDetails;

    const result = await buildBundleArchive(
      projectDir,
      config,
      newManifest(),
      lockfile,
    );

    const bundledWith = vi.mocked(createBundle).mock.calls[0]?.[0].filePatterns;
    expect(bundledWith).toContain(".posit/publish/deployments/renv.lock");
    expect(bundledWith).toContain("!renv.lock");
    // Callers see the patterns the bundle was actually made with.
    expect(result.filePatterns).toEqual(bundledWith);
    expect(result.sourceFiles).toEqual(["app.R", "renv/profiles/prod lock"]);
  });
});
