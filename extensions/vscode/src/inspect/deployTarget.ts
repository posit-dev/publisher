// Copyright (C) 2026 by Posit Software, PBC.

// Non-interactive project root and app object selection, for callers that
// can't prompt (the LLM tools). Uses the same rules as the new-deployment
// wizard: the preselected project root, and the app object that the rules
// pick without asking. Either can be overridden.

import * as path from "path";
import { ConfigurationInspectionResult } from "src/api/types/configurations";
import { entrypointFile } from "src/api/types/entrypoint";
import { toPosix } from "src/utils/entrypointPaths";
import { rebaseInspectionResult } from "./index";
import { canMoveProjectRoot, listProjectRootCandidates } from "./projectRoot";
import {
  appObjectChoiceFor,
  cloudAppObjectWarning,
  ChosenAppObject,
  isValidAppObject,
  needsAppObject,
  withAppObject,
} from "./pythonAppObject";

export type DeployTargetOptions = {
  // Workspace-relative project root to use instead of the preselected one.
  projectDir?: string;
  // App object to use instead of the one the rules pick.
  entrypointObject?: string;
  // Deploying to Connect Cloud, where the entrypoint can't name an app object.
  connectCloud?: boolean;
  pythonPath?: string;
  rPath?: string;
};

export type DeployTarget =
  | {
      status: "ok";
      result: ConfigurationInspectionResult;
      // The project roots that were considered, when the root could move.
      projectDirCandidates?: string[];
      // Something the user should know before or after deploying.
      warning?: string;
    }
  | {
      status: "needs-project-dir";
      message: string;
      candidates: string[];
    }
  | {
      status: "needs-entrypoint-object";
      message: string;
      candidates: string[];
    }
  | { status: "invalid"; error: string };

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
      options.pythonPath,
    );
    projectDirCandidates = choice.candidates.map((c) => c.relDir);
    const rootDir = wantedRoot ?? choice.preselected;
    if (!projectDirCandidates.includes(rootDir)) {
      return {
        status: "invalid",
        error: `projectDir "${options.projectDir}" must be the entrypoint's folder or one of its parents: ${projectDirCandidates.join(", ")}.`,
      };
    }
    if (wantedRoot === undefined && choice.confirmMove) {
      const broken = choice.options[0]?.brokenImports.join(", ");
      return {
        status: "needs-project-dir",
        message: `${relEntrypoint} seems to import local modules from a parent folder (${broken}), but its own folder has a dependency file. Pass projectDir explicitly: "${entryDir}" deploys only that folder, and a parent deploys everything in the parent.`,
        candidates: choice.options.map((option) => option.relDir),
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
  if (!needsAppObject(target.configuration)) {
    if (options.entrypointObject) {
      return {
        status: "invalid",
        error: `entrypointObject applies only to Flask, FastAPI, Dash, Shiny (not Shiny Express) and Gradio apps.`,
      };
    }
    return { status: "ok", result: target, projectDirCandidates };
  }

  if (options.connectCloud) {
    if (options.entrypointObject) {
      return {
        status: "invalid",
        error: cloudAppObjectWarning(relEntrypoint, options.entrypointObject),
      };
    }
    const choice = await appObjectChoiceFor(
      target,
      workspaceRoot,
      options.pythonPath,
    );
    let warning: string | undefined;
    if (choice?.kind === "pick") {
      warning = cloudAppObjectWarning(relEntrypoint);
    } else if (choice && !choice.chosen.isDefault) {
      warning = cloudAppObjectWarning(relEntrypoint, choice.chosen.object);
    }
    return { status: "ok", result: target, projectDirCandidates, warning };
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
    chosen = { object, isDefault: false, moduleOnly: false };
  } else {
    const choice = await appObjectChoiceFor(
      target,
      workspaceRoot,
      options.pythonPath,
    );
    if (choice?.kind === "pick") {
      return {
        status: "needs-entrypoint-object",
        message:
          `Could not tell which object in ${relEntrypoint} is the app. Pass entrypointObject explicitly.` +
          (choice.factoryProblem ? ` ${choice.factoryProblem}` : ""),
        candidates: choice.candidates.map((c) => c.name),
      };
    }
    if (!choice) {
      return { status: "ok", result: target, projectDirCandidates };
    }
    chosen = choice.chosen;
  }

  const applied = withAppObject(target, rootMoved, chosen);
  if (!applied.ok) {
    return { status: "invalid", error: applied.error };
  }
  return { status: "ok", result: applied.result, projectDirCandidates };
}
