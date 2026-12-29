// Copyright (C) 2026 by Posit Software, PBC.

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ContentType } from "src/api/types/configurations";
import {
  chooseAppObject,
  entrypointObjectRef,
  isAppConstructorCall,
  ModuleName,
  readModuleNames,
} from "./pythonAppObject";

const FIXTURE = `
import os
import gradio as gr
from fastapi import FastAPI as FA, APIRouter
from mcp.server.fastmcp import FastMCP

CONSTANT = 3
settings: dict = load_settings()
api = FA(title="x")
router = APIRouter()
mcp = FastMCP("zendesk")
asgi = mcp.streamable_http_app()
chained = FastMCP("x").sse_app()

with gr.Blocks() as ui:
    pass

def helper(a, b=1, *args, c, d=2, **kw):
    pass

async def lifespan(app):
    pass

class Thing:
    inner = FA()

if __name__ == "__main__":
    main_only = FA()

try:
    fallback = FA()
except ImportError:
    pass
`;

function hasPython(): string | undefined {
  for (const candidate of ["python3", "python"]) {
    try {
      execFileSync(candidate, ["-c", "import ast"], { stdio: "ignore" });
      return candidate;
    } catch {
      // try the next one
    }
  }
  return undefined;
}

const python = hasPython();

function byName(names: ModuleName[]) {
  return new Map(names.map((n) => [n.name, n]));
}

describe("reading module names", () => {
  let tmp: string;
  let file: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "app object "));
    file = path.join(tmp, "my server.py");
    fs.writeFileSync(file, FIXTURE);
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test.skipIf(!python)("a file Python can't parse has no names", async () => {
    const broken = path.join(tmp, "broken.py");
    fs.writeFileSync(broken, "api = FastAPI()\ndef oops(:\n");
    expect(await readModuleNames(broken, python)).toBeUndefined();
  });

  test("no interpreter means no names", async () => {
    expect(
      await readModuleNames(file, path.join(tmp, "no-such-python")),
    ).toBeUndefined();
  });

  test.skipIf(!python)("with the ast script", async () => {
    const names = byName((await readModuleNames(file, python)) ?? []);
    expect(names.get("api")).toEqual({
      name: "api",
      kind: "assign",
      call: "FA",
    });
    expect(names.get("CONSTANT")).toEqual({ name: "CONSTANT", kind: "assign" });
    expect(names.get("settings")?.call).toBe("load_settings");
    expect(names.get("asgi")?.call).toBe("mcp.streamable_http_app");
    expect(names.get("chained")?.call).toBe("FastMCP().sse_app");
    expect(names.get("ui")?.call).toBe("gr.Blocks");
    expect(names.get("gr")?.kind).toBe("import");
    expect(names.get("FA")?.kind).toBe("import");
    expect(names.get("helper")).toEqual({
      name: "helper",
      kind: "function",
      isAsync: false,
      requiredArgs: 2,
    });
    expect(names.get("lifespan")?.isAsync).toBe(true);
    expect(names.get("Thing")?.kind).toBe("class");
    expect(names.has("inner")).toBe(false);
    expect(names.has("main_only")).toBe(false);
    expect(names.get("fallback")?.call).toBe("FA");
  });
});

describe("isAppConstructorCall", () => {
  test("matches known constructors by dotted suffix", () => {
    const fastapi = ContentType.PYTHON_FASTAPI;
    expect(isAppConstructorCall(fastapi, "FastAPI")).toBe(true);
    expect(isAppConstructorCall(fastapi, "fastapi.FastAPI")).toBe(true);
    expect(isAppConstructorCall(fastapi, "falcon.asgi.App")).toBe(true);
    expect(isAppConstructorCall(fastapi, "MyFastAPI")).toBe(false);
    expect(isAppConstructorCall(fastapi, "mcp.streamable_http_app")).toBe(true);
    expect(isAppConstructorCall(fastapi, "FastMCP().http_app")).toBe(true);
    expect(isAppConstructorCall(ContentType.PYTHON_FLASK, "Flask")).toBe(true);
    expect(isAppConstructorCall(ContentType.PYTHON_FLASK, "falcon.App")).toBe(
      true,
    );
    expect(isAppConstructorCall(ContentType.PYTHON_GRADIO, "gr.Blocks")).toBe(
      true,
    );
    expect(isAppConstructorCall(ContentType.PYTHON_SHINY, "shiny.App")).toBe(
      true,
    );
    expect(isAppConstructorCall(ContentType.PYTHON_DASH, "FastAPI")).toBe(
      false,
    );
  });
});

