// Copyright (C) 2026 by Posit Software, PBC.

// Non-interactive project root and app object selection, for callers that
// can't prompt (the LLM tools). Uses the same rules as the new-deployment
// wizard: the preselected project root, and the app object that the rules
// pick without asking. Either can be overridden.

import * as path from "path";
import { ConfigurationInspectionResult } from "src/api/types/configurations";
import {
  entrypointFile,
  isShinyExpressEntrypoint,
} from "src/api/types/entrypoint";
import { rebaseInspectionResult } from "./index";
import {
  canMoveProjectRoot,
  isImportBasedPythonType,
  listProjectRootCandidates,
} from "./projectRoot";
import {
  automaticAppObject,
  ChosenAppObject,
  chooseAppObject,
  entrypointObjectRef,
  isValidAppObject,
  readModuleInfo,
} from "./pythonAppObject";

export type DeployTargetOptions = {
  // Workspace-relative project root to use instead of the preselected one.
  projectDir?: string;
  // App object to use instead of the one the rules pick.
  entrypointObject?: string;
  pythonPath?: string;
  rPath?: string;
};

export type DeployTarget =
  | {
      status: "ok";
      result: ConfigurationInspectionResult;
      // The project roots that were considered, when the root could move.
      projectDirCandidates?: string[];
    }
  | {
      status: "needs-entrypoint-object";
      message: string;
      candidates: string[];
    }
  | { status: "invalid"; error: string };

function toPosix(p: string): string {
  return path.posix.normalize(p.split(path.sep).join("/") || ".");
}

/**
 * Settle the project root and app object for an inspection result of a
 * single entrypoint, without prompting.
 *
 * @param result The inspection result for the entrypoint's own folder.
 * @param workspaceRoot Absolute path of the workspace root.
 */
export async function resolveDeployTarget(
  result: ConfigurationInspectionResult,
  workspaceRoot: string,
  options: DeployTargetOptions = {},
): Promise<DeployTarget> {
  const config = result.configuration;
  const file = entrypointFile(config);
  if (!file) {
    return { status: "invalid", error: "The entrypoint is not set." };
  }
  const entryDir = toPosix(result.projectDir);
  const relEntrypoint = path.posix.join(entryDir, file);

  // Project root
  let target = result;
  let projectDirCandidates: string[] | undefined;
  const wantedRoot =
    options.projectDir === undefined ? undefined : toPosix(options.projectDir);
  if (canMoveProjectRoot(config.type) && entryDir !== ".") {
    const choice = await listProjectRootCandidates(
      workspaceRoot,
      relEntrypoint,
      config.type,
    );
    projectDirCandidates = choice.candidates.map((c) => c.relDir);
    const rootDir = wantedRoot ?? choice.preselected;
    if (!projectDirCandidates.includes(rootDir)) {
      return {
        status: "invalid",
        error: `projectDir "${options.projectDir}" must be the entrypoint's folder or one of its parents: ${projectDirCandidates.join(", ")}.`,
      };
    }
    if (rootDir !== entryDir) {
      target = await rebaseInspectionResult(result, workspaceRoot, rootDir, {
        pythonPath: options.pythonPath,
        rPath: options.rPath,
      });
    }
  } else if (wantedRoot !== undefined && wantedRoot !== entryDir) {
    return {
      status: "invalid",
      error: canMoveProjectRoot(config.type)
        ? `projectDir "${options.projectDir}" must be the entrypoint's folder or one of its parents, and ${relEntrypoint} is at the top of the workspace.`
        : `projectDir can differ from the entrypoint's folder only for Python apps (${config.type} must be deployed from ${entryDir}).`,
    };
  }
  const rootMoved = target !== result;

  // App object
  const targetConfig = target.configuration;
  const ref = targetConfig.entrypointObjectRef;
  if (
    !isImportBasedPythonType(targetConfig.type) ||
    (ref !== undefined && isShinyExpressEntrypoint(ref))
  ) {
    if (options.entrypointObject) {
      return {
        status: "invalid",
        error: `entrypointObject applies only to Flask, FastAPI, Dash, Shiny (not Shiny Express) and Gradio apps.`,
      };
    }
    return { status: "ok", result: target, projectDirCandidates };
  }

  let chosen: ChosenAppObject;
  if (options.entrypointObject) {
    const object = options.entrypointObject.trim();
    if (!isValidAppObject(object)) {
      return {
        status: "invalid",
        error: `entrypointObject "${options.entrypointObject}" must be a Python name, or names joined by dots.`,
      };
    }
    chosen = { object, isDefault: false, factory: false };
  } else {
    const info = await readModuleInfo(
      path.join(workspaceRoot, ...relEntrypoint.split("/")),
      options.pythonPath,
    );
    const choice = chooseAppObject(targetConfig.type, info);
    const automatic = automaticAppObject(choice);
    if (!automatic) {
      return {
        status: "needs-entrypoint-object",
        message:
          `Could not tell which object in ${relEntrypoint} is the app. Pass entrypointObject explicitly.` +
          (choice.kind === "pick" && choice.factoryProblem
            ? ` ${choice.factoryProblem}`
            : ""),
        candidates:
          choice.kind === "pick" ? choice.candidates.map((c) => c.name) : [],
      };
    }
    chosen = automatic;
  }

  const targetFile = entrypointFile(targetConfig) ?? file;
  const objectRef = entrypointObjectRef(targetFile, rootMoved, chosen);
  if (!objectRef.ok) {
    return { status: "invalid", error: objectRef.error };
  }
  return {
    status: "ok",
    result: {
      projectDir: target.projectDir,
      configuration: {
        ...targetConfig,
        entrypointObjectRef: objectRef.ref,
      },
    },
    projectDirCandidates,
  };
}
