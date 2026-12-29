// Copyright (C) 2025 by Posit Software, PBC.

import path from "path";

import {
  InputBoxValidationSeverity,
  QuickPickItem,
  QuickPickItemKind,
  ThemeIcon,
  Uri,
  commands,
  window,
} from "vscode";

import {
  Configuration,
  ConfigurationError,
  ConfigurationInspectionResult,
  ContentRecord,
  ContentType,
  PreContentRecord,
  contentTypeStrings,
  entrypointFile,
  isConfigurationError,
} from "src/api";
import {
  getPythonInterpreterPath,
  getRInterpreterPath,
} from "src/utils/vscode";
import { getSummaryStringFromError } from "src/utils/errors";
import {
  MultiStepInput,
  MultiStepState,
  QuickPickItemWithIndex,
  isQuickPickItem,
  isQuickPickItemWithIndex,
} from "src/multiStepInputs/multiStepHelper";
import { calculateTitle } from "src/utils/titles";
import {
  filterInspectionResultsToType,
  filterConfigurationsToValidAndType,
} from "src/utils/filters";
import { getProductType } from "src/utils/multiStepHelpers";
import { showProgress } from "src/utils/progress";
import { isRelativePathRoot } from "src/utils/files";
import { newConfigFileNameFromTitle } from "src/utils/names";
import { loadAllConfigurations, writeConfigToFile } from "src/toml";
import * as workspaces from "src/workspaces";
import { inspectProject } from "src/inspect";

