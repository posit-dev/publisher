// Copyright (C) 2026 by Posit Software, PBC.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  detectGitMetadata,
  normalizeGitUrl,
  serverSupportsBundleMetadata,
} from "./gitMetadata";

vi.mock("../logging", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("normalizeGitUrl", () => {
  test.each([
    ["https://github.com/org/repo.git", "https://github.com/org/repo.git"],
    ["https://github.com/org/repo", "https://github.com/org/repo"],
    [
      "https://user:ghp_secret@github.com/org/repo.git",
      "https://github.com/org/repo.git",
    ],
    ["http://git.internal:8080/org/repo", "http://git.internal:8080/org/repo"],
    ["git@github.com:org/repo.git", "https://github.com/org/repo.git"],
    ["github.com:org/repo.git", "https://github.com/org/repo.git"],
    [
      "ssh://git@gitlab.example.com:2222/group/sub/repo.git",
      "https://gitlab.example.com/group/sub/repo.git",
    ],
    ["git://example.com/repo.git", "https://example.com/repo.git"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeGitUrl(input)).toBe(expected);
  });

  test.each([
    ["/srv/git/repo.git"],
    ["file:///srv/git/repo.git"],
    ["../other-repo"],
    ["C:\\repos\\thing"],
  ])("omits local remote %s", (input) => {
    expect(normalizeGitUrl(input)).toBeUndefined();
  });
});

describe("serverSupportsBundleMetadata", () => {
  test.each([
    ["2025.12.0", true],
    ["2025.12.1-dev+abc", true],
    ["2026.01.0", true],
    ["2025.11.0", false],
    ["2024.12.0", false],
    ["", false],
    [undefined, false],
    ["garbage", false],
  ])("%j → %s", (version, expected) => {
    expect(serverSupportsBundleMetadata(version)).toBe(expected);
  });
});

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasGit())("detectGitMetadata", () => {
  let tmp: string;

  function git(cwd: string, ...args: string[]) {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "git meta "));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function initRepo(): { repo: string; project: string } {
    const repo = path.join(tmp, "repo");
    const project = path.join(repo, "my app");
    fs.mkdirSync(project, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(project, "app.py"), "print('hi')\n");
    git(repo, "add", ".");
    git(
      repo,
      "commit",
      "-q",
      "-m",
      "Add the app",
      "-m",
      "A body paragraph that is not sent.",
    );
    return { repo, project };
  }

  function head(repo: string): string {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo })
      .toString()
      .trim();
  }

  test("returns undefined outside a repository", async () => {
    expect(await detectGitMetadata(tmp)).toBeUndefined();
  });

  test("reads commit, subject, branch, and origin from a subdirectory", async () => {
    const { repo, project } = initRepo();
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://user:token@github.com/org/repo.git",
    );
    expect(await detectGitMetadata(project)).toEqual({
      source: "git",
      source_commit: head(repo),
      source_description: "Add the app",
      source_branch: "main",
      source_repo: "https://github.com/org/repo.git",
    });
  });

  test("marks the commit dirty when the project has changes", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "new.py"), "");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_repo).toBeUndefined();
  });

  test("ignores changes outside the project directory", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(repo, "elsewhere.txt"), "");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("ignores Publisher's own files under .posit", async () => {
    const { repo, project } = initRepo();
    // Written during every deploy: the deployment record (untracked on a
    // first deploy), a staged lockfile, and the temporary R deps file.
    const deployments = path.join(project, ".posit", "publish", "deployments");
    fs.mkdirSync(deployments, { recursive: true });
    fs.writeFileSync(path.join(deployments, "prod.toml"), "id = 'x'\n");
    fs.writeFileSync(path.join(deployments, "renv.lock"), "{}\n");
    fs.writeFileSync(
      path.join(project, ".posit", "__publisher_deps.R"),
      "library(x)\n",
    );
    const meta = await detectGitMetadata(project);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("ignores a modified, committed deployment record", async () => {
    const { repo, project } = initRepo();
    const record = path.join(
      project,
      ".posit",
      "publish",
      "deployments",
      "p.toml",
    );
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, "bundle_id = '1'\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "record");
    fs.writeFileSync(record, "bundle_id = '2'\n");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("marks the commit dirty when git status fails", async () => {
    const { repo, project } = initRepo();
    // A corrupt index breaks `git status` but not `rev-parse` or `log`.
    fs.writeFileSync(path.join(repo, ".git", "index"), "not an index");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_description).toBe("Add the app");
  });

  test("returns undefined when canceled", async () => {
    const { project } = initRepo();
    const controller = new AbortController();
    controller.abort();
    expect(await detectGitMetadata(project, controller.signal)).toBeUndefined();
  });

  test("uses an exact tag for a detached HEAD", async () => {
    const { repo, project } = initRepo();
    git(repo, "tag", "v1.0.0");
    git(repo, "checkout", "-q", "--detach");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_branch).toBe("v1.0.0");
  });

  test("uses the only remote when there is no origin", async () => {
    const { repo, project } = initRepo();
    git(repo, "remote", "add", "upstream", "git@github.com:org/repo.git");
    const meta = await detectGitMetadata(project);
    expect(meta?.source_repo).toBe("https://github.com/org/repo.git");
  });
});
