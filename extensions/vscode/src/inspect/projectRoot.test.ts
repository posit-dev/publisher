// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ContentType } from "src/api/types/configurations";
import {
  canMoveProjectRoot,
  listProjectRootCandidates,
  parsePythonImports,
} from "./projectRoot";

vi.mock("src/logging");

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

describe("parsePythonImports", () => {
  test("finds absolute and relative imports", () => {
    const src = [
      "import os, sys",
      "import numpy as np",
      "import pkg.sub.mod",
      "from zendesk_mcp.tools import search",
      "from . import helpers",
      "from ..shared import util",
      "from .local import (",
      "    a,",
      "    b,",
      ")",
      "def f():",
      "    import inner_mod",
      "# import commented",
      "x = 1  # from fake import y",
    ].join("\n");
    const imports = parsePythonImports(src);
    expect(imports.absolute.sort()).toEqual(
      ["inner_mod", "numpy", "os", "pkg", "sys", "zendesk_mcp"].sort(),
    );
    expect(imports.relative).toEqual([
      { level: 1, module: "" },
      { level: 2, module: "shared" },
      { level: 1, module: "local" },
    ]);
  });
});

describe("canMoveProjectRoot", () => {
  test("Python apps can move, R and documents can't", () => {
    expect(canMoveProjectRoot(ContentType.PYTHON_FASTAPI)).toBe(true);
    expect(canMoveProjectRoot(ContentType.PYTHON_STREAMLIT)).toBe(true);
    expect(canMoveProjectRoot(ContentType.R_SHINY)).toBe(false);
    expect(canMoveProjectRoot(ContentType.JUPYTER_NOTEBOOK)).toBe(false);
    expect(canMoveProjectRoot(ContentType.QUARTO)).toBe(false);
    expect(canMoveProjectRoot(ContentType.HTML)).toBe(false);
  });
});

