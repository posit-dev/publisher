// Copyright (C) 2026 by Posit Software, PBC.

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
import { InterpreterPaths, selectedInterpreterPaths } from "./interpreterPaths";
import { getInterpreterDefaults } from "src/interpreters";
import { loadAllConfigurations, loadAllDeployments } from "src/toml";
import { relativeProjectDir } from "src/toml/tomlHelpers";
import {
  ancestorDirs,
  configDeploysFile,
  toPosix,
} from "src/utils/entrypointPaths";
import { getMessageFromError } from "src/utils/errors";
import {
  ConfigurationInspectionResult,
  entrypointFile,
  isConfigurationError,
  isContentRecordError,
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
import { extensionSettings } from "src/extension";
import { redactCredential } from "./redactCredential";
import type { LLMToolingState } from "src/llm/types";

export interface PlanDeploymentInput {
  directory?: string;
}

/**
 * Read-only tool: inspect a project directory and report what can be deployed
 * (content type + entrypoint candidates), interpreter defaults, existing
 * configurations and deployment records, and the available server credentials
 * (names and URLs only — never secrets).
 */
export class PlanDeploymentTool implements LanguageModelTool<PlanDeploymentInput> {
  constructor(private readonly state: LLMToolingState) {}

  async invoke(
    options: LanguageModelToolInvocationOptions<PlanDeploymentInput>,
    _token: CancellationToken,
  ): Promise<LanguageModelToolResult> {
    const payload = await this.run(options.input ?? {});
    return this.result(payload);
  }

  /**
   * Core logic shared by the `vscode.lm` tool and the Positron agent command.
   * Returns the plain payload object (never wrapped) so both call paths reuse
   * the same implementation.
   */
  async run(input: PlanDeploymentInput): Promise<unknown> {
    const root = workspaces.path();
    if (!root) {
      return { error: "No workspace folder is open." };
    }

    const resolvedDir = workspaces.resolveWithinWorkspace(
      root,
      input?.directory ?? ".",
    );
    if (!resolvedDir.ok) {
      return { error: resolvedDir.error };
    }
    const absDir = resolvedDir.absPath;
    const relDir = relativeProjectDir(absDir, root);

    const interpreterPaths = await selectedInterpreterPaths();
    const [inspections, interpreters, credentials] = await Promise.all([
      inspectProject({
        projectDir: absDir,
        relativeDir: relDir,
        ...interpreterPaths,
      }),
      getInterpreterDefaults(
        absDir,
        interpreterPaths.pythonPath,
        interpreterPaths.rPath,
      ),
      this.state.credentialsService.list(),
    ]);

    // One at a time: each candidate can start a Python process to read the
    // entrypoint and re-run dependency detection for a moved project root.
    const candidates: Candidate[] = [];
    for (const inspection of inspections) {
      candidates.push(
        await describeCandidate(inspection, root, interpreterPaths),
      );
    }

    const existingConfigurations = [];
    const existingDeployments = [];
    // Configurations in `directory`, and those in a parent folder that deploy
    // one of the candidates (see resolveDeployTarget), with their deployments.
    for (const dir of ancestorDirs(relDir)) {
      const own = dir === toPosix(relDir);
      const projectDir = path.normalize(dir);
      const [allConfigs, allDeployments] = await Promise.all([
        loadAllConfigurations(projectDir, root),
        loadAllDeployments(projectDir, root),
      ]);
      const configs = allConfigs
        .filter((c: Configuration | ConfigurationError): c is Configuration => {
          return !isConfigurationError(c);
        })
        .filter(
          (c) =>
            own ||
            candidates.some(
              ({ entrypoint }) =>
                entrypoint !== undefined &&
                configDeploysFile(
                  c.configuration,
                  dir,
                  path.posix.join(toPosix(relDir), entrypoint),
                ),
            ),
        );
      const configNames = configs.map((c) => c.configurationName);
      existingConfigurations.push(
        ...configs.map((c) => ({
          name: c.configurationName,
          projectDir,
          entrypoint: c.configuration.entrypoint,
          type: c.configuration.type,
        })),
      );
      existingDeployments.push(
        ...allDeployments
          .filter(
            (
              d: AllContentRecordTypes,
            ): d is Exclude<AllContentRecordTypes, ContentRecordError> => {
              return !isContentRecordError(d);
            },
          )
          .filter((d) => own || configNames.includes(d.configurationName))
          .map((d) => ({
            name: d.deploymentName,
            projectDir,
            configurationName: d.configurationName,
          })),
      );
    }

    // Exclude Connect Cloud credentials while the setting is off so the
    // agent never plans a deployment against a disabled target.
    const availableCredentials = extensionSettings.enableConnectCloud()
      ? credentials
      : credentials.filter((c) => c.serverType !== ServerType.CONNECT_CLOUD);

    return {
      projectDir: relDir,
      interpreters: {
        python: interpreters.python,
        r: interpreters.r,
      },
      candidates,
      existingConfigurations,
      existingDeployments,
      credentials: availableCredentials.map(redactCredential),
    };
  }

  private result(payload: unknown): LanguageModelToolResult {
    return new LanguageModelToolResult([
      new LanguageModelTextPart(JSON.stringify(payload, null, 2)),
    ]);
  }
}

type Candidate = {
  entrypoint?: string;
  contentType: ContentType;
  title?: string;
  projectDir?: string;
  configuredEntrypoint?: string;
  projectDirOptions?: string[];
  entrypointObjectCandidates?: string[];
  note?: string;
};

/**
 * Describe a deployable candidate, including the project root and the
 * entrypoint Publisher would write for it (see resolveDeployTarget). For a
 * Python app in a subfolder, `projectDir` can be a parent folder, and
 * `projectDirOptions` lists the folders deployContent accepts as projectDir.
 * When the app object can't be determined, `entrypointObjectCandidates`
 * lists the names deployContent accepts as entrypointObject. `note` says what
 * is needed, or what is wrong, when deployContent would not deploy it as is.
 */
async function describeCandidate(
  inspection: ConfigurationInspectionResult,
  root: string,
  interpreterPaths: InterpreterPaths,
): Promise<Candidate> {
  const config = inspection.configuration;
  const candidate: Candidate = {
    entrypoint: entrypointFile(config) ?? config.entrypoint,
    contentType: config.type,
    title: config.title,
  };
  try {
    const target = await resolveDeployTarget(
      inspection,
      root,
      interpreterPaths,
    );
    if (target.status === "ok") {
      const resolved = target.result.configuration;
      candidate.projectDir = target.result.projectDir;
      candidate.configuredEntrypoint =
        resolved.entrypointObjectRef ?? resolved.entrypoint;
      if (target.projectDirCandidates) {
        candidate.projectDirOptions = target.projectDirCandidates;
      }
    } else if (target.status === "needs-entrypoint-object") {
      candidate.entrypointObjectCandidates = target.candidates;
      candidate.note = target.message;
    } else if (target.status === "needs-project-dir") {
      candidate.projectDirOptions = target.candidates;
      candidate.note = target.message;
    } else {
      candidate.note = target.error;
    }
  } catch (error) {
    // Report the candidate as detected.
    candidate.note = `Could not work out how to deploy this entrypoint: ${getMessageFromError(error)}`;
  }
  return candidate;
}