describe("chooseAppObject", () => {
  const fastapi = ContentType.PYTHON_FASTAPI;

  test("rule 1: app, application or demo, in that order", () => {
    expect(
      chooseAppObject(fastapi, [
        { name: "demo", kind: "assign" },
        { name: "application", kind: "import" },
      ]),
    ).toEqual({
      kind: "chosen",
      chosen: { object: "application", isDefault: true, moduleOnly: false },
    });
  });

  test("rule 2: a factory with no required arguments", () => {
    expect(
      chooseAppObject(ContentType.PYTHON_FLASK, [
        {
          name: "create_app",
          kind: "function",
          isAsync: false,
          requiredArgs: 0,
        },
      ]),
    ).toEqual({
      kind: "chosen",
      chosen: { object: "create_app", isDefault: true, moduleOnly: true },
    });
  });

  test("a factory that needs arguments is explained, not used", () => {
    const choice = chooseAppObject(ContentType.PYTHON_FLASK, [
      { name: "make_app", kind: "function", isAsync: false, requiredArgs: 1 },
      { name: "server", kind: "assign", call: "Flask" },
      { name: "other", kind: "assign", call: "Flask" },
    ]);
    expect(choice.kind).toBe("pick");
    if (choice.kind === "pick") {
      expect(choice.factoryProblem).toContain("takes arguments");
    }
  });

  test("rule 4: exactly one strong candidate is picked", () => {
    expect(
      chooseAppObject(fastapi, [
        { name: "api", kind: "assign", call: "FastAPI" },
        { name: "router", kind: "assign", call: "APIRouter" },
        { name: "start", kind: "function", requiredArgs: 0 },
      ]),
    ).toEqual({
      kind: "chosen",
      chosen: { object: "api", isDefault: false, moduleOnly: false },
    });
  });

  test("rule 5: strong candidates first, then weak ones", () => {
    const choice = chooseAppObject(fastapi, [
      { name: "router", kind: "assign", call: "APIRouter" },
      { name: "public", kind: "assign", call: "FastAPI" },
      { name: "admin", kind: "assign", call: "fastapi.FastAPI" },
      { name: "CONST", kind: "assign" },
      { name: "helper", kind: "function", requiredArgs: 0 },
    ]);
    expect(choice).toEqual({
      kind: "pick",
      candidates: [
        { name: "public", call: "FastAPI", strong: true },
        { name: "admin", call: "fastapi.FastAPI", strong: true },
        { name: "router", call: "APIRouter", strong: false },
      ],
      factoryProblem: undefined,
    });
  });

  test("names that couldn't be read leave the search to Connect", () => {
    const choice = chooseAppObject(fastapi, undefined);
    expect(choice).toEqual({
      kind: "chosen",
      chosen: { object: "app", isDefault: true, moduleOnly: true },
    });
    if (choice.kind === "chosen") {
      expect(entrypointObjectRef("pkg/server.py", true, choice.chosen)).toEqual(
        { ok: true, ref: "pkg.server" },
      );
      expect(entrypointObjectRef("server.py", false, choice.chosen)).toEqual({
        ok: true,
        ref: undefined,
      });
    }
  });

  test("no strong candidates still offers weak ones", () => {
    const choice = chooseAppObject(fastapi, [
      { name: "server", kind: "assign", call: "build_server" },
    ]);
    expect(choice).toMatchObject({
      kind: "pick",
      candidates: [{ name: "server", strong: false }],
    });
  });
});

describe("entrypointObjectRef", () => {
  const plain = { object: "app", isDefault: true, moduleOnly: false };

  const api = { object: "api", isDefault: false, moduleOnly: false };

  test("unchanged root with a default app keeps the file name", () => {
    expect(entrypointObjectRef("app.py", false, plain)).toEqual({
      ok: true,
      ref: undefined,
    });
    // No module reference is needed, so the file name can be anything.
    expect(entrypointObjectRef("my app.py", false, plain)).toEqual({
      ok: true,
      ref: undefined,
    });
  });

  test("a chosen object is written as module:object", () => {
    expect(entrypointObjectRef("app.py", false, api)).toEqual({
      ok: true,
      ref: "app:api",
    });
  });

  test("a moved root makes the object explicit", () => {
    expect(entrypointObjectRef("zendesk_mcp/server.py", true, plain)).toEqual({
      ok: true,
      ref: "zendesk_mcp.server:app",
    });
  });

  test("a factory after a moved root is written as the module alone", () => {
    expect(
      entrypointObjectRef("pkg/wsgi.py", true, {
        object: "create_app",
        isDefault: true,
        moduleOnly: true,
      }),
    ).toEqual({ ok: true, ref: "pkg.wsgi" });
  });

  test("fails when a needed module reference can't be written", () => {
    const chosenObject = entrypointObjectRef("my app.py", false, api);
    expect(chosenObject.ok).toBe(false);
    expect(!chosenObject.ok && chosenObject.error).toContain(
      "name the app object app",
    );
  });
});
