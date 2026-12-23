// Copyright (C) 2025 by Posit Software, PBC.

import * as fs from "fs/promises";
import path from "path";
import {
  InputStep,
  isQuickPickItem,
  isQuickPickItemWithInspectionResult,
  MultiStepInput,
  MultiStepState,
  QuickPickItemWithInspectionResult,
} from "src/multiStepInputs/multiStepHelper";
import {
  commands,
  InputBoxValidationSeverity,
  QuickPickItem,
  QuickPickItemKind,
  ThemeIcon,
  Uri,
  window,
  workspace,
} from "vscode";

import {
  areInspectionResultsSimilarEnough,
  Configuration,
  ConfigurationDetails,
  ConfigurationInspectionResult,
  ContentType,
  contentTypePickerDescriptions,
  contentTypeStrings,
  getContentTypeLabel,
  Credential,
  entrypointFile,
  FileAction,
  PreContentRecord,
  ProductName,
  ProductType,
} from "src/api";
import {
  getPythonInterpreterPath,
  getRInterpreterPath,
} from "src/utils/vscode";
import { getSummaryStringFromError } from "src/utils/errors";
import { getExtensionVersion } from "src/utils/userAgent";
import { newConfigFileNameFromTitle, newDeploymentName } from "src/utils/names";
import { updateFileList } from "src/configFiles";
import {
  createDeploymentRecord,
  loadAllConfigurations,
  loadAllDeployments,
  loadAllDeploymentsRecursive,
  writeConfigToFile,
} from "src/toml";
import * as workspaces from "src/workspaces";
import { DeploymentObjects } from "src/types/shared";
import { showProgress } from "src/utils/progress";
import {
  getRelPathForConfig,
  getRelPathForContentRecord,
  relativeDir,
  relativePath,
  vscodeOpenFiles,
} from "src/utils/files";
import { ENTRYPOINT_FILE_EXTENSIONS } from "src/constants";
import { newCredential } from "./newCredential";
import {
  createNewCredentialLabel,
  isConnectCloud,
  getProductType,
} from "src/utils/multiStepHelpers";
import { CredentialsService } from "src/credentials/service";
import { extensionSettings } from "src/extension";
import {
  inspectManualContentType,
  inspectManualScript,
  inspectProject,
  rebaseInspectionResult,
  ScriptLanguage,
} from "src/inspect";
import {
  canMoveProjectRoot,
  listProjectRootCandidates,
  ProjectRootChoice,
} from "src/inspect/projectRoot";
import {
  AppObjectChoice,
  appObjectChoiceFor,
  ChosenAppObject,
  cloudAppObjectWarning,
  isValidAppObject,
  moduleRefProblem,
  withAppObject,
} from "src/inspect/pythonAppObject";
import { toPosix } from "src/utils/entrypointPaths";
import { planManualContentTypeItems } from "src/inspect/manualContentTypeRanking";
import {
  hasQuartoScriptFrontmatter,
  insertQuartoScriptFrontmatter,
} from "src/inspect/helpers/quartoScriptFrontmatter";

const viewTitle = "Create a New Deployment";

const enterObjectManuallyLabel = "Enter manually…";

type QuickPickItemWithRelDir = QuickPickItem & { relDir: string };
type QuickPickItemWithAppObject = QuickPickItem & { object: string };

function isQuickPickItemWithRelDir(
  item: QuickPickItem | string,
): item is QuickPickItemWithRelDir {
  return isQuickPickItem(item) && "relDir" in item;
}

function isQuickPickItemWithAppObject(
  item: QuickPickItem | string,
): item is QuickPickItemWithAppObject {
  return isQuickPickItem(item) && "object" in item;
}

