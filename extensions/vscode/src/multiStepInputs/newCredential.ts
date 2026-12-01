// Copyright (C) 2025 by Posit Software, PBC.

import {
  AbortError,
  InputStep,
  MultiStepInput,
  MultiStepState,
} from "./multiStepHelper";
import { Credential, ServerType, ProductName } from "src/api";
import { getPlatformList } from "src/multiStepInputs/common";
import {
  getProductName,
  getProductType,
  getServerType,
  isConnectCloud,
} from "../utils/multiStepHelpers";
import { AuthMethodHint, newConnectCredential } from "./newConnectCredential";
import { newConnectCloudCredential } from "./newConnectCloudCredential";
import { CredentialsService } from "src/credentials/service";

// Thrown when a caller (e.g. the addCredential agent tool) requests a
// serverType that getPlatformList() doesn't offer, such as Connect Cloud
// while positPublisher.enableConnectCloud is off.
export class UnavailablePlatformError extends Error {
  constructor(public readonly serverType: ServerType) {
    super(
      `${getProductName(getProductType(serverType))} is not available. It may be disabled in settings.`,
    );
  }
}

export async function newCredential(
  viewId: string,
  viewTitle: string,
  credentialsService: CredentialsService,
  startingServerUrl?: string,
  previousSteps?: InputStep[],
  // When set, skips the platform picker and goes straight to that platform
  // (e.g. the addCredential agent tool inferred it from context).
  startingServerType?: ServerType,
  // Forwarded to the Connect flow; see newConnectCredential for its meaning.
  authMethodHint?: AuthMethodHint,
  // Forwarded to the Connect flow; see newConnectCredential for its meaning.
  trustServerUrl = false,
): Promise<Credential | undefined> {
  // A caller-supplied serverType (e.g. from the addCredential agent tool)
  // must still respect the platforms actually offered by settings. Checked
  // here, before the multi-step flow starts, rather than inside a step
  // function: MultiStepInput.stepThrough() catches everything a step throws
  // and treats it as a generic internal error (then silently ends the flow),
  // so this would otherwise surface as an indistinguishable "canceled".
  if (startingServerType !== undefined) {
    const platformList = getPlatformList();
    const isAvailable = platformList.some(
      (item) =>
        item.label === getProductName(getProductType(startingServerType)),
    );
    if (!isAvailable) {
      throw new UnavailablePlatformError(startingServerType);
    }
  }

  // the serverType will be overwritten in the very first step
  // when the platform is selected
  let serverType: ServerType = startingServerType ?? ServerType.CONNECT;
  let credential: Credential | undefined = undefined;

  // local step history that gets passed down to any sub-flows
  const stepHistory: InputStep[] = [];

  enum step {
    INPUT_PLATFORM = "inputPlatform",
  }

  const steps: Record<
    step,
    (input: MultiStepInput, state: MultiStepState) => Promise<void | InputStep>
  > = {
    [step.INPUT_PLATFORM]: inputPlatform,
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
  // Order of all steps for creating a new credential
  // ***************************************************************

  // Select the platform
  // Create a new Connect or Connect Cloud credential

  // ***************************************************************
  // Method which kicks off the multi-step.
  // Initialize the state data
  // Display the first input panel
  // ***************************************************************
  async function collectInputs() {
    const state: MultiStepState = {
      title: viewTitle,
      // We're going to disable displaying the steps due to the complex
      // nature of calculation with multiple paths through this flow.
      step: 0,
      lastStep: 0,
      totalSteps: 0,
      data: {},
      promptStepNumbers: {},
      isValid: () => {},
    };

    const currentStep = {
      name: step.INPUT_PLATFORM,
      step: (input: MultiStepInput) => steps[step.INPUT_PLATFORM](input, state),
    };
    stepHistory.push(currentStep);
    await MultiStepInput.run(currentStep, previousSteps);

    return state;
  }

  // ***************************************************************
  // Step: Select the platform for the credential (used for all platforms)
  // ***************************************************************
  async function inputPlatform(input: MultiStepInput, state: MultiStepState) {
    stepHistoryFlush(step.INPUT_PLATFORM);

    const platformList = getPlatformList();

    // Skip the picker when there's only one platform available (Connect
    // Cloud disabled), or the caller already knows the target.
    const resolvedServerType =
      startingServerType ??
      (platformList.length === 1 ? ServerType.CONNECT : undefined);

    if (resolvedServerType !== undefined) {
      serverType = resolvedServerType;
      const prevSteps = [...(previousSteps || []), ...stepHistory];
      try {
        credential = isConnectCloud(serverType)
          ? await newConnectCloudCredential(
              viewId,
              state.title,
              credentialsService,
              prevSteps,
            )
          : await newConnectCredential(
              viewId,
              state.title,
              credentialsService,
              startingServerUrl,
              prevSteps,
              authMethodHint,
              trustServerUrl,
            );
      } catch {
        /* the user dismissed this flow, do nothing more */
      }
      return;
    }

    const pick = await input.showQuickPick({
      title: state.title,
      step: 0,
      totalSteps: 0,
      placeholder: "Please select the platform for the new credential.",
      items: platformList,
      buttons: [],
      shouldResume: () => Promise.resolve(false),
      ignoreFocusOut: true,
    });

    serverType = getServerType(pick.label as ProductName);

    const prevSteps = [...(previousSteps || []), ...stepHistory];
    if (isConnectCloud(serverType)) {
      try {
        credential = await newConnectCloudCredential(
          viewId,
          state.title,
          credentialsService,
          prevSteps,
        );
      } catch {
        /* the user dismissed this flow, do nothing more */
      }
      return;
    }

    // CONNECT was selected
    try {
      credential = await newConnectCredential(
        viewId,
        state.title,
        credentialsService,
        startingServerUrl,
        prevSteps,
        undefined,
        trustServerUrl,
      );
    } catch {
      /* the user dismissed this flow, do nothing more */
    }
    return;
  }

  // ***************************************************************
  // Kick off the input collection and await until it completes.
  // ***************************************************************
  await collectInputs();

  // make sure user has not hit escape or moved away from the window
  // before completing the steps
  if (!credential) {
    console.log("User has dismissed the New Credential flow. Exiting.");
    // it is necessary to throw here because this can be part of a
    // sub-flow and we need to identify when the user has abandoned this
    // flow (could be history backwards navigation) so we don't override
    // valid data with undefined in the parent flow since promises are
    // async in nature and resolve in unpredictible order specially when
    // navigating backwards and then forward in the multi-stepper steps
    throw new AbortError();
  }

  return credential;
}