export async function selectNewOrExistingConfig(
  activeDeployment: ContentRecord | PreContentRecord,
  viewId: string,
  activeConfiguration?: Configuration | ConfigurationError,
  // entryPoint?: string,
): Promise<Configuration | undefined> {
  // ***************************************************************
  // API Calls and results
  // ***************************************************************

  let configFileListItems: QuickPickItem[] = [];
  let configurations: Configuration[] = [];
  const entryPointListItems: QuickPickItemWithIndex[] = [];
  let inspectionResults: ConfigurationInspectionResult[] = [];

  const createNewConfigurationLabel = "Create a New Configuration";

  const newConfigurationForced = (state?: MultiStepState): boolean => {
    if (!state) {
      return false;
    }
    return configurations.length === 0;
  };

  const newConfigurationSelected = (state?: MultiStepState): boolean => {
    if (!state) {
      return false;
    }
    return Boolean(
      state.data.existingConfigurationName &&
      isQuickPickItem(state.data.existingConfigurationName) &&
      state.data.existingConfigurationName.label ===
        createNewConfigurationLabel,
    );
  };

  const newConfigurationByAnyMeans = (state?: MultiStepState): boolean => {
    return newConfigurationForced(state) || newConfigurationSelected(state);
  };

  const hasMultipleEntryPoints = () => {
    return entryPointListItems.length > 1;
  };

  // what are we going to filter on?
  // For this multiStepper, we want content type NOT entrypoint
  let effectiveContentTypeFilter = activeDeployment.type;
  if (effectiveContentTypeFilter === contentTypeStrings[ContentType.UNKNOWN]) {
    // if we don't have it within the activeDeployment type
    // then see if we can get it from active configuration file
    if (activeConfiguration && !isConfigurationError(activeConfiguration)) {
      effectiveContentTypeFilter = activeConfiguration.configuration.type;
    }
  }

  const getConfigurations = async () => {
    try {
      const root = workspaces.path();
      if (!root) {
        return;
      }
      const rawConfigs = await loadAllConfigurations(
        activeDeployment.projectDir,
        root,
      );
      // Filter down configs to same content type as active deployment,
      // but also allowing configs if active Deployment is a preDeployment
      // or if the deployment file has no content type assigned yet.
      configurations = filterConfigurationsToValidAndType(
        rawConfigs,
        effectiveContentTypeFilter, // possibly UNKNOWN - in which case, no filtering will be done!
      );

      configFileListItems = [];

      // Display New Deployment at beginning
      configFileListItems.push({
        label: "New",
        kind: QuickPickItemKind.Separator,
      });
      configFileListItems.push({
        iconPath: new ThemeIcon("plus"),
        label: createNewConfigurationLabel,
        detail: configurations.length
          ? "(or pick one of the existing configurations below)"
          : undefined,
        picked: configurations.length ? false : true,
      });

      // Then we display the existing deployments
      if (configurations.length) {
        configFileListItems.push({
          label: "Existing",
          kind: QuickPickItemKind.Separator,
        });
      }
      const existingConfigFileListItems: QuickPickItem[] = [];
      configurations.forEach((config) => {
        const { title, problem } = calculateTitle(activeDeployment, config);
        if (problem) {
          return;
        }
        existingConfigFileListItems.push({
          iconPath: new ThemeIcon("gear"),
          label: title,
          detail: config.configurationName,
        });
      });
      existingConfigFileListItems.sort((a: QuickPickItem, b: QuickPickItem) => {
        const x = a.label.toLowerCase();
        const y = b.label.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      });
      // add to end of our list items
      configFileListItems = configFileListItems.concat(
        existingConfigFileListItems,
      );
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "selectNewOrExistingConfig, loadAllConfigurations",
        error,
      );
      window.showInformationMessage(
        `Unable to continue with API Error: ${summary}`,
      );
      throw error;
    }
  };

  const getConfigurationInspections = async () => {
    try {
      const python = await getPythonInterpreterPath();
      const r = await getRInterpreterPath();

      const root = workspaces.path();
      const absoluteDir = root
        ? path.resolve(root, activeDeployment.projectDir)
        : activeDeployment.projectDir;

      const allResults = await inspectProject({
        projectDir: absoluteDir,
        pythonPath: python?.pythonPath,
        rPath: r?.rPath,
        relativeDir: activeDeployment.projectDir,
      });
      inspectionResults = filterInspectionResultsToType(
        allResults,
        effectiveContentTypeFilter,
      );
      inspectionResults.forEach((result, i) => {
        const config = result.configuration;
        if (config.entrypoint) {
          entryPointListItems.push({
            iconPath: new ThemeIcon("file"),
            label: entrypointFile(config) ?? config.entrypoint,
            description: `(${contentTypeStrings[config.type]})`,
            detail: isRelativePathRoot(result.projectDir)
              ? undefined
              : `${result.projectDir}${path.sep}`,
            index: i,
          });
        }
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "selectNewOrExistingConfig, configurations.inspect",
        error,
      );
      window.showErrorMessage(
        `Unable to continue with project inspection failure. ${summary}`,
      );
      throw error;
    }
    if (!entryPointListItems.length) {
      const msg = `Unable to continue with no project entrypoints found during inspection`;
      window.showErrorMessage(msg);
      throw new Error(msg);
    }
  };

  // Inspection is only needed when creating a new configuration, so it is
  // deferred until then. That way, selecting an existing configuration still
  // works when inspection can't find an entrypoint.
  let inspectionsPromise: Promise<void> | undefined;
  const ensureConfigurationInspections = async (): Promise<boolean> => {
    if (!inspectionsPromise) {
      inspectionsPromise = showProgress(
        "Initializing::selectNewOrExistingConfig inspection",
        viewId,
        getConfigurationInspections,
      );
    }
    try {
      await inspectionsPromise;
      return true;
    } catch {
      // errors have already been displayed by getConfigurationInspections
      return false;
    }
  };

  // ***************************************************************
  // Order of all steps
  // NOTE: This multi-stepper is used for multiple commands
  // ***************************************************************

  // Select the config file to use or create
  // Select the entrypoint, if there is more than one and creating
  // Prompt for title
  // Auto-name the config file to use - if creating
  // Call the APIs
  // return the config

  // ***************************************************************
  // Method which kicks off the multi-step.
  // Initialize the state data
  // Display the first input panel
  // ***************************************************************
  async function collectInputs() {
    const state: MultiStepState = {
      title: "Select a Configuration",
      step: -1,
      lastStep: 0,
      totalSteps: -1,
      data: {
        // each attribute is initialized to undefined
        // to be returned when it has not been canceled to assist type guards
        // Note: We can't initialize existingConfigurationName to a specific initial
        // config, as we then wouldn't be able to detect if the user hit ESC to exit
        // the selection. :-(
        existingConfigurationName: undefined, // eventual type is QuickPickItem
        newConfigurationName: undefined, // eventual type is string
        entryPoint: undefined, // eventual type is isQuickPickItemWithIndex
        title: undefined, // eventual type is string
      },
      promptStepNumbers: {},
      isValid: () => {},
    };
    // start the progression through the steps

    await MultiStepInput.run({
      step: (input) => inputConfigFileSelection(input, state),
    });
    return state as MultiStepState;
  }

  // ***************************************************************
  // Step #1:
  // Select the config to be used w/ the contentRecord
  // ***************************************************************
  async function inputConfigFileSelection(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    if (!newConfigurationForced(state)) {
      const pick = await input.showQuickPick({
        title: state.title,
        step: 0, // suppression of step numbers
        totalSteps: 0,
        placeholder:
          "Select the config file you wish to deploy with. (Use this field to filter selections.)",
        items: configFileListItems,
        activeItem:
          typeof state.data.configFile !== "string"
            ? state.data.configFile
            : undefined,
        buttons: [],
        shouldResume: () => Promise.resolve(false),
        ignoreFocusOut: true,
      });
      state.data.existingConfigurationName = pick;
      if (newConfigurationSelected(state)) {
        return {
          step: (input: MultiStepInput) =>
            inputEntryPointSelection(input, state),
        };
      }
      // last step, nothing gets returned.
      return;
    }
    // skip to entry point selection
    return inputEntryPointSelection(input, state);
  }

  // ***************************************************************
  // Step #1 or 2...
  // Select the config to be used w/ the deployment
  // ***************************************************************
  async function inputEntryPointSelection(
    input: MultiStepInput,
    state: MultiStepState,
  ) {
    if (!(await ensureConfigurationInspections())) {
      // Nothing to create a configuration from; end the flow. The missing
      // entryPoint causes the caller to return without a configuration.
      return;
    }
    // skip if we only have one choice.
    if (hasMultipleEntryPoints()) {
      const pick = await input.showQuickPick({
        title: "Create a Configuration",
        step: newConfigurationForced(state) ? 1 : 2,
        totalSteps: newConfigurationForced(state) ? 2 : 3,
        placeholder:
          "Select main file and content type below. (Use this field to filter selections.)",
        items: entryPointListItems,
        buttons: [],
        shouldResume: () => Promise.resolve(false),
        ignoreFocusOut: true,
      });

      state.data.entryPoint = pick;
      return { step: (input: MultiStepInput) => inputTitle(input, state) };
    } else {
      state.data.entryPoint = entryPointListItems[0];
      // We're skipping this step, so we must silently just jump to the next step
      return inputTitle(input, state);
    }
  }

  // ***************************************************************
  // Step #1, 2 or 3...
  // Provide the title for the content
  // ***************************************************************
  async function inputTitle(input: MultiStepInput, state: MultiStepState) {
    let initialValue = "";
    if (
      state.data.entryPoint &&
      isQuickPickItemWithIndex(state.data.entryPoint)
    ) {
      const inspectionResult = inspectionResults[state.data.entryPoint.index];
      const detail = inspectionResult?.configuration.title;
      if (detail) {
        initialValue = detail;
      }
    }
    const title = await input.showInputBox({
      title: "Create a Configuration",
      step: newConfigurationForced(state)
        ? hasMultipleEntryPoints()
          ? 2
          : 1
        : hasMultipleEntryPoints()
          ? 3
          : 2,
      totalSteps: newConfigurationForced(state)
        ? hasMultipleEntryPoints()
          ? 2
          : 1
        : hasMultipleEntryPoints()
          ? 3
          : 2,
      value:
        typeof state.data.title === "string" ? state.data.title : initialValue,
      prompt: "Enter a title for your content or application.",
      finalValidation: (value) => {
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

    state.data.title = title;
    // last step, nothing gets returned.
  }

  // ***************************************************************
  // Wait for the api promise to complete while showing progress
  // Kick off the input collection
  // and await until it completes.
  // This is a promise which returns the state data used to
  // collect the info.
  // ***************************************************************

  try {
    await showProgress(
      "Initializing::selectNewOrExistingConfig",
      viewId,
      getConfigurations,
    );
  } catch {
    // errors have already been displayed by the underlying promises..
    return;
  }
  const state = await collectInputs();

  // make sure user has not hit escape or moved away from the window
  // before completing the steps. This also serves as a type guard on
  // our state data vars down to the actual type desired
  if (newConfigurationByAnyMeans(state)) {
    if (!state.data.title || !state.data.entryPoint) {
      return;
    }
  } else if (
    state.data.existingConfigurationName === undefined ||
    !isQuickPickItem(state.data.existingConfigurationName)
  ) {
    return;
  }

  if (newConfigurationByAnyMeans(state)) {
    if (!state.data.entryPoint || !state.data.title) {
      return;
    }
    if (
      !isQuickPickItemWithIndex(state.data.entryPoint) ||
      isQuickPickItem(state.data.title)
    ) {
      return;
    }

    // Create the Config File
    try {
      const selectedInspectionResult =
        inspectionResults[state.data.entryPoint.index];
      if (!selectedInspectionResult) {
        window.showErrorMessage(
          `Unable to proceed creating configuration. Error retrieving config for ${state.data.entryPoint.label}, index = ${state.data.entryPoint.index}`,
        );
        return;
      }

      const root = workspaces.path();
      if (!root) {
        return;
      }
      const allConfigs = await loadAllConfigurations(
        selectedInspectionResult.projectDir,
        root,
      );
      const existingNames = allConfigs.map(
        (config) => config.configurationName,
      );

      const configName = newConfigFileNameFromTitle(
        state.data.title,
        existingNames,
      );
      selectedInspectionResult.configuration.title = state.data.title;
      selectedInspectionResult.configuration.productType = getProductType(
        activeDeployment.serverType,
      );
      const newConfig = await writeConfigToFile(
        configName,
        selectedInspectionResult.projectDir,
        root,
        selectedInspectionResult.configuration,
      );
      const fileUri = Uri.file(newConfig.configurationPath);
      await commands.executeCommand("vscode.open", fileUri);
      return newConfig;
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "selectNewOrExistingConfig, writeConfigToFile",
        error,
      );
      window.showErrorMessage(`Failed to create config file. ${summary}`);
      return;
    }
  } else if (
    state.data.existingConfigurationName &&
    isQuickPickItem(state.data.existingConfigurationName)
  ) {
    return configurations.find((config) => {
      // Have to re-apply typeguard since this is an annonoumus function
      if (
        state.data.existingConfigurationName &&
        isQuickPickItem(state.data.existingConfigurationName)
      ) {
        return (
          config.configurationName ===
          state.data.existingConfigurationName.detail
        );
      }
      return false;
    });
  }
  return;
}
