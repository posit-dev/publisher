// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const gitSetting = vi.hoisted(() => {
  const setting: { value: string | string[] | null | undefined } = {
    value: undefined,
  };
  return setting;
});

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: (section: string) => ({
      get: (key: string) =>
        section === "git" && key === "path" ? gitSetting.value : undefined,
    }),
  },
}));

import { configuredGitPath } from "./settings";

describe("configuredGitPath", () => {
  let tmp: string;
  let git: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "git path "));
    git = path.join(tmp, "my git");
    fs.writeFileSync(git, "");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    gitSetting.value = undefined;
  });

  test.each([[undefined], [null], [""], [[]]])(
    "is undefined when git.path is %j",
    (value) => {
      gitSetting.value = value;
      expect(configuredGitPath()).toBeUndefined();
    },
  );

  test("uses a git.path that exists", () => {
    gitSetting.value = git;
    expect(configuredGitPath()).toBe(git);
  });

  test("is undefined when git.path doesn't exist", () => {
    gitSetting.value = path.join(tmp, "missing");
    expect(configuredGitPath()).toBeUndefined();
  });

  test("uses the first git.path in a list that exists", () => {
    gitSetting.value = [path.join(tmp, "missing"), git];
    expect(configuredGitPath()).toBe(git);
  });

  test("skips a git.path that is a directory", () => {
    gitSetting.value = [tmp, git];
    expect(configuredGitPath()).toBe(git);
  });
});
