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
    ["org-123@github.com:org/repo.git", "https://github.com/org/repo.git"],
    ["ssh://git@github.com/org/repo.git", "https://github.com/org/repo.git"],
    [
      "git@gitlab.com:group/subgroup/repo.git",
      "https://gitlab.com/group/subgroup/repo.git",
    ],
    ["git@bitbucket.org:team/repo.git", "https://bitbucket.org/team/repo.git"],
    [
      "git@git.example.com:/srv/repo.git",
      "https://git.example.com/srv/repo.git",
    ],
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

function hasSshKeygen(): boolean {
  try {
    execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" });
    return true;
  } catch (err) {
    // ssh-keygen exits nonzero for -?; only a missing binary is ENOENT.
    return !(err instanceof Error && "code" in err && err.code === "ENOENT");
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

  // Each test's repository is below `tmp`, so that is the default search root.
  const detect = (project: string, searchRoot = tmp, signal?: AbortSignal) =>
    detectGitMetadata(project, searchRoot, signal);

  test("returns undefined outside a repository", async () => {
    expect(await detect(tmp)).toBeUndefined();
  });

  test("ignores a repository above the search root", async () => {
    const { project } = initRepo();
    expect(await detect(project, project)).toBeUndefined();
  });

  test("uses a repository rooted at the search root", async () => {
    const { repo, project } = initRepo();
    expect((await detect(project, repo))?.source_commit).toBe(head(repo));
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
    expect(await detect(project)).toEqual({
      source: "git",
      source_commit: head(repo),
      source_description: "Add the app",
      source_branch: "main",
      source_repo: "https://github.com/org/repo.git",
    });
  });

  test("reads the bare branch name when a tag has the same name", async () => {
    const { repo, project } = initRepo();
    git(repo, "tag", "main");
    expect((await detect(project))?.source_branch).toBe("main");
  });

  test("omits the branch for a detached HEAD", async () => {
    const { repo, project } = initRepo();
    git(repo, "checkout", "-q", "--detach");
    const meta = await detect(project);
    expect(meta?.source_commit).toBe(head(repo));
    expect(meta?.source_branch).toBeUndefined();
  });

  test("marks the commit dirty when a file is modified", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "app.py"), "print('bye')\n");
    const meta = await detect(project);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_repo).toBeUndefined();
  });

  test("marks the commit dirty when a file is staged", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "app.py"), "print('bye')\n");
    git(repo, "add", ".");
    expect((await detect(project))?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("marks the commit dirty when a file is untracked", async () => {
    const { repo, project } = initRepo();
    fs.mkdirSync(path.join(project, "sub dir"));
    fs.writeFileSync(path.join(project, "sub dir", "new file.py"), "");
    expect((await detect(project))?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("marks the commit dirty when a file is deleted", async () => {
    const { repo, project } = initRepo();
    fs.rmSync(path.join(project, "app.py"));
    expect((await detect(project))?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("ignores changes outside the project directory", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(repo, "elsewhere.txt"), "");
    expect((await detect(project))?.source_commit).toBe(head(repo));
  });

  test("ignores Publisher's own files under .posit", async () => {
    const { repo, project } = initRepo();
    const deployments = path.join(project, ".posit", "publish", "deployments");
    fs.mkdirSync(deployments, { recursive: true });
    fs.writeFileSync(path.join(deployments, "p.toml"), "bundle_id = '1'\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "record");
    fs.writeFileSync(path.join(deployments, "p.toml"), "bundle_id = '2'\n");
    fs.writeFileSync(path.join(deployments, "renv.lock"), "{}\n");
    expect((await detect(project))?.source_commit).toBe(head(repo));
  });

  test("marks the commit dirty when git can't report the status", async () => {
    const { repo, project } = initRepo();
    // A corrupt index breaks `status` but not `rev-parse` or `log`.
    fs.writeFileSync(path.join(repo, ".git", "index"), "not an index");
    const meta = await detect(project);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_description).toBe("Add the app");
  });

  // Adding a submodule runs several git commands, which are slow on Windows.
  describe("with a submodule in the project", { timeout: 20_000 }, () => {
    function addSubmodule(repo: string): string {
      const lib = path.join(tmp, "lib repo");
      fs.mkdirSync(lib);
      git(lib, "init", "-q", "-b", "main");
      git(lib, "config", "user.email", "test@example.com");
      git(lib, "config", "user.name", "Test");
      git(lib, "config", "commit.gpgsign", "false");
      fs.writeFileSync(path.join(lib, "util.py"), "x = 1\n");
      git(lib, "add", ".");
      git(lib, "commit", "-q", "-m", "util");
      git(
        repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "-q",
        "add",
        lib,
        "my app/lib",
      );
      git(repo, "commit", "-q", "-m", "Add lib");
      return path.join(repo, "my app", "lib");
    }

    test("treats an unchanged submodule as committed", async () => {
      const { repo, project } = initRepo();
      addSubmodule(repo);
      expect((await detect(project))?.source_commit).toBe(head(repo));
    });

    test("marks the commit dirty when a submodule file is modified", async () => {
      const { repo, project } = initRepo();
      const lib = addSubmodule(repo);
      git(repo, "config", "diff.ignoreSubmodules", "all");
      fs.writeFileSync(path.join(lib, "util.py"), "x = 2\n");
      expect((await detect(project))?.source_commit).toBe(
        `${head(repo)}-dirty`,
      );
    });
  });

  test("returns undefined when canceled", async () => {
    const { project } = initRepo();
    const controller = new AbortController();
    controller.abort();
    expect(await detect(project, tmp, controller.signal)).toBeUndefined();
  });

  test.skipIf(!hasSshKeygen())(
    "reads only the subject of a signed commit with log.showSignature set",
    async () => {
      const { repo, project } = initRepo();
      const key = path.join(tmp, "signing key");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      const signers = path.join(tmp, "allowed signers");
      fs.writeFileSync(
        signers,
        `test@example.com ${fs.readFileSync(`${key}.pub`, "utf-8")}`,
      );
      git(repo, "config", "gpg.format", "ssh");
      git(repo, "config", "user.signingkey", key);
      git(repo, "config", "gpg.ssh.allowedSignersFile", signers);
      git(repo, "config", "log.showSignature", "true");
      git(repo, "commit", "-q", "-S", "--allow-empty", "-m", "Signed change");
      expect((await detect(project))?.source_description).toBe("Signed change");
    },
  );
});
