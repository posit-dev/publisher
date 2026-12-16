// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";
import {
  CancellationToken,
  LanguageModelTool,
  LanguageModelToolInvocationOptions,
  LanguageModelToolResult,
  LanguageModelTextPart,
} from "vscode";
import * as workspaces from "src/workspaces";
import { inspectProject } from "src/inspect";
import { resolveDeployTarget } from "src/inspect/deployTarget";
import { selectedInterpreterPaths } from "./interpreterPaths";
import {
  writeConfigToFile,
  createDeploymentRecord,
  loadAllConfigurations,
  loadAllDeployments,
  loadConfiguration,
} from "src/toml";
import { relativeProjectDir } from "src/toml/tomlHelpers";
import {
  entrypointFile,
  isConfigurationError,
  isContentRecordError,
  isShinyExpressEntrypoint,
} from "src/api";
import {
  Configuration,
  ConfigurationError,
  ContentType,
} from "src/api/types/configurations";
import {
  AllContentRecordTypes,
  ContentRecordError,
  ServerType,
} from "src/api/types/contentRecords";
import { newConfigFileNameFromTitle, newDeploymentName } from "src/utils/names";
import { getProductName, getProductType } from "src/utils/multiStepHelpers";
import { describeError } from "src/utils/errors";
import { extensionSettings } from "src/extension";
import type { LLMToolingHomeView, LLMToolingState } from "src/llm/types";

export interface DeployContentInput {
  directory: string;
  entrypoint: string;
  credentialName: string;
  title?: string;
  contentType?: string;
  deploymentName?: string;
  configurationName?: string;
  // Workspace-relative project root, when it should be a parent of
  // `directory` (Python apps only). Defaults to the root Publisher suggests.
  projectDir?: string;
  // The app object for Flask, FastAPI, Dash, Shiny and Gradio apps, e.g.
  // `api`. Defaults to the object Publisher finds.
  entrypointObject?: string;
}

export type DeployToolResult =
  | {
      status: "needs-credential";
      message: string;
      availableCredentials: string[];
    }
  | { status: "needs-content-type"; message: string; candidates: string[] }
  | {
      status: "needs-entrypoint-object";
      message: string;
      candidates: string[];
    }
  | {
      status: "success";
      deploymentName: string;
      configurationName: string;
      contentId: string;
      dashboardUrl: string;
      directUrl: string;
      logsUrl: string;
    }
  | { status: "failed"; error: string };