export async function newDeployment(
  viewId: string,
  credentialsService: CredentialsService,
  projectDir = ".",
  entryPointFile?: string,
  // When provided, the deployment is created for this existing configuration:
  // the entrypoint, content type and title steps are skipped and no new
  // configuration file is written.
  existingConfig?: Configuration,
): Promise<DeploymentObjects> {
  // ***************************************************************
  // API Calls and results
  // ***************************************************************

  // local step history that gets passed down to any sub-flows
  const stepHistory: InputStep[] = [];

  enum step {
    ENTRY_FILE_SELECTION = "inputEntryPointFileSelection",
    RETRIEVE_CONTENT_TYPES = "retrieveContentTypes",
    INPUT_CONFIG_ALTERNATIVES = "inputConfigAlternatives",
    INPUT_CONTENT_TYPE = "inputContentType",
    INPUT_PROJECT_ROOT = "inputProjectRoot",
    INPUT_APP_OBJECT = "inputAppObject",
    INPUT_TITLE = "inputTitle",
    PICK_CREDENTIALS = "pickCredentials",
  }

  const steps: Record<
    step,
    (input: MultiStepInput, state: MultiStepState) => Promise<void | InputStep>
  > = {
    [step.ENTRY_FILE_SELECTION]: inputEntryPointFileSelection,
    [step.RETRIEVE_CONTENT_TYPES]: retrieveContentTypes,
    [step.INPUT_CONFIG_ALTERNATIVES]: inputConfigAlternatives,
    [step.INPUT_CONTENT_TYPE]: inputContentType,
    [step.INPUT_PROJECT_ROOT]: inputProjectRoot,
    [step.INPUT_APP_OBJECT]: inputAppObject,
    [step.INPUT_TITLE]: inputTitle,
    [step.PICK_CREDENTIALS]: pickCredentials,
  };

  let credentials: Credential[] = [];
  let credentialListItems: QuickPickItem[] = [];

  const entryPointListItems: QuickPickItem[] = [];
  let inspectionQuickPicks: QuickPickItemWithInspectionResult[] = [];
  const contentRecordNames = new Map<string, string[]>();

  let newConfig: Configuration | undefined;
  let newOrSelectedCredential: Credential | undefined;
  let newContentRecord: PreContentRecord | undefined;

  const browseForEntrypointLabel = "Open...";

  // Collected Data
  type SelectedEntrypoint = {
    filePath?: string;
    inspectionResult?: ConfigurationInspectionResult;
    contentType?: ContentType;
    // Set only when the user picked the "Script" entry in the manual
    // content-type picker; drives the deferred Quarto frontmatter insertion
    // once the final title is known (see inputTitle and the Quarto
    // frontmatter insertion below).
    scriptLanguage?: ScriptLanguage;
    // The workspace-relative project root last picked, with forward slashes.
    projectRoot?: string;
    // The project roots considered for this entrypoint (see listRootChoice).
    rootChoice?: ProjectRootChoice;
    // The app object decision for import-based Python content (see
    // prepareAppObject).
    appObjectChoice?: AppObjectChoice;
    // The app object written in the entrypoint because Connect wouldn't find
    // it unaided.
    namedAppObject?: string;
    // The result to write: inspectionResult, rebuilt against the project
    // root the user picked (see inputProjectRoot), with the app object
    // applied.
    finalResult?: ConfigurationInspectionResult;
  };
  type NewDeploymentData = {
    entrypoint: SelectedEntrypoint;
    title?: string;
    existingCredentialName?: string;
  };

  const newDeploymentData: NewDeploymentData = {
    entrypoint: {},
  };

  const getDeploymentObjects = (): DeploymentObjects => ({
    contentRecord: newContentRecord,
    configuration: newConfig,
    credential: newOrSelectedCredential,
  });

  const newCredentialForced = (): boolean => {
    return credentials.length === 0;
  };

  const newCredentialSelected = (): boolean => {
    return Boolean(
      newDeploymentData?.existingCredentialName === createNewCredentialLabel,
    );
  };

  const hasConfigAlternatives = (): boolean => {
    const alternatives =
      newDeploymentData.entrypoint.inspectionResult?.configuration
        ?.alternatives;
    return Boolean(alternatives && alternatives.length);
  };

  const inspectionResultAlternative = (
    insRes: ConfigurationInspectionResult,
  ): ConfigurationInspectionResult => {
    // At the moment the only alternative we handle is the rendered version alternative
    const alternative = insRes.configuration!
      .alternatives![0] as ConfigurationDetails;
    return {
      projectDir: insRes.projectDir,
      configuration: alternative,
    };
  };

  const useAlternativeConfig = () => {
    const insRes = newDeploymentData.entrypoint.inspectionResult;
    if (
      insRes?.configuration?.alternatives &&
      insRes?.configuration?.alternatives.length
    ) {
      const alternative = insRes.configuration.alternatives[0];
      if (alternative) {
        insRes.configuration = alternative;
      }
    }
  };

  // Remembers the resolved inspection context (project dir, entrypoint,
  // interpreter paths) from the last call to getConfigurationInspectionQuickPicks
  // so getManualContentTypeQuickPicks can reuse it without re-resolving.
  let lastInspectionContext:
    | {
        absoluteDir: string;
        relEntryPointDir: string;
        relEntryPointFile: string;
        pythonPath?: string;
        rPath?: string;
      }
    | undefined;

  const getConfigurationInspectionQuickPicks = async (
    relEntryPoint: string,
  ): Promise<QuickPickItemWithInspectionResult[]> => {
    const inspectionListItems: QuickPickItemWithInspectionResult[] = [];

    try {
      const python = await getPythonInterpreterPath();
      const r = await getRInterpreterPath();
      const relEntryPointDir = path.dirname(relEntryPoint);
      const relEntryPointFile = path.basename(relEntryPoint);

      const root = workspaces.path();
      const absoluteDir = root
        ? path.resolve(root, relEntryPointDir)
        : relEntryPointDir;

      lastInspectionContext = {
        absoluteDir,
        relEntryPointDir,
        relEntryPointFile,
        pythonPath: python?.pythonPath,
        rPath: r?.rPath,
      };

      const inspectionResults = await inspectProject({
        projectDir: absoluteDir,
        pythonPath: python?.pythonPath,
        rPath: r?.rPath,
        entrypoint: relEntryPointFile,
        relativeDir: relEntryPointDir,
      });

      inspectionResults.forEach((result) => {
        const config = result.configuration;
        if (config.entrypoint) {
          inspectionListItems.push({
            iconPath: new ThemeIcon("gear"),
            label: getContentTypeLabel(config.type),
            description: `(${contentTypeStrings[config.type]})`,
            inspectionResult: result,
          });
        }
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "newDeployment, inspectProject",
        error,
      );
      window.showErrorMessage(
        `Unable to continue with project inspection failure for ${entryPointFile}. ${summary}`,
      );
      throw error;
    }
    if (!inspectionListItems.length) {
      const msg = `Unable to continue with no project entrypoints found during inspection for ${entryPointFile}.`;
      window.showErrorMessage(msg);
      throw new Error(msg);
    }
    return inspectionListItems;
  };

  // Builds a quick pick for every valid content type, used when detection
  // could not determine one (ContentType.UNKNOWN) and the user must choose
  // manually. Each item's inspection result is built as if that type had
  // been detected automatically (see inspectManualContentType). Items are
  // ranked by entrypoint extension into "Suggested" and "All content types"
  // groups (see planManualContentTypeItems); no icon is shown, since a single
  // gear icon on every row conveyed nothing.
  const getManualContentTypeQuickPicks = (): Promise<
    QuickPickItemWithInspectionResult[]
  > => {
    if (!lastInspectionContext) {
      return Promise.resolve([]);
    }
    const {
      absoluteDir,
      relEntryPointDir,
      relEntryPointFile,
      pythonPath,
      rPath,
    } = lastInspectionContext;

    const inspectOptions = {
      projectDir: absoluteDir,
      pythonPath,
      rPath,
      entrypoint: relEntryPointFile,
      relativeDir: relEntryPointDir,
    };

    const entries = planManualContentTypeItems(relEntryPointFile);

    return Promise.all(
      entries.map(async (entry): Promise<QuickPickItemWithInspectionResult> => {
        switch (entry.kind) {
          case "separator":
            return { label: entry.label, kind: QuickPickItemKind.Separator };
          case "script":
            return {
              label: "Script",
              description: `Render ${relEntryPointFile} as ${
                entry.language === "r" ? "an R" : "a Python"
              } script using Quarto`,
              inspectionResult: await inspectManualScript(
                inspectOptions,
                entry.language,
              ),
              scriptLanguage: entry.language,
            };
          case "type":
            return {
              label: getContentTypeLabel(entry.contentType),
              description: contentTypePickerDescriptions[entry.contentType],
              inspectionResult: await inspectManualContentType(
                inspectOptions,
                entry.contentType,
              ),
            };
        }
      }),
    );
  };

  const getCredentials = async (): Promise<void> => {
    try {
      let credentialsList = await credentialsService.list();

      // Filter out Connect Cloud credentials if disabled
      if (!extensionSettings.enableConnectCloud()) {
        credentialsList = credentialsList.filter(
          (credential) => !isConnectCloud(credential.serverType),
        );
      }

      credentials = credentialsList;
      credentialListItems = credentials.map((credential) => ({
        iconPath: new ThemeIcon("posit-publisher-posit-logo"),
        label: credential.name,
        description: isConnectCloud(credential.serverType)
          ? ProductName.CONNECT_CLOUD
          : credential.url,
      }));
      credentialListItems.push({
        iconPath: new ThemeIcon("plus"),
        label: createNewCredentialLabel,
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "newDeployment, credentials.getAll",
        error,
      );
      window.showErrorMessage(
        `Unable to continue with a failed API response. ${summary}`,
      );
      throw error;
    }
  };

  const getEntrypoints = () => {
    if (entryPointFile) {
      // we were passed in a specific entrypoint file.
      // while we don't need it, we'll still provide the results
      // in the same way.
      const entryPointPath = path.join(projectDir, entryPointFile);
      entryPointListItems.push({
        iconPath: new ThemeIcon("file"),
        label: entryPointPath,
      });
      return;
    }

    // build up a list of open files, relative to the opened workspace folder
    const filteredOpenFileList = vscodeOpenFiles().filter((openFilePath) => {
      const parsedPath = path.parse(openFilePath);
      return ENTRYPOINT_FILE_EXTENSIONS.includes(parsedPath.ext.toLowerCase());
    });
    filteredOpenFileList.sort();

    // build the entrypointList
    if (filteredOpenFileList.length) {
      entryPointListItems.push({
        label: "Open Files",
        kind: QuickPickItemKind.Separator,
      });
      filteredOpenFileList.forEach((openFile) => {
        entryPointListItems.push({
          iconPath: new ThemeIcon("file"),
          label: openFile,
        });
      });
    }
    entryPointListItems.push({
      label: "Other",
      kind: QuickPickItemKind.Separator,
    });
    entryPointListItems.push({
      iconPath: new ThemeIcon("files"),
      label: browseForEntrypointLabel,
      detail: "Select a file as your entrypoint.",
    });
    return;
  };

  const getContentRecords = async () => {
    try {
      const root = workspaces.path();
      if (!root) {
        return;
      }
      const startDir = path.resolve(root, projectDir || ".");
      const allRecords = await loadAllDeploymentsRecursive(startDir, root);
      // Note.. we want all of the contentRecord filenames regardless if they are valid or not.
      allRecords.forEach((contentRecord) => {
        let existingList = contentRecordNames.get(contentRecord.projectDir);
        if (existingList === undefined) {
          existingList = [];
        }
        existingList.push(contentRecord.deploymentName);
        contentRecordNames.set(contentRecord.projectDir, existingList);
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "newContentRecord, loadAllDeploymentsRecursive",
        error,
      );
      window.showInformationMessage(
        `Unable to continue due to deployment error. ${summary}`,
      );
      throw error;
    }
  };

  const getInspectionQuickPicks = async () => {
    if (!newDeploymentData.entrypoint.filePath) {
      return;
    }
    // Have to create a copy of the guarded value, to keep language service happy
    // within anonymous function below
    const entryPointFilePath = path.join(
      projectDir,
      newDeploymentData.entrypoint.filePath,
    );

    inspectionQuickPicks = await showProgress(
      "Scanning::newDeployment",
      viewId,
      async () =>
        await getConfigurationInspectionQuickPicks(entryPointFilePath),
    );
  };

  const stepHistoryFlush = (name: string) => {
    if (!stepHistory.length) {
      // nothing to flush, bail!
      return;
    }
    // flush the step history after the step passed in if this is not the last step
    // added to the history so we don't double count the upcoming steps
    // this would mean the user landed back at this step from the backward flow
    if (stepHistory.at(-1)?.name !== name) {
      const index = stepHistory.findIndex((s) => s.name === name);
      if (index > -1) {
        stepHistory.splice(index + 1);
      }
    }
  };

  // ***************************************************************
  // Order of all steps for creating a new deployment
  // NOTE: This multi-stepper is used for multiple commands
  // ***************************************************************

  // Select the entrypoint, if there is more than one
  // Retrieve content types
  // Select the content type, if there is more than one
  // Prompt for Title
  // If no credentials, then create new credential
  // If some credentials, select either use of existing or creation of a new one
  // If creating credential:
  // - Select the platform
  // - Create a new Connect or Connect Cloud credential
  // Auto-name the config file to use
  // Auto-name the contentRecord
  // Call APIs and hopefully succeed at everything
  // Return the names of the contentRecord, config and credentials

  // ***************************************************************
  // Method which kicks off the multi-step.
  // Initialize the state data
  // Display the first input panel
  // ***************************************************************
  async function collectInputs() {
    const state: MultiStepState = {
      title: viewTitle,
      // We're going to temporarily disable display of steps due to the complex
      // nature of calculation with multiple paths through this flow.
      step: 0,
      lastStep: 0,
      totalSteps: 0,
      data: {},
      promptStepNumbers: {},
      isValid: () => {},
    };

    let currentStep: InputStep;
    if (existingConfig) {
      // the configuration already exists, so only a credential is needed
      if (newCredentialForced()) {
        currentStep = {
          step: () => inputNewCredential(),
          skipStepHistory: true,
        };
      } else {
        currentStep = {
          name: step.PICK_CREDENTIALS,
          step: (input: MultiStepInput) =>
            steps[step.PICK_CREDENTIALS](input, state),
        };
        stepHistory.push(currentStep);
      }
    } else if (entryPointFile) {
      // we were passed in a specific file so retrieve the inspections
      currentStep = {
        name: step.RETRIEVE_CONTENT_TYPES,
        step: (input: MultiStepInput) =>
          steps[step.RETRIEVE_CONTENT_TYPES](input, state),
        skipStepHistory: true,
      };
      // we don't want to land on the retrieveContentTypes step in the backward flow
      // from sub-flows, so we don't register this step in the step history array
    } else {
      currentStep = {
        name: step.ENTRY_FILE_SELECTION,
        step: (input: MultiStepInput) =>
          steps[step.ENTRY_FILE_SELECTION](input, state),
      };
      stepHistory.push(currentStep);
    }

    // start the progression through the steps
    await MultiStepInput.run(currentStep);
    return state as MultiStepState;
  }

  // ***************************************************************
  // Step: Select the entrypoint to be used w/ the contentRecord
  // ***************************************************************
  async function inputEntryPointFileSelection(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    stepHistoryFlush(step.ENTRY_FILE_SELECTION);

    if (newDeploymentData.entrypoint.filePath) {
      entryPointListItems.forEach((item) => {
        item.picked = item.label === newDeploymentData.entrypoint.filePath;
      });
    }

    let selectedEntrypointFile: string | undefined;
    do {
      const pick = await input.showQuickPick({
        title: state.title,
        step: 0,
        totalSteps: 0,
        placeholder:
          "Select entrypoint file. This is your main file for your project. (Use this field to filter selections.)",
        items: entryPointListItems,
        buttons: [],
        shouldResume: () => Promise.resolve(false),
        ignoreFocusOut: true,
      });

      if (pick.label === browseForEntrypointLabel) {
        let baseUri = Uri.parse(".");
        const workspaceFolders = workspace.workspaceFolders;
        if (workspaceFolders !== undefined && workspaceFolders[0]) {
          baseUri = workspaceFolders[0].uri;
        }
        selectedEntrypointFile = undefined;
        const fileUris = await window.showOpenDialog({
          defaultUri: baseUri,
          openLabel: "Select",
          canSelectFolders: false,
          canSelectMany: false,
          title: "Select Entrypoint File (main file for your project)",
        });
        if (!fileUris || !fileUris[0]) {
          // canceled.
          continue;
        }
        const fileUri = fileUris[0];

        if (relativeDir(fileUri)) {
          selectedEntrypointFile = relativePath(fileUri);
        } else {
          window.showErrorMessage(
            `Entrypoint files must be located within the open workspace.`,
            {
              modal: true,
            },
          );
          selectedEntrypointFile = undefined;
        }
      } else {
        if (isQuickPickItem(pick)) {
          selectedEntrypointFile = pick.label;
        } else {
          return;
        }
      }
    } while (!selectedEntrypointFile);

    // use the selected entry point file and continue to inspection
    newDeploymentData.entrypoint.filePath = selectedEntrypointFile;

    // we don't want to land on the retrieveContentTypes step in the backward flow
    // from sub-flows, so we don't register this step in the step history array
    return {
      name: step.RETRIEVE_CONTENT_TYPES,
      step: (input: MultiStepInput) =>
        steps[step.RETRIEVE_CONTENT_TYPES](input, state),
      skipStepHistory: true,
    };
  }

  // ***************************************************************
  // Step: Retrieve the content types
  // ***************************************************************
  async function retrieveContentTypes(
    _: MultiStepInput,
    state: MultiStepState,
  ) {
    // use the passed in a specific file and continue to inspection
    newDeploymentData.entrypoint.filePath ||= entryPointFile;

    // Reset from any previous run of this step (e.g. the user went back and
    // picked a different entrypoint). Otherwise a stale scriptLanguage from
    // an earlier manual "Script" pick could survive into a run that never
    // reaches inputContentType (the singlePick fast path below), and trigger
    // frontmatter insertion into the wrong file at the end of the wizard.
    newDeploymentData.entrypoint.scriptLanguage = undefined;

    // get the inspections only after the `filePath` has been initialized
    await getInspectionQuickPicks();

    // default next step, select the content inspection result
    let nextStepId = step.INPUT_CONTENT_TYPE;

    const singlePick =
      inspectionQuickPicks.length === 1 ? inspectionQuickPicks[0] : undefined;
    const isUndetected =
      singlePick?.inspectionResult?.configuration.type === ContentType.UNKNOWN;

    // if there is only one choice, and detection actually determined a content
    // type for it, set it as the inspection result. Account for the existence
    // of config alternatives too. If detection couldn't determine a content
    // type, fall through to INPUT_CONTENT_TYPE so the user can pick one from
    // the full list of valid content types.
    if (singlePick && !isUndetected) {
      newDeploymentData.entrypoint.inspectionResult =
        singlePick.inspectionResult;
      // If applicable, the user has to pick a config alternative
      if (!hasConfigAlternatives()) {
        return await nextStepAfterContentType(state);
      }
      nextStepId = step.INPUT_CONFIG_ALTERNATIVES;
    }

    const nextStep: InputStep = {
      name: nextStepId,
      step: (input: MultiStepInput) => steps[nextStepId](input, state),
    };

    stepHistory.push(nextStep);
    return nextStep;
  }

  // ***************************************************************
  // Step: Select the content inspection result should use
  // ***************************************************************
  async function inputContentType(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    stepHistoryFlush(step.INPUT_CONTENT_TYPE);

    // If detection could not determine a content type at all (a single
    // "unknown" result), swap in the full list of valid content types so
    // the user can pick the one that matches their project.
    const isUndetected =
      inspectionQuickPicks.length === 1 &&
      inspectionQuickPicks[0]?.inspectionResult?.configuration.type ===
        ContentType.UNKNOWN;

    let placeholder = `Select the content type for your entrypoint file (${newDeploymentData.entrypoint.filePath}).`;

    if (isUndetected) {
      inspectionQuickPicks = await showProgress(
        "Scanning::newDeployment",
        viewId,
        async () => await getManualContentTypeQuickPicks(),
      );
      placeholder = `Publisher could not automatically determine the content type for your entrypoint file (${newDeploymentData.entrypoint.filePath}). Select the framework or content type you're using.`;
    }

    if (newDeploymentData.entrypoint.inspectionResult) {
      inspectionQuickPicks.forEach((pick) => {
        if (
          pick.inspectionResult &&
          newDeploymentData.entrypoint.inspectionResult
        ) {
          pick.picked = areInspectionResultsSimilarEnough(
            pick.inspectionResult,
            newDeploymentData.entrypoint.inspectionResult,
          );
        }
      });
    }

    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder,
      items: inspectionQuickPicks,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });

    if (!pick || !isQuickPickItemWithInspectionResult(pick)) {
      return;
    }

    // The "Script" entry requires Quarto frontmatter that Connect can't
    // render without. Picking it is itself the user's affirmative choice to
    // treat this file as a Quarto script. The actual insertion is deferred
    // until the final title is known (see the Quarto frontmatter insertion
    // near the end of newDeployment), so the frontmatter reflects whatever
    // title the user ultimately enters rather than a placeholder.
    newDeploymentData.entrypoint.scriptLanguage = pick.scriptLanguage;

    newDeploymentData.entrypoint.inspectionResult = pick.inspectionResult;

    if (!hasConfigAlternatives()) {
      return await nextStepAfterContentType(state);
    }

    // The user has to pick a config alternative
    const nextStep = {
      name: step.INPUT_CONFIG_ALTERNATIVES,
      step: (input: MultiStepInput) =>
        steps[step.INPUT_CONFIG_ALTERNATIVES](input, state),
    };
    stepHistory.push(nextStep);
    return nextStep;
  }

  // ***************************************************************
  // Step: Present content type deployment alternatives if available
  // ***************************************************************
  async function inputConfigAlternatives(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    stepHistoryFlush(step.INPUT_CONFIG_ALTERNATIVES);

    if (!newDeploymentData.entrypoint.inspectionResult) {
      return;
    }

    // At the moment the only configuration alternatives we handle
    // are related to publishing the source code or the rendered version alternative
    const inspectionResult = newDeploymentData.entrypoint.inspectionResult;
    const inspectionOptions: QuickPickItemWithInspectionResult[] = [
      {
        iconPath: new ThemeIcon("file-code"),
        label: "Publish document with source code",
        description: "The server will render it for you",
        inspectionResult: inspectionResult,
      },
      {
        iconPath: new ThemeIcon("preview"),
        label: "Publish rendered document only",
        inspectionResult: inspectionResultAlternative(inspectionResult),
      },
    ];

    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder: "Publish the source code or the rendered document?",
      items: inspectionOptions,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });

    if (!pick || !isQuickPickItemWithInspectionResult(pick)) {
      return;
    }

    // If wants to push rendered code, update the inspectionResult to use that config
    if (pick.inspectionResult?.configuration.type === ContentType.HTML) {
      useAlternativeConfig();
    }

    return await nextStepAfterContentType(state);
  }

  // ***************************************************************
  // After the content type is settled: go to the project root picker,
  // the app object picker, or the title, whichever comes first.
  // ***************************************************************
  function pushStep(id: step, state: MultiStepState): InputStep {
    const nextStep = {
      name: id,
      step: (input: MultiStepInput) => steps[id](input, state),
    };
    stepHistory.push(nextStep);
    return nextStep;
  }

  // The entrypoint's path relative to the workspace root, with forward
  // slashes.
  const relEntrypointPath = (): string | undefined => {
    if (!lastInspectionContext) {
      return undefined;
    }
    const { relEntryPointDir, relEntryPointFile } = lastInspectionContext;
    return path
      .join(relEntryPointDir, relEntryPointFile)
      .split(path.sep)
      .join("/");
  };

  // The project root can move for Python apps whose entrypoint is not at the
  // top level of the workspace. List the roots worth considering.
  const listRootChoice = async (): Promise<ProjectRootChoice | undefined> => {
    const insRes = newDeploymentData.entrypoint.inspectionResult;
    const root = workspaces.path();
    const relPath = relEntrypointPath();
    if (
      !insRes ||
      !root ||
      !relPath ||
      !relPath.includes("/") ||
      !canMoveProjectRoot(insRes.configuration.type)
    ) {
      return undefined;
    }
    const type = insRes.configuration.type;
    return await showProgress(
      "Scanning::newDeployment",
      viewId,
      async () =>
        await listProjectRootCandidates(
          root,
          relPath,
          type,
          lastInspectionContext?.pythonPath,
        ),
    );
  };

  async function nextStepAfterContentType(
    state: MultiStepState,
  ): Promise<InputStep | undefined> {
    const data = newDeploymentData.entrypoint;
    data.finalResult = data.inspectionResult;
    data.appObjectChoice = undefined;
    data.namedAppObject = undefined;
    data.rootChoice = await listRootChoice();
    if (!data.rootChoice) {
      data.projectRoot = undefined;
      return await nextStepAfterProjectRoot(state);
    }
    // Ask only when more than one folder would work and they differ in the
    // dependency files they bring, or before leaving a folder that has its
    // own dependency file (see confirmMove).
    if (data.rootChoice.options.length > 1) {
      return pushStep(step.INPUT_PROJECT_ROOT, state);
    }
    if (!(await useProjectRoot(data.rootChoice.preselected))) {
      return undefined;
    }
    return await nextStepAfterProjectRoot(state);
  }

  // Rebuild the inspection result against the project root `relDir`.
  // Returns false when that fails.
  async function useProjectRoot(relDir: string): Promise<boolean> {
    const data = newDeploymentData.entrypoint;
    const insRes = data.inspectionResult;
    const root = workspaces.path();
    const relPath = relEntrypointPath();
    if (!insRes || !root || !relPath) {
      return false;
    }
    data.projectRoot = relDir;
    if (relDir === path.posix.dirname(relPath)) {
      data.finalResult = insRes;
      return true;
    }
    try {
      data.finalResult = await showProgress(
        "Scanning::newDeployment",
        viewId,
        async () =>
          await rebaseInspectionResult(insRes, root, relDir, {
            pythonPath: lastInspectionContext?.pythonPath,
            rPath: lastInspectionContext?.rPath,
          }),
      );
      return true;
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "newDeployment, rebaseInspectionResult",
        error,
      );
      window.showErrorMessage(`Unable to deploy from ${relDir}. ${summary}`);
      return false;
    }
  }

  async function nextStepAfterProjectRoot(
    state: MultiStepState,
  ): Promise<InputStep | undefined> {
    const outcome = await prepareAppObject();
    if (outcome === "failed") {
      return undefined;
    }
    return pushStep(
      outcome === "pick" ? step.INPUT_APP_OBJECT : step.INPUT_TITLE,
      state,
    );
  }

  // Whether the user picked a project root above the entrypoint's folder.
  const rootMoved = (): boolean => {
    const { inspectionResult, finalResult } = newDeploymentData.entrypoint;
    return Boolean(
      inspectionResult &&
      finalResult &&
      toPosix(finalResult.projectDir) !== toPosix(inspectionResult.projectDir),
    );
  };

  // Apply the chosen app object to finalResult. Shows an error and returns
  // false when the entrypoint can't name that object.
  const applyAppObject = (chosen: ChosenAppObject): boolean => {
    const data = newDeploymentData.entrypoint;
    if (!data.finalResult) {
      return true;
    }
    const applied = withAppObject(data.finalResult, rootMoved(), chosen);
    if (!applied.ok) {
      window.showErrorMessage(applied.error);
      return false;
    }
    data.finalResult = applied.result;
    data.namedAppObject = chosen.isDefault ? undefined : chosen.object;
    return true;
  };

  // Decide the app object for import-based Python content (not Shiny
  // Express), following Connect's find_best_app() rules. Applies the object
  // and returns "ready" when no prompt is needed, "pick" when the user has to
  // pick (see inputAppObject), and "failed" when the object can't be written
  // in the entrypoint (see applyAppObject).
  async function prepareAppObject(): Promise<"ready" | "pick" | "failed"> {
    const data = newDeploymentData.entrypoint;
    const result = data.finalResult;
    const root = workspaces.path();
    if (!result || !root) {
      return "ready";
    }
    const choice = await showProgress(
      "Scanning::newDeployment",
      viewId,
      async () =>
        await appObjectChoiceFor(
          result,
          root,
          lastInspectionContext?.pythonPath,
        ),
    );
    data.appObjectChoice = choice;
    if (!choice) {
      return "ready";
    }
    if (choice.kind === "chosen") {
      return applyAppObject(choice.chosen) ? "ready" : "failed";
    }
    // Whatever the user picks is written as `module:object`, so don't offer
    // a choice that can't be written.
    const problem = moduleRefProblem(
      entrypointFile(result.configuration) ?? "",
    );
    if (problem) {
      window.showErrorMessage(problem);
      return "failed";
    }
    return "pick";
  }

  // ***************************************************************
  // Step: Pick the project root (Python apps in a subfolder)
  // ***************************************************************
  async function inputProjectRoot(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    stepHistoryFlush(step.INPUT_PROJECT_ROOT);

    const data = newDeploymentData.entrypoint;
    const root = workspaces.path();
    const relPath = relEntrypointPath();
    const choice = data.rootChoice;
    if (!root || !relPath || !choice) {
      return;
    }
    const entryDir = path.posix.dirname(relPath);

    const items: QuickPickItemWithRelDir[] = choice.options.map((option) => {
      const deps = option.dependencyFiles.length
        ? `uses ${option.dependencyFiles.join(", ")}`
        : "no dependency file";
      const broken = option.brokenImports.length
        ? ` · can't import ${option.brokenImports.join(", ")}`
        : "";
      const isWorkspaceRoot = option.relDir === ".";
      return {
        iconPath: new ThemeIcon(isWorkspaceRoot ? "root-folder" : "folder"),
        label: isWorkspaceRoot ? path.basename(root) : option.relDir,
        description:
          option.relDir === entryDir
            ? `just this folder · ${deps}${broken}`
            : `everything in this folder · ${deps}${broken}`,
        relDir: option.relDir,
      };
    });
    // Without a dependency file the deploy fails, so suggest the nearest
    // folder that has one, preferring those that don't break an import.
    const withDeps = choice.options.filter((o) => o.dependencyFiles.length);
    const suggested =
      withDeps.find((o) => !o.brokenImports.length) ??
      withDeps[0] ??
      choice.options[0];
    const wanted =
      data.projectRoot &&
      choice.options.some((o) => o.relDir === data.projectRoot)
        ? data.projectRoot
        : suggested?.relDir;
    const activeItem = items.find((item) => item.relDir === wanted);

    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder: `Deploy ${path.posix.basename(relPath)} from which folder?`,
      items,
      activeItem,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });
    if (!pick || !isQuickPickItemWithRelDir(pick)) {
      return;
    }
    if (!(await useProjectRoot(pick.relDir))) {
      return;
    }
    return await nextStepAfterProjectRoot(state);
  }

  // ***************************************************************
  // Step: Pick the app object (import-based Python content)
  // ***************************************************************
  async function inputAppObject(input: MultiStepInput, state: MultiStepState) {
    stepHistoryFlush(step.INPUT_APP_OBJECT);

    const choice = newDeploymentData.entrypoint.appObjectChoice;
    const relPath = relEntrypointPath();
    if (choice?.kind !== "pick" || !relPath) {
      return;
    }

    const items: QuickPickItemWithAppObject[] = choice.candidates.map(
      (candidate) => ({
        iconPath: new ThemeIcon(
          candidate.strong ? "symbol-class" : "symbol-variable",
        ),
        label: candidate.name,
        description: `= ${candidate.call}(…)`,
        object: candidate.name,
      }),
    );
    if (items.length) {
      items.push({ label: "", kind: QuickPickItemKind.Separator, object: "" });
    }
    items.push({
      iconPath: new ThemeIcon("edit"),
      label: enterObjectManuallyLabel,
      detail:
        "Type the name of the object, or a dotted path such as `server.app`.",
      object: "",
    });

    let placeholder = `Select the app object in ${relPath} for Connect to serve.`;
    if (choice.factoryProblem) {
      placeholder += ` ${choice.factoryProblem}`;
    }

    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder,
      items,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });
    if (!pick || !isQuickPickItemWithAppObject(pick)) {
      return;
    }

    let object = pick.object;
    if (!object) {
      object = await input.showInputBox({
        title: state.title,
        step: 0,
        totalSteps: 0,
        value: "",
        prompt: `Enter the name of the app object in ${relPath}, e.g. \`app\` or \`server.app\`.`,
        validate: (value) =>
          Promise.resolve(
            isValidAppObject(value.trim())
              ? undefined
              : {
                  message:
                    "Enter a Python name, or names joined by dots, such as `server.app`.",
                  severity: InputBoxValidationSeverity.Error,
                },
          ),
        shouldResume: () => Promise.resolve(false),
        ignoreFocusOut: true,
      });
      object = object.trim();
    }

    if (!applyAppObject({ object, isDefault: false, moduleOnly: false })) {
      return;
    }
    return pushStep(step.INPUT_TITLE, state);
  }

  // ***************************************************************
  // Step: Input the Title
  // ***************************************************************
  async function inputTitle(input: MultiStepInput, state: MultiStepState) {
    stepHistoryFlush(step.INPUT_TITLE);

    // in case we have backed up from the subsequent check, we need to reset
    // the selection that it will update. This will allow steps to be the minimum number
    // as long as we don't know for certain it will take more steps.
    const initialValue =
      newDeploymentData.entrypoint.inspectionResult?.configuration.title || "";

    const title = await input.showInputBox({
      title: state.title,
      step: 0,
      totalSteps: 0,
      value: newDeploymentData.title || initialValue,
      prompt: "Enter a title for your content or application.",
      validate: (value) => {
        if (value.length < 3) {
          return Promise.resolve({
            message: `Error: Invalid Title (value must be longer than 3 characters)`,
            severity: InputBoxValidationSeverity.Error,
          });
        }
        return Promise.resolve(undefined);
      },
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });

    newDeploymentData.title = title;

    // if there are existing credentials, allow the user to select one or create a new one
    if (!newCredentialForced()) {
      const currentStep = {
        name: step.PICK_CREDENTIALS,
        step: (input: MultiStepInput) =>
          steps[step.PICK_CREDENTIALS](input, state),
      };
      stepHistory.push(currentStep);
      return currentStep;
    }
    // there are no existing credentials, so force the user to create a new credential
    return await inputNewCredential();
  }

  // ***************************************************************
  // Step: Select the credential to be used
  // ***************************************************************
  async function pickCredentials(input: MultiStepInput, state: MultiStepState) {
    stepHistoryFlush(step.PICK_CREDENTIALS);

    if (newDeploymentData.existingCredentialName) {
      credentialListItems.forEach((credential) => {
        credential.picked =
          credential.label === newDeploymentData.existingCredentialName;
      });
    }
    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder:
        "Select the credential you want to use to deploy. (Use this field to filter selections.)",
      items: credentialListItems,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });
    newDeploymentData.existingCredentialName = pick.label;

    if (newCredentialSelected()) {
      // the user opted for creating a brand new credential
      return await inputNewCredential();
    }

    // the user selected an existing credential, making this the
    // last step to create a new deployment
    return;
  }

  // ***************************************************************
  // Create a new credential to be used
  // ***************************************************************
  async function inputNewCredential(): Promise<void> {
    try {
      newOrSelectedCredential = await newCredential(
        viewId,
        viewTitle,
        credentialsService,
        undefined,
        stepHistory,
      );
    } catch {
      /* the user dismissed this flow, do nothing more */
    }

    // last step to create a new deployment
  }

  // ***************************************************************
  // Create the configuration file from the collected inputs
  // ***************************************************************
  async function createNewConfig(
    credential: Credential,
    root: string,
  ): Promise<Configuration | undefined> {
    const inspectionResult =
      newDeploymentData.entrypoint.finalResult ??
      newDeploymentData.entrypoint.inspectionResult;
    const title = newDeploymentData.title;
    if (!inspectionResult || !title) {
      return undefined;
    }

    let configName: string | undefined;
    let configCreateResponse: Configuration | undefined;

    inspectionResult.configuration.title = title;

    const scriptLanguage = newDeploymentData.entrypoint.scriptLanguage;
    if (scriptLanguage && lastInspectionContext) {
      const { absoluteDir, relEntryPointFile } = lastInspectionContext;
      const entrypointPath = path.join(absoluteDir, relEntryPointFile);
      try {
        const content = await fs.readFile(entrypointPath, "utf-8");
        if (!hasQuartoScriptFrontmatter(content, scriptLanguage)) {
          const newContent = insertQuartoScriptFrontmatter(
            content,
            scriptLanguage,
            title,
          );
          await fs.writeFile(entrypointPath, newContent, "utf-8");
          await commands.executeCommand(
            "vscode.open",
            Uri.file(entrypointPath),
          );
        }
      } catch (error: unknown) {
        const summary = getSummaryStringFromError(
          "newDeployment, insert Quarto frontmatter",
          error,
        );
        window.showErrorMessage(
          `Unable to insert Quarto frontmatter into ${relEntryPointFile}. ${summary}`,
        );
      }
    }

    try {
      const relProjectDir = inspectionResult.projectDir;

      const allConfigs = await loadAllConfigurations(relProjectDir, root);
      const existingNames = allConfigs.map(
        (config) => config.configurationName,
      );

      configName = newConfigFileNameFromTitle(title, existingNames);

      inspectionResult.configuration.productType = getProductType(
        credential.serverType,
      );

      configCreateResponse = await writeConfigToFile(
        configName,
        relProjectDir,
        root,
        inspectionResult.configuration,
      );
      const { namedAppObject } = newDeploymentData.entrypoint;
      if (
        namedAppObject &&
        inspectionResult.configuration.productType === ProductType.CONNECT_CLOUD
      ) {
        window.showWarningMessage(
          cloudAppObjectWarning(
            relEntrypointPath() ?? "the entrypoint",
            namedAppObject,
          ),
        );
      }
      const fileUri = Uri.file(configCreateResponse.configurationPath);
      await commands.executeCommand("vscode.open", fileUri);
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "newDeployment, writeConfigToFile",
        error,
      );
      window.showErrorMessage(`Failed to create config file. ${summary}`);
      return undefined;
    }

    try {
      // Attempt to add the Config file to the files for deployment
      // If the configuration is invalid, for example 'unknown', this will fail
      await updateFileList(
        configName,
        getRelPathForConfig(configCreateResponse.configurationPath),
        FileAction.INCLUDE,
        inspectionResult.projectDir,
        root,
      );
    } catch (_error: unknown) {
      // continue on as it is not necessary to include .posit files for deployment
      console.debug(
        `Failed to add the configuration file '${configName}' to \`files\`.`,
      );
    }
    return configCreateResponse;
  }

  // ***************************************************************
  // Wait for the api promise to complete while showing progress.
  // Kick off the input collection and await until it completes.
  // ***************************************************************
  try {
    await showProgress(
      "Initializing::newDeployment",
      viewId,
      async () =>
        await Promise.all([
          getCredentials(),
          getEntrypoints(),
          getContentRecords(),
        ]),
    );
  } catch {
    // errors have already been displayed by the underlying promises..
    return getDeploymentObjects();
  }
  await collectInputs();

  const isMissingCredentialData = () => {
    // either the existingCredentialName needs to be present and legitimate
    // or the newOrSelectedCredential object must be present
    return (
      (!newCredentialForced() &&
        (!newDeploymentData.existingCredentialName ||
          (newDeploymentData.existingCredentialName &&
            newCredentialSelected() &&
            !newOrSelectedCredential))) ||
      (newCredentialForced() && !newOrSelectedCredential)
    );
  };

  // make sure user has not hit escape or moved away from the window
  // before completing the steps
  const isMissingConfigData = () => {
    if (existingConfig) {
      return false;
    }
    return (
      !newDeploymentData.entrypoint.filePath ||
      !newDeploymentData.entrypoint.inspectionResult ||
      !newDeploymentData.title
    );
  };

  if (isMissingConfigData() || isMissingCredentialData()) {
    console.log("User has dismissed the New Deployment flow. Exiting.");
    return getDeploymentObjects();
  }

  if (!newOrSelectedCredential && newDeploymentData.existingCredentialName) {
    newOrSelectedCredential = credentials.find(
      (credential) =>
        credential.name === newDeploymentData.existingCredentialName,
    );
    if (!newOrSelectedCredential) {
      window.showErrorMessage(
        `Internal Error: NewDeployment Unable to find credential: ${newDeploymentData.existingCredentialName}`,
      );
      return getDeploymentObjects();
    }
  } else if (!newOrSelectedCredential) {
    // we are not creating a credential but also do not have a required existing value
    window.showErrorMessage(
      "Internal Error: NewDeployment Unexpected type guard failure @2",
    );
    return getDeploymentObjects();
  }

  const root = workspaces.path();
  if (!root) {
    return getDeploymentObjects();
  }

  if (existingConfig) {
    newConfig = existingConfig;
  } else {
    newConfig = await createNewConfig(newOrSelectedCredential, root);
    if (!newConfig) {
      return getDeploymentObjects();
    }
  }
  const configName = newConfig.configurationName;
  const relProjectDir = newConfig.projectDir;

  // Create the PreContentRecord File
  try {
    let existingNames = contentRecordNames.get(relProjectDir);
    if (!existingNames) {
      // The project root can be above the folder scanned at the start (see
      // inputProjectRoot), so read its deployments now.
      const records = await loadAllDeployments(relProjectDir, root);
      existingNames = records.map((record) => record.deploymentName);
    }
    const contentRecordName = newDeploymentName(existingNames);
    const clientVersion = getExtensionVersion();
    newContentRecord = await createDeploymentRecord({
      saveName: contentRecordName,
      projectDir: relProjectDir,
      rootDir: root,
      serverUrl: newOrSelectedCredential.url,
      serverType: newOrSelectedCredential.serverType,
      configName,
      cloudAccountName: newOrSelectedCredential.accountName,
      clientVersion,
    });
  } catch (error: unknown) {
    const summary = getSummaryStringFromError(
      "newDeployment, createDeploymentRecord",
      error,
    );
    window.showErrorMessage(
      `Failed to create pre-deployment record. ${summary}`,
    );
    return getDeploymentObjects();
  }

  try {
    const contentRecordPath = relativePath(
      Uri.file(newContentRecord.deploymentPath),
    );
    if (contentRecordPath === undefined) {
      throw new Error(
        "Unable to determine the relative path for the content record.",
      );
    }
    await updateFileList(
      configName,
      getRelPathForContentRecord(contentRecordPath),
      FileAction.INCLUDE,
      relProjectDir,
      root,
    );
  } catch (_error: unknown) {
    // continue on as it is not necessary to include .posit files for deployment
    console.debug(
      `Failed to add the content record file '${newContentRecord.deploymentName}' to \`files\`.`,
    );
  }

  return getDeploymentObjects();
}
