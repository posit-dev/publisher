// Copyright (C) 2026 by Posit Software, PBC.

import path from "path";
import { describe, expect, test, vi } from "vitest";
import { QuartoInspectOutput } from "./quartoInspectOutput";

const { mockStat } = vi.hoisted(() => ({
  mockStat: vi.fn(),
}));

vi.mock("src/logging");

vi.mock("fs/promises", () => ({
  stat: mockStat,
}));

function makeOutput(
  overrides: Record<string, unknown> = {},
): QuartoInspectOutput {
  const base = {
    quarto: { version: "1.4.553" },
    engines: ["markdown"],
    files: { input: [], configResources: [] },
    ...overrides,
  };
  return new QuartoInspectOutput(JSON.stringify(base), path.join("/project"));
}

describe("QuartoInspectOutput.fileAssetsDir", () => {
  test("returns path when companion directory exists", async () => {
    mockStat.mockResolvedValue({
      isDirectory: () => true,
    });

    const output = makeOutput();
    const input = path.join("/project", "doc.html");
    const result = await output.fileAssetsDir(input);
    expect(result).toBe(path.join("/project", "doc_files"));
  });

  test("returns undefined when companion directory does not exist", async () => {
    mockStat.mockRejectedValue(new Error("ENOENT"));

    const output = makeOutput();
    const input = path.join("/project", "doc.html");
    const result = await output.fileAssetsDir(input);
    expect(result).toBeUndefined();
  });

  test("returns undefined when path exists but is not a directory", async () => {
    mockStat.mockResolvedValue({
      isDirectory: () => false,
    });

    const output = makeOutput();
    const input = path.join("/project", "doc.html");
    const result = await output.fileAssetsDir(input);
    expect(result).toBeUndefined();
  });

  test("computes correct name from nested path", async () => {
    mockStat.mockResolvedValue({
      isDirectory: () => true,
    });

    const output = makeOutput();
    const input = path.join("/project", "subdir", "report.html");
    const result = await output.fileAssetsDir(input);
    expect(result).toBe(path.join("/project", "subdir", "report_files"));
  });
});

describe("QuartoInspectOutput.codeCellLanguages", () => {
  // Quarto lists the cells of an included file with the including page's,
  // naming the file they came from
  test("reports the languages of every document's cells, included ones too", () => {
    const output = makeOutput({
      engines: ["knitr"],
      fileInformation: {
        "page.qmd": {
          codeCells: [
            { file: "page.qmd", language: "r", source: "1\n" },
            { file: "_py.qmd", language: "python", source: "print(1)\n" },
          ],
        },
        "other.qmd": { codeCells: [{ language: "R", source: "2\n" }] },
        "plain.qmd": {},
      },
    });
    expect([...output.codeCellLanguages()].sort()).toEqual(["python", "r"]);
  });
});

describe("QuartoInspectOutput.documentsDeclaringResources", () => {
  // Quarto leaves `resources:` in a document's metadata as written: a string
  // for one glob, a list for several
  test("finds documents with `resources:` as a string or a non-empty list", () => {
    const projectDir = path.resolve(path.sep, "my project");
    const output = makeOutput({
      dir: projectDir,
      fileInformation: {
        "one.qmd": { metadata: { resources: "data.bin" } },
        "many.qmd": { metadata: { resources: ["a.bin", "b/*.txt"] } },
        "empty.qmd": { metadata: { resources: [] } },
        "blank.qmd": { metadata: { resources: "" } },
        "none.qmd": { metadata: { title: "None" } },
        "nometa.qmd": {},
      },
    });
    expect(output.documentsDeclaringResources().sort()).toEqual(
      [
        path.join(projectDir, "many.qmd"),
        path.join(projectDir, "one.qmd"),
      ].sort(),
    );
  });
});