function isValidContentType(value: string): value is ContentType {
  const all: string[] = Object.values(ContentType);
  return all.includes(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function isFile(absPath: string): Promise<boolean> {
  try {
    return (await fs.stat(absPath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Read the `entrypoint` input, which can be a file in `directory`, or the
 * `configuredEntrypoint` that planDeployment reports: relative to the project
 * root, and possibly a module reference with an object, such as
 * `pkg.server:app`. Returns the file relative to `directory`, with forward
 * slashes, and the object when one is named.
 *
 * @param absDir Absolute path of `directory`.
 * @param absProjectDir Absolute path of the requested project root, if any.
 */
export async function readEntrypointInput(
  entrypoint: string,
  absDir: string,
  absProjectDir: string | undefined,
): Promise<{ file: string; entrypointObject?: string }> {
  const trimmed = entrypoint.trim();
  // A file that exists is taken as named. Otherwise read the input as a
  // module reference, which every import-based Python type reads the same.
  const file = (await isFile(path.join(absDir, trimmed)))
    ? trimmed.split(path.sep).join("/")
    : (entrypointFile({
        type: ContentType.PYTHON_FASTAPI,
        entrypoint: trimmed,
      }) ?? trimmed);
  const colon = trimmed.indexOf(":");
  const entrypointObject =
    colon > 0 && !isShinyExpressEntrypoint(trimmed)
      ? trimmed.slice(colon + 1) || undefined
      : undefined;

  if (absProjectDir !== undefined && !(await isFile(path.join(absDir, file)))) {
    const fromDir = path.relative(
      absDir,
      path.join(absProjectDir, ...file.split("/")),
    );
    if (
      !fromDir.startsWith("..") &&
      !path.isAbsolute(fromDir) &&
      (await isFile(path.join(absDir, fromDir)))
    ) {
      return { file: fromDir.split(path.sep).join("/"), entrypointObject };
    }
  }
  return { file, entrypointObject };
}

function isDeployContentInput(
  input: Partial<DeployContentInput>,
): input is DeployContentInput {
  return (
    isNonEmptyString(input.directory) &&
    isNonEmptyString(input.entrypoint) &&
    isNonEmptyString(input.credentialName)
  );
}

/**
 * Deploy a project to Posit Connect or Connect Cloud. Creates a configuration
 * and deployment record if none are supplied, then runs the headless deploy and
 * returns a structured result. Never accepts secrets — the target is named by
 * an existing stored credential.
 */
export class DeployContentTool implements LanguageModelTool<DeployContentInput> {
  constructor(
    private readonly state: LLMToolingState,
    private readonly homeViewProvider: LLMToolingHomeView,
    private readonly clientVersion: string,
  ) {}

  async invoke(
    options: LanguageModelToolInvocationOptions<DeployContentInput>,
    token: CancellationToken,
  ): Promise<LanguageModelToolResult> {
    const result = await this.run(options.input ?? {}, token);
    return new LanguageModelToolResult([
      new LanguageModelTextPart(JSON.stringify(result, null, 2)),
    ]);
  }

  /**
   * Core logic shared by the `vscode.lm` tool and the Positron agent command.
   * Returns the structured result object (never wrapped) so both call paths
   * reuse the same implementation. `token` is only available on the
   * `vscode.lm` path — the Positron agent command path has no equivalent, so
   * canceling the deploy there relies on the progress notification's own
   * cancel button.
   */
  async run(
    input: Partial<DeployContentInput> = {},
    token?: CancellationToken,
  ): Promise<DeployToolResult> {
    try {
      if (!isDeployContentInput(input)) {
        const missingFields: string[] = [];
        if (!isNonEmptyString(input.directory)) {
          missingFields.push("directory");
        }
        if (!isNonEmptyString(input.entrypoint)) {
          missingFields.push("entrypoint");
        }
        if (!isNonEmptyString(input.credentialName)) {
          missingFields.push("credentialName");
        }
        return {
          status: "failed",
          error: `Missing required deployment input: ${missingFields.join(", ")}.`,
        };
      }

      const { directory, entrypoint, credentialName } = input;
      const root = workspaces.path();
      if (!root) {
        return {
          status: "failed",
          error: "No workspace folder is open.",
        };
      }

      const resolvedDir = workspaces.resolveWithinWorkspace(root, directory);
      if (!resolvedDir.ok) {
        return {
          status: "failed",
          error: resolvedDir.error,
        };
      }

      // Use the canonical project directory for every lookup and write. This
      // keeps paths such as "./app" and "app" from referring to different
      // in-memory content records.
      const absDir = resolvedDir.absPath;
      const relDir = relativeProjectDir(absDir, root);

      // The project root, when the caller set one above `directory`.
      let projectDir: string | undefined;
      if (isNonEmptyString(input.projectDir)) {
        const resolvedRoot = workspaces.resolveWithinWorkspace(
          root,
          input.projectDir,
        );
        if (!resolvedRoot.ok) {
          return { status: "failed", error: resolvedRoot.error };
        }
        projectDir = relativeProjectDir(resolvedRoot.absPath, root);
      }

      let credential = this.state.findCredential(credentialName);
      if (!credential) {
        // planDeployment reads SecretStorage directly, while PublisherState
        // may still be loading its in-memory cache during extension startup.
        // Refresh before reporting that a credential is missing so the two
        // agent tools cannot disagree about an existing stored credential.
        await this.state.refreshCredentials();
        credential = this.state.findCredential(credentialName);
      }
      if (!credential) {
        const all = await this.state.credentialsService.list();
        return {
          status: "needs-credential",
          message: `No stored credential named "${credentialName}". Call addCredential (with target/serverUrl if known from context) and wait for its result — if it reports "added", call deployContent again with the same arguments to continue automatically. If it reports "canceled", ask the user how they'd like to proceed, or offer to pick from the available list.`,
          availableCredentials: all.map((c) => c.name),
        };
      }

      if (
        credential.serverType === ServerType.CONNECT_CLOUD &&
        !extensionSettings.enableConnectCloud()
      ) {
        return {
          status: "failed",
          error: `Credential "${credential.name}" targets Connect Cloud, which is disabled (positPublisher.enableConnectCloud). Ask the user to re-enable it, or deploy with a Connect credential instead.`,
        };
      }

      const expectedProductType = getProductType(credential.serverType);

      // Resolve the configuration: reuse an existing one, or create a new one.
      let configName = input.configurationName;
      if (configName) {
        const existingConfig = await loadConfiguration(
          configName,
          projectDir ?? relDir,
          root,
        );
        if (existingConfig.configuration.productType !== expectedProductType) {
          return {
            status: "failed",
            error: `Configuration "${configName}" targets ${getProductName(existingConfig.configuration.productType) ?? "an unrecognized product"}, but credential "${credential.name}" targets ${getProductName(expectedProductType)}. Pick a matching configuration, or omit configurationName to create a new one.`,
          };
        }
      }
      if (!configName) {
        const interpreterPaths = await selectedInterpreterPaths();
        const entrypointInput = await readEntrypointInput(
          entrypoint,
          absDir,
          projectDir === undefined ? undefined : path.resolve(root, projectDir),
        );
        const inspections = await inspectProject({
          projectDir: absDir,
          entrypoint: entrypointInput.file,
          relativeDir: relDir,
          ...interpreterPaths,
        });
        const match = inspections.find(
          (i) => entrypointFile(i.configuration) === entrypointInput.file,
        );
        if (!match) {
          const candidates = inspections
            .map((i) => entrypointFile(i.configuration))
            .filter(isNonEmptyString);
          const candidateMessage =
            candidates.length > 0
              ? ` Available entrypoints: ${candidates.join(", ")}.`
              : "";
          return {
            status: "failed",
            error: `Entrypoint "${entrypoint}" was not found in the project.${candidateMessage}`,
          };
        }

        const detectedType = match.configuration.type;
        const chosenType = input.contentType ?? detectedType;
        if (chosenType === ContentType.UNKNOWN) {
          return {
            status: "needs-content-type",
            message:
              "Could not determine the content type. Provide contentType explicitly.",
            candidates: Object.values(ContentType).filter(
              (t) => t !== ContentType.UNKNOWN,
            ),
          };
        }
        if (!isValidContentType(chosenType)) {
          return {
            status: "failed",
            error: `Invalid contentType "${chosenType}".`,
          };
        }

        // Settle the project root and app object, as the new-deployment
        // wizard would without prompting.
        const target = await resolveDeployTarget(
          {
            projectDir: relDir,
            configuration: { ...match.configuration, type: chosenType },
          },
          root,
          {
            projectDir,
            entrypointObject:
              input.entrypointObject ?? entrypointInput.entrypointObject,
            ...interpreterPaths,
          },
        );
        if (target.status === "invalid") {
          return { status: "failed", error: target.error };
        }
        if (target.status === "needs-entrypoint-object") {
          return target;
        }
        projectDir = relativeProjectDir(
          path.resolve(root, target.result.projectDir),
          root,
        );

        const configDetails = {
          ...target.result.configuration,
          title: input.title ?? target.result.configuration.title,
          productType: expectedProductType,
        };

        const existingConfigs = await loadAllConfigurations(projectDir, root);
        const existingConfigNames = existingConfigs
          .filter(
            (c: Configuration | ConfigurationError): c is Configuration => {
              return !isConfigurationError(c);
            },
          )
          .map((c) => c.configurationName);
        configName = newConfigFileNameFromTitle(
          configDetails.title || entrypoint,
          existingConfigNames,
        );
        await writeConfigToFile(configName, projectDir, root, configDetails);
      }
      const deployDir = projectDir ?? relDir;

      // Resolve the deployment record: reuse or create.
      let deploymentName = input.deploymentName;
      if (!deploymentName) {
        const existingDeployments = await loadAllDeployments(deployDir, root);
        const existingNames = existingDeployments
          .filter(
            (
              d: AllContentRecordTypes,
            ): d is Exclude<AllContentRecordTypes, ContentRecordError> => {
              return !isContentRecordError(d);
            },
          )
          .map((d) => d.deploymentName);
        deploymentName = newDeploymentName(existingNames);
        await createDeploymentRecord({
          saveName: deploymentName,
          projectDir: deployDir,
          rootDir: root,
          serverUrl: credential.url,
          serverType: credential.serverType,
          configName,
          cloudAccountName:
            credential.serverType === ServerType.CONNECT_CLOUD
              ? credential.accountName
              : undefined,
          clientVersion: this.clientVersion,
        });
      }

      const outcome = await this.homeViewProvider.deployProject(
        deploymentName,
        credentialName,
        configName,
        deployDir,
        token,
      );

      if (outcome.status === "success") {
        return {
          status: "success",
          deploymentName,
          configurationName: configName,
          contentId: outcome.result.contentId,
          dashboardUrl: outcome.result.dashboardUrl,
          directUrl: outcome.result.directUrl,
          logsUrl: outcome.result.logsUrl,
        };
      }
      if (outcome.status === "canceled") {
        return { status: "failed", error: "Deployment was canceled." };
      }
      return { status: "failed", error: outcome.message };
    } catch (error) {
      return {
        status: "failed",
        error: `Deployment failed: ${describeError(error)}`,
      };
    }
  }
}