describe("listProjectRootCandidates", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "root picker "));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("lists the folder and each parent, with dependency files", async () => {
    writeFiles(tmp, {
      "requirements.txt": "",
      "proj/pyproject.toml": "",
      "proj/uv.lock": "",
      "proj/my app/app.py": "import streamlit as st\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      path.join("proj", "my app", "app.py"),
      ContentType.PYTHON_STREAMLIT,
    );
    expect(choice.candidates.map((c) => c.relDir)).toEqual([
      "proj/my app",
      "proj",
      ".",
    ]);
    expect(choice.candidates.map((c) => c.entrypointPath)).toEqual([
      "app.py",
      "my app/app.py",
      "proj/my app/app.py",
    ]);
    expect(choice.candidates.map((c) => c.dependencyFiles)).toEqual([
      [],
      ["pyproject.toml", "uv.lock"],
      ["requirements.txt"],
    ]);
    // No local imports: keep today's behavior.
    expect(choice.preselected).toBe("proj/my app");
    // Each parent brings dependency files the folders below it lack.
    expect(choice.options.map((o) => o.relDir)).toEqual([
      "proj/my app",
      "proj",
      ".",
    ]);
  });

  test("offers only roots that bring a new dependency file", async () => {
    writeFiles(tmp, {
      "requirements.txt": "",
      "proj/requirements.txt": "",
      "proj/app/app.py": "import flask\napp = flask.Flask(__name__)\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "proj/app/app.py",
      ContentType.PYTHON_FLASK,
    );
    // The workspace root's requirements.txt adds nothing over proj's.
    expect(choice.options.map((o) => o.relDir)).toEqual(["proj/app", "proj"]);
  });

  test("a single working root leaves nothing to ask", async () => {
    writeFiles(tmp, {
      "sub/app.py": "import flask\napp = flask.Flask(__name__)\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "sub/app.py",
      ContentType.PYTHON_FLASK,
    );
    expect(choice.candidates.map((c) => c.relDir)).toEqual(["sub", "."]);
    expect(choice.options.map((o) => o.relDir)).toEqual(["sub"]);
  });

  test("leaves out parents an import-based app can't be imported from", async () => {
    writeFiles(tmp, {
      "requirements.txt": "",
      "proj/my app/app.py": "import fastapi\napp = fastapi.FastAPI()\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      path.join("proj", "my app", "app.py"),
      ContentType.PYTHON_FASTAPI,
    );
    // A space can't be part of a module name.
    expect(choice.candidates.map((c) => c.relDir)).toEqual(["proj/my app"]);
    expect(choice.preselected).toBe("proj/my app");
  });

  test("an absolute import of a parent's package preselects that parent", async () => {
    writeFiles(tmp, {
      "repo/requirements.txt": "",
      "repo/zendesk_mcp/__init__.py": "",
      "repo/zendesk_mcp/tools.py": "",
      "repo/zendesk_mcp/server.py":
        "from zendesk_mcp.tools import search\nimport httpx\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "repo/zendesk_mcp/server.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe("repo");
    expect(choice.candidates[0]!.brokenImports).toEqual(["zendesk_mcp"]);
    expect(choice.candidates[1]!.brokenImports).toEqual([]);
    expect(choice.candidates[2]!.brokenImports).toEqual(["zendesk_mcp"]);
    expect(choice.options.map((o) => o.relDir)).toEqual(["repo"]);
  });

  test("a relative import sets a minimum depth", async () => {
    writeFiles(tmp, {
      "a/b/pkg/app.py": "from ..shared import x\n",
      "a/b/shared.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "a/b/pkg/app.py",
      ContentType.PYTHON_FLASK,
    );
    expect(choice.candidates.map((c) => c.brokenImports)).toEqual([
      ["..shared"],
      ["..shared"],
      [],
      [],
    ]);
    expect(choice.preselected).toBe("a");
  });

  test("warns when a higher root breaks sibling imports", async () => {
    writeFiles(tmp, {
      "flat/app.py": "import helpers\nimport flask\n",
      "flat/helpers.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "flat/app.py",
      ContentType.PYTHON_FLASK,
    );
    expect(choice.preselected).toBe("flat");
    expect(choice.candidates[0]!.brokenImports).toEqual([]);
    expect(choice.candidates[1]!.brokenImports).toEqual(["helpers"]);
    expect(choice.options.map((o) => o.relDir)).toEqual(["flat"]);
  });

  test("Streamlit keeps sibling imports working from any root", async () => {
    writeFiles(tmp, {
      "flat/app.py": "import streamlit as st\nimport helpers\n",
      "flat/helpers.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "flat/app.py",
      ContentType.PYTHON_STREAMLIT,
    );
    expect(choice.candidates.every((c) => c.brokenImports.length === 0)).toBe(
      true,
    );
    expect(choice.preselected).toBe("flat");
  });

  test("a folder named like the package it imports is not a local import", async () => {
    writeFiles(tmp, {
      "examples/streamlit/app.py": "import streamlit as st\nst.write(1)\n",
      "examples/dash/app.py": "from dash import Dash, html\napp = Dash()\n",
    });
    const streamlit = await listProjectRootCandidates(
      tmp,
      "examples/streamlit/app.py",
      ContentType.PYTHON_STREAMLIT,
    );
    expect(streamlit.preselected).toBe("examples/streamlit");
    expect(streamlit.candidates.map((c) => c.brokenImports)).toEqual([
      [],
      [],
      [],
    ]);
    const dash = await listProjectRootCandidates(
      tmp,
      "examples/dash/app.py",
      ContentType.PYTHON_DASH,
    );
    expect(dash.preselected).toBe("examples/dash");
    expect(dash.candidates[0]!.brokenImports).toEqual([]);
  });

  test("a folder on the entrypoint's path counts when it is a package", async () => {
    writeFiles(tmp, {
      "repo/pkg/__init__.py": "",
      "repo/pkg/routes.py": "",
      "repo/pkg/server.py": "from pkg import routes\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "repo/pkg/server.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe("repo");
    expect(choice.candidates[0]!.brokenImports).toEqual(["pkg"]);
  });

  test("conflicting signals fall back to the entrypoint's folder", async () => {
    writeFiles(tmp, {
      "p/app.py": "import helpers\nimport shared\n",
      "p/helpers.py": "",
      "shared.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "p/app.py",
      ContentType.PYTHON_FLASK,
    );
    expect(choice.preselected).toBe("p");
    expect(choice.options.map((o) => o.relDir)).toEqual(["p"]);
  });

  test("a folder without Python code is not a local import", async () => {
    writeFiles(tmp, {
      ".env": "SECRET=1",
      "redis/conf/redis.conf": "",
      "api/app.py": "import redis\nfrom fastapi import FastAPI\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "api/app.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe("api");
    expect(choice.options.map((o) => o.relDir)).toEqual(["api"]);
  });

  test("a namespace package without __init__.py is a local import", async () => {
    writeFiles(tmp, {
      "shared/db/models.py": "",
      "api/app.py": "from shared.db import models\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "api/app.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe(".");
    expect(choice.confirmMove).toBe(false);
  });

  test.each([
    ["requirements.txt", "Typing-Extensions>=4 # pinned\nplotly[express]\n"],
    [
      "pyproject.toml",
      '[project]\ndependencies = ["typing.extensions", "plotly>=5"]\n',
    ],
  ])("a package listed in %s is not a local import", async (file, deps) => {
    writeFiles(tmp, {
      "examples/plotly/app.py": "",
      "examples/typing_extensions/app.py": "",
      "examples/dash/app.py": "import plotly\nimport typing_extensions\n",
      [`examples/dash/${file}`]: deps,
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "examples/dash/app.py",
      ContentType.PYTHON_DASH,
    );
    expect(choice.preselected).toBe("examples/dash");
    expect(choice.options.map((o) => o.relDir)).toEqual(["examples/dash"]);
  });

  test("a requirement on a local path stays a local import", async () => {
    writeFiles(tmp, {
      "shared/__init__.py": "",
      "api/app.py": "import shared\n",
      "api/requirements.txt": "shared @ file:../shared\n-e ../shared\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "api/app.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe(".");
  });

  test("offers the entrypoint's folder too when it has its own dependency file", async () => {
    writeFiles(tmp, {
      "repo/shared.py": "",
      "repo/api/requirements.txt": "fastapi\n",
      "repo/api/app.py": "import shared\n",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "repo/api/app.py",
      ContentType.PYTHON_FASTAPI,
    );
    expect(choice.preselected).toBe("repo");
    expect(choice.confirmMove).toBe(true);
    expect(choice.options.map((o) => o.relDir)).toEqual(["repo/api", "repo"]);
  });

  test("finds imports after a semicolon", async () => {
    writeFiles(tmp, {
      "a/app.py": "import os; import helpers\n",
      "helpers.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "a/app.py",
      ContentType.PYTHON_FLASK,
    );
    expect(choice.preselected).toBe(".");
  });

  test("scans the text when Python can't run", async () => {
    writeFiles(tmp, {
      "a/app.py": "import os; import helpers\n",
      "helpers.py": "",
    });
    const choice = await listProjectRootCandidates(
      tmp,
      "a/app.py",
      ContentType.PYTHON_FLASK,
      path.join(tmp, "no python here"),
    );
    expect(choice.preselected).toBe(".");
  });

  test.each([ContentType.PYTHON_BOKEH, ContentType.PYTHON_PANEL])(
    "%s keeps sibling imports working from a parent",
    async (type) => {
      writeFiles(tmp, {
        "requirements.txt": "",
        "flat/app.py": "import helpers\n",
        "flat/helpers.py": "",
      });
      const choice = await listProjectRootCandidates(tmp, "flat/app.py", type);
      expect(choice.preselected).toBe("flat");
      expect(choice.options.map((o) => o.relDir)).toEqual(["flat", "."]);
    },
  );

  test("a relative import in a script doesn't move the root", async () => {
    writeFiles(tmp, { "a/app.py": "from . import x\n", "a/x.py": "" });
    const choice = await listProjectRootCandidates(
      tmp,
      "a/app.py",
      ContentType.PYTHON_STREAMLIT,
    );
    expect(choice.preselected).toBe("a");
  });
});
