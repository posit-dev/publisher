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
      "ssh://git@ssh.github.com:443/org/repo.git",
      "https://github.com/org/repo.git",
    ],
    [
      "git@gitlab.com:group/subgroup/repo.git",
      "https://gitlab.com/group/subgroup/repo.git",
    ],
    [
      "ssh://git@altssh.gitlab.com:443/group/repo.git",
      "https://gitlab.com/group/repo.git",
    ],
    [
      "git@ssh.dev.azure.com:v3/org/project/repo",
      "https://dev.azure.com/org/project/_git/repo",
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

  test("returns undefined outside a repository", async () => {
    expect(await detectGitMetadata(tmp, [])).toBeUndefined();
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
    expect(await detectGitMetadata(project, ["app.py"])).toEqual({
      source: "git",
      source_commit: head(repo),
      source_description: "Add the app",
      source_branch: "main",
      source_repo: "https://github.com/org/repo.git",
    });
  });

  test("marks the commit dirty when a bundled file is modified", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "app.py"), "print('bye')\n");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_repo).toBeUndefined();
  });

  test("marks the commit dirty when a bundled file is modified, with diff.relative set", async () => {
    const { repo, project } = initRepo();
    git(repo, "config", "diff.relative", "true");
    fs.writeFileSync(path.join(project, "app.py"), "print('bye')\n");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("reads the bare branch name when a tag has the same name", async () => {
    const { repo, project } = initRepo();
    git(repo, "tag", "main");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_branch).toBe("main");
  });

  test("marks the commit dirty when a bundled file is staged", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "app.py"), "print('bye')\n");
    git(repo, "add", ".");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("marks the commit dirty when a bundled file is untracked", async () => {
    const { repo, project } = initRepo();
    fs.mkdirSync(path.join(project, "sub dir"));
    fs.writeFileSync(path.join(project, "sub dir", "new file.py"), "");
    const meta = await detectGitMetadata(project, [
      "app.py",
      "sub dir/new file.py",
    ]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("marks the commit dirty when a bundled file is gitignored", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.csv\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore");
    fs.writeFileSync(path.join(project, "data.csv"), "a,b\n");
    const meta = await detectGitMetadata(project, ["app.py", "data.csv"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("marks the commit dirty when a tracked file is deleted", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "helper.py"), "");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "helper");
    fs.rmSync(path.join(project, "helper.py"));
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
  });

  test("ignores a deleted file that wouldn't be bundled", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "notes.md"), "");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "notes");
    fs.rmSync(path.join(project, "notes.md"));
    const meta = await detectGitMetadata(project, ["app.py"], {
      isBundledPath: (file) => file.endsWith(".py"),
    });
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("marks the commit dirty when a file that would be bundled is deleted", async () => {
    const { repo, project } = initRepo();
    fs.mkdirSync(path.join(project, "sub dir"));
    fs.writeFileSync(path.join(project, "sub dir", "helper.py"), "");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "helper");
    fs.rmSync(path.join(project, "sub dir", "helper.py"));
    const checked: string[] = [];
    const meta = await detectGitMetadata(project, ["app.py"], {
      isBundledPath: (file) => {
        checked.push(file);
        return file.endsWith(".py");
      },
    });
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(checked).toEqual(["sub dir/helper.py"]);
  });

  test("returns undefined when the git executable isn't found", async () => {
    const { project } = initRepo();
    expect(
      await detectGitMetadata(project, ["app.py"], {
        gitPath: path.join(tmp, "no such git"),
      }),
    ).toBeUndefined();
  });

  test("ignores untracked and modified files left out of the bundle", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(project, "notes.md"), "");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "notes");
    fs.writeFileSync(path.join(project, "notes.md"), "changed");
    fs.writeFileSync(path.join(project, "scratch.py"), "");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("ignores changes outside the project directory", async () => {
    const { repo, project } = initRepo();
    fs.writeFileSync(path.join(repo, "elsewhere.txt"), "");
    fs.writeFileSync(path.join(repo, "app.py"), "");
    const meta = await detectGitMetadata(project, ["app.py"]);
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
    const meta = await detectGitMetadata(project, [
      "app.py",
      ".posit/publish/deployments/renv.lock",
    ]);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("ignores a modified or deleted, committed deployment record", async () => {
    const { repo, project } = initRepo();
    const deployments = path.join(project, ".posit", "publish", "deployments");
    fs.mkdirSync(deployments, { recursive: true });
    fs.writeFileSync(path.join(deployments, "p.toml"), "bundle_id = '1'\n");
    fs.writeFileSync(path.join(deployments, "q.toml"), "bundle_id = '1'\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "records");
    fs.writeFileSync(path.join(deployments, "p.toml"), "bundle_id = '2'\n");
    fs.rmSync(path.join(deployments, "q.toml"));
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(head(repo));
  });

  test("marks the commit dirty when git can't list files", async () => {
    const { repo, project } = initRepo();
    // A corrupt index breaks `ls-files` but not `rev-parse` or `log`.
    fs.writeFileSync(path.join(repo, ".git", "index"), "not an index");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    expect(meta?.source_description).toBe("Add the app");
  });

  test("returns undefined when canceled", async () => {
    const { project } = initRepo();
    const controller = new AbortController();
    controller.abort();
    expect(
      await detectGitMetadata(project, ["app.py"], {
        signal: controller.signal,
      }),
    ).toBeUndefined();
  });

  test("uses an exact tag for a detached HEAD", async () => {
    const { repo, project } = initRepo();
    git(repo, "tag", "v1.0.0");
    git(repo, "checkout", "-q", "--detach");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_branch).toBe("v1.0.0");
  });

  test("uses the only remote when there is no origin", async () => {
    const { repo, project } = initRepo();
    git(repo, "remote", "add", "upstream", "git@github.com:org/repo.git");
    const meta = await detectGitMetadata(project, ["app.py"]);
    expect(meta?.source_repo).toBe("https://github.com/org/repo.git");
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
      const meta = await detectGitMetadata(project, ["app.py"]);
      expect(meta?.source_description).toBe("Signed change");
    },
  );

  describe("with a submodule in the project", () => {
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

    test("treats files in an unchanged submodule as committed", async () => {
      const { repo, project } = initRepo();
      addSubmodule(repo);
      const meta = await detectGitMetadata(project, ["app.py", "lib/util.py"]);
      expect(meta?.source_commit).toBe(head(repo));
    });

    test("marks the commit dirty when a bundled submodule file is modified", async () => {
      const { repo, project } = initRepo();
      const lib = addSubmodule(repo);
      git(repo, "config", "diff.ignoreSubmodules", "all");
      fs.writeFileSync(path.join(lib, "util.py"), "x = 2\n");
      const meta = await detectGitMetadata(project, ["app.py", "lib/util.py"]);
      expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    });
  });

  describe("with a bundled file outside the project directory", () => {
    test("treats it as committed when it is", async () => {
      const { repo, project } = initRepo();
      fs.writeFileSync(path.join(repo, "renv.lock"), "{}\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "lockfile");
      const meta = await detectGitMetadata(project, ["app.py", "../renv.lock"]);
      expect(meta?.source_commit).toBe(head(repo));
    });

    test("marks the commit dirty when it is modified", async () => {
      const { repo, project } = initRepo();
      fs.writeFileSync(path.join(repo, "renv.lock"), "{}\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "lockfile");
      fs.writeFileSync(path.join(repo, "renv.lock"), "{ }\n");
      const meta = await detectGitMetadata(project, ["app.py", "../renv.lock"]);
      expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    });

    test("marks the commit dirty when it is outside the repository", async () => {
      const { repo, project } = initRepo();
      const meta = await detectGitMetadata(project, [
        "app.py",
        "../../renv.lock",
      ]);
      expect(meta?.source_commit).toBe(`${head(repo)}-dirty`);
    });
  });
});
