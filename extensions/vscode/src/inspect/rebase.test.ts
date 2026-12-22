// Copyright (C) 2026 by Posit Software, PBC.

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ConfigurationInspectionResult,
  ContentType,
} from "src/api/types/configurations";
import { ProductType } from "src/api/types/contentRecords";
import { inspectProject, rebaseInspectionResult } from "./index";
import { resolveDeployTarget } from "./deployTarget";
import { collectFiles } from "src/bundler/collect";

vi.mock("src/logging");

// Reading an app object's name needs `python3` on the PATH.
const python = (() => {
  try {
    execFileSync("python3", ["-c", "import ast"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// Report requirements.txt as the package file when the folder has one, as the
// real detection does, without running Python.
vi.mock("src/interpreters/pythonInterpreter", async () => {
  const fsp = await import("fs/promises");
  const p = await import("path");
  return {
    detectPythonInterpreter: async (dir: string) => {
      let packageFile = "";
      try {
        await fsp.access(p.join(dir, "requirements.txt"));
        packageFile = "requirements.txt";
      } catch {
        // none
      }
      return {
        config: { version: "3.12.0", packageFile, packageManager: "auto" },
        preferredPath: "python3",
      };
    },
  };
});

vi.mock("src/interpreters/rInterpreter", () => ({
  detectRInterpreter: vi.fn().mockResolvedValue({
    config: { version: "4.4.0", packageFile: "renv.lock", packageManager: "" },
    preferredPath: "R",
  }),
}));

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

async function inspectEntrypoint(
  root: string,
  relDir: string,
  entrypoint: string,
): Promise<ConfigurationInspectionResult> {
  const results = await inspectProject({
    projectDir: path.join(root, relDir),
    entrypoint,
    relativeDir: relDir,
  });
  expect(results).toHaveLength(1);
  return results[0]!;
}

describe("rebaseInspectionResult", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rebase test "));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("a package layout moves up to the folder with requirements.txt", async () => {
    writeFiles(tmp, {
      "proj/requirements.txt": "starlette\n",
      "proj/shared.py": "",
      "proj/src/pkg/__init__.py": "",
      "proj/src/pkg/server.py": [
        "from starlette.applications import Starlette",
        "from fastapi import FastAPI",
        "import shared",
        "app = Starlette()",
      ].join("\n"),
    });
    const relDir = path.join("proj", "src", "pkg");
    const detected = await inspectEntrypoint(tmp, relDir, "server.py");
    expect(detected.configuration.type).toBe(ContentType.PYTHON_FASTAPI);

    const rebased = await rebaseInspectionResult(detected, tmp, "proj");
    expect(rebased.projectDir).toBe("proj");
    const cfg = rebased.configuration;
    expect(cfg.type).toBe(ContentType.PYTHON_FASTAPI);
    expect(cfg.entrypoint).toBe("src/pkg/server.py");
    expect(cfg.entrypointObjectRef).toBeUndefined();
    expect(cfg.title).toBe(detected.configuration.title);
    expect(cfg.title).toBe("pkg");
    expect(cfg.files).toEqual(["*", "/requirements.txt"]);
    expect(cfg.python).toBeDefined();
    expect(cfg.productType).toBe(ProductType.CONNECT);
  });

  test("bundles every module in the new root", async () => {
    writeFiles(tmp, {
      "requirements.txt": "flask\n",
      "pkg/__init__.py": "",
      "pkg/models.py": "M = 1\n",
      "pkg/app/__init__.py": "",
      "pkg/app/server.py": [
        "from flask import Flask",
        "from ..models import M",
        "from pkg import (",
        "    models,",
        ")",
        "app = Flask(__name__)",
      ].join("\n"),
    });
    const detected = await inspectEntrypoint(
      tmp,
      path.join("pkg", "app"),
      "server.py",
    );
    const rebased = await rebaseInspectionResult(detected, tmp, ".");
    const bundled = (await collectFiles(tmp, rebased.configuration.files!))
      .filter((entry) => !entry.isDirectory)
      .map((entry) => entry.relativePath)
      .sort();
    expect(bundled).toEqual([
      "pkg/__init__.py",
      "pkg/app/__init__.py",
      "pkg/app/server.py",
      "pkg/models.py",
      "requirements.txt",
    ]);
  });

  test("Shiny Express gets a reference to the path from the new root", async () => {
    writeFiles(tmp, {
      "requirements.txt": "shiny\n",
      "my app/app.py": "from shiny.express import ui\nui.h1('hi')\n",
    });
    const detected = await inspectEntrypoint(tmp, "my app", "app.py");
    expect(detected.configuration.entrypointObjectRef).toBe(
      "shiny.express.app:app_2e_py",
    );
    const rebased = await rebaseInspectionResult(detected, tmp, ".");
    expect(rebased.configuration.entrypoint).toBe("my app/app.py");
    expect(rebased.configuration.entrypointObjectRef).toBe(
      "shiny.express.app:my_20_app_2f_app_2e_py",
    );
    expect(rebased.configuration.files).toEqual(["*", "/requirements.txt"]);
  });

  test("re-runs the rpy2 check at the new root", async () => {
    writeFiles(tmp, {
      "requirements.txt": "rpy2\nstreamlit\n",
      "sub/app.py": "import streamlit as st\n",
    });
    const detected = await inspectEntrypoint(tmp, "sub", "app.py");
    expect(detected.configuration.r).toBeUndefined();
    const rebased = await rebaseInspectionResult(detected, tmp, ".");
    expect(rebased.configuration.type).toBe(ContentType.PYTHON_STREAMLIT);
    expect(rebased.configuration.entrypoint).toBe("sub/app.py");
    expect(rebased.configuration.r).toBeDefined();
    expect(rebased.configuration.files).toEqual([
      "*",
      "/requirements.txt",
      "/renv.lock",
    ]);
  });

  test("refuses a root that doesn't contain the entrypoint", async () => {
    writeFiles(tmp, { "a/app.py": "from flask import Flask\n" });
    const detected = await inspectEntrypoint(tmp, "a", "app.py");
    await expect(rebaseInspectionResult(detected, tmp, "b")).rejects.toThrow(
      /does not contain/,
    );
  });
});

describe("resolveDeployTarget", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deploy target "));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("the zendesk-mcp layout moves up and names the object", async () => {
    writeFiles(tmp, {
      "repo/requirements.txt": "mcp\n",
      "repo/zendesk_mcp/__init__.py": "",
      "repo/zendesk_mcp/tools.py": "",
      "repo/zendesk_mcp/server.py": [
        "from starlette.applications import Starlette",
        "from zendesk_mcp.tools import search",
        "app = Starlette()",
      ].join("\n"),
    });
    const detected = await inspectEntrypoint(
      tmp,
      path.join("repo", "zendesk_mcp"),
      "server.py",
    );
    const target = await resolveDeployTarget(detected, tmp);
    expect(target).toMatchObject({
      status: "ok",
      projectDirCandidates: ["repo/zendesk_mcp", "repo", "."],
    });
    if (target.status !== "ok") {
      return;
    }
    expect(target.result.projectDir).toBe("repo");
    expect(target.result.configuration.entrypoint).toBe(
      "zendesk_mcp/server.py",
    );
    expect(target.result.configuration.entrypointObjectRef).toBe(
      "zendesk_mcp.server:app",
    );
  });

  test("an unmoved root keeps a default app as the file name", async () => {
    writeFiles(tmp, {
      "sub/app.py": "from flask import Flask\napp = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, "sub", "app.py");
    const target = await resolveDeployTarget(detected, tmp);
    expect(target.status).toBe("ok");
    if (target.status === "ok") {
      expect(target.result.projectDir).toBe("sub");
      expect(target.result.configuration.entrypoint).toBe("app.py");
      expect(target.result.configuration.entrypointObjectRef).toBeUndefined();
    }
  });

  test.skipIf(!python)(
    "an object that isn't named app is written out",
    async () => {
      writeFiles(tmp, {
        "app.py": "from fastapi import FastAPI\napi = FastAPI()\n",
      });
      const detected = await inspectEntrypoint(tmp, ".", "app.py");
      const target = await resolveDeployTarget(detected, tmp);
      expect(target.status).toBe("ok");
      if (target.status === "ok") {
        expect(target.result.configuration.entrypointObjectRef).toBe("app:api");
      }
    },
  );

  test.skipIf(!python)("asks for the object when it can't tell", async () => {
    writeFiles(tmp, {
      "app.py": [
        "from fastapi import FastAPI",
        "public = FastAPI()",
        "admin = FastAPI()",
      ].join("\n"),
    });
    const detected = await inspectEntrypoint(tmp, ".", "app.py");
    expect(await resolveDeployTarget(detected, tmp)).toMatchObject({
      status: "needs-entrypoint-object",
      candidates: ["public", "admin"],
    });
    const target = await resolveDeployTarget(detected, tmp, {
      entrypointObject: "admin",
    });
    expect(target.status).toBe("ok");
    if (target.status === "ok") {
      expect(target.result.configuration.entrypointObjectRef).toBe("app:admin");
    }
  });

  test("rejects a projectDir that isn't a parent of the entrypoint", async () => {
    writeFiles(tmp, {
      "a/b/app.py": "from flask import Flask\napp = Flask(__name__)\n",
      "c/x.txt": "",
    });
    const detected = await inspectEntrypoint(
      tmp,
      path.join("a", "b"),
      "app.py",
    );
    expect(
      await resolveDeployTarget(detected, tmp, { projectDir: "c" }),
    ).toMatchObject({ status: "invalid" });
    const target = await resolveDeployTarget(detected, tmp, {
      projectDir: "a",
    });
    expect(target.status).toBe("ok");
    if (target.status === "ok") {
      expect(target.result.projectDir).toBe("a");
      expect(target.result.configuration.entrypointObjectRef).toBe("b.app:app");
    }
  });

  test("a projectDir for an app at the top of the workspace is rejected", async () => {
    writeFiles(tmp, {
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, ".", "app.py");
    expect(
      await resolveDeployTarget(detected, tmp, { projectDir: "sub" }),
    ).toEqual({
      status: "invalid",
      error: expect.stringContaining("app.py is at the top of the workspace"),
    });
  });

  test("a projectDir can differ only for Python apps", async () => {
    writeFiles(tmp, { "my site/index.html": "<html></html>\n" });
    const detected = await inspectEntrypoint(tmp, "my site", "index.html");
    expect(
      await resolveDeployTarget(detected, tmp, { projectDir: "." }),
    ).toEqual({
      status: "invalid",
      error: expect.stringContaining("must be deployed from my site"),
    });
    // Naming the folder it is already in is fine.
    expect(
      await resolveDeployTarget(detected, tmp, { projectDir: "my site" }),
    ).toMatchObject({ status: "ok", result: { projectDir: "my site" } });
  });

  test("rejects an entrypointObject that isn't a Python name", async () => {
    writeFiles(tmp, {
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, ".", "app.py");
    expect(
      await resolveDeployTarget(detected, tmp, { entrypointObject: "app()" }),
    ).toEqual({
      status: "invalid",
      error: expect.stringContaining('entrypointObject "app()"'),
    });
  });

  test("rejects an entrypointObject for content without an app object", async () => {
    writeFiles(tmp, { "app.py": "import streamlit as st\nst.write('hi')\n" });
    const detected = await inspectEntrypoint(tmp, ".", "app.py");
    expect(detected.configuration.type).toBe(ContentType.PYTHON_STREAMLIT);
    expect(
      await resolveDeployTarget(detected, tmp, { entrypointObject: "app" }),
    ).toEqual({
      status: "invalid",
      error: expect.stringContaining("entrypointObject applies only to"),
    });
  });

  test("rejects an entrypointObject in a file that can't be a module", async () => {
    writeFiles(tmp, {
      "my app.py": "from flask import Flask\napi = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, ".", "my app.py");
    expect(
      await resolveDeployTarget(detected, tmp, { entrypointObject: "api" }),
    ).toEqual({
      status: "invalid",
      error: expect.stringContaining("can't import my app.py as a module"),
    });
  });

  test("rejects a result with no entrypoint", async () => {
    writeFiles(tmp, {
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, ".", "app.py");
    detected.configuration.entrypoint = undefined;
    expect(await resolveDeployTarget(detected, tmp)).toEqual({
      status: "invalid",
      error: "The entrypoint is not set.",
    });
  });

  test("asks before leaving a folder with its own dependency file", async () => {
    writeFiles(tmp, {
      "shared.py": "",
      "api/requirements.txt": "flask\n",
      "api/app.py":
        "import shared\nfrom flask import Flask\napp = Flask(__name__)\n",
    });
    const detected = await inspectEntrypoint(tmp, "api", "app.py");
    expect(await resolveDeployTarget(detected, tmp)).toEqual({
      status: "needs-project-dir",
      message: expect.stringContaining("(shared)"),
      candidates: ["api", "."],
    });
    for (const projectDir of ["api", "."]) {
      expect(
        await resolveDeployTarget(detected, tmp, { projectDir }),
      ).toMatchObject({ status: "ok", result: { projectDir } });
    }
  });

  test.skipIf(!python)(
    "warns that Connect Cloud can't be given an app object",
    async () => {
      writeFiles(tmp, {
        "main.py": "from fastapi import FastAPI\napi = FastAPI()\n",
      });
      const detected = await inspectEntrypoint(tmp, ".", "main.py");
      const target = await resolveDeployTarget(detected, tmp, {
        connectCloud: true,
      });
      expect(target).toMatchObject({
        status: "ok",
        warning: expect.stringContaining("the app object api in main.py"),
      });
      expect(
        await resolveDeployTarget(detected, tmp, {
          connectCloud: true,
          entrypointObject: "api",
        }),
      ).toMatchObject({ status: "invalid" });
    },
  );
});
