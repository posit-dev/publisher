// Copyright (C) 2025 by Posit Software, PBC.

import fs from "fs";
import path from "path";
import axios from "axios";
import debounce from "debounce";

import {
  CancellationToken,
  Disposable,
  ExtensionContext,
  QuickPickItem,
  QuickPickItemKind,
  ThemeIcon,
  Uri,
  Webview,
  WebviewView,
  WebviewViewProvider,
  WorkspaceFolder,
  commands,
  env,
  window,
  workspace,
} from "vscode";
import { getPositronRepoSettings } from "src/utils/positronSettings";
import { Mutex } from "async-mutex";

import {
  Configuration,
  ConfigurationError,
  ContentRecord,
  EventStreamMessage,
  FileAction,
  entrypointFile,
  PreContentRecord,
  isConfigurationError,
  isContentRecord,
  isContentRecordError,
  isPreContentRecord,
  isPreContentRecordWithConfig,
  AllContentRecordTypes,
  EnvironmentConfig,
  ProductName,
  ServerType,
  IntegrationRequest,
  UpdateConfigWithDefaults,
} from "src/api";
import {
  ConnectAPI,
  ContentID as ConnectContentID,
  GUID,
  SessionExpiredError,
} from "@posit-dev/connect-api";
import type { Integration } from "@posit-dev/connect-api";
import { signInAgain, SignInAgainUnavailableError } from "src/auth/signInAgain";
import {
  ConnectCloudAPI,
  ContentID,
  cloudEnvironmentBaseUrls,
} from "@posit-dev/connect-cloud-api";
import { connectAPIOptionsFromCredential } from "src/credentials/service";
import { storeCredential } from "src/credentials/storage";
import { ancestorDirs, configDeploysFile } from "src/utils/entrypointPaths";
import {
  includeFile as includeFileInConfig,
  updateFileList as updateFileListInConfig,
} from "src/configFiles";
import {
  addSecret as addSecretToConfig,
  removeSecret as removeSecretFromConfig,
} from "src/configSecrets";
import {
  loadAllConfigurations,
  loadAllDeployments,
  loadConfiguration,
  ConfigurationLoadError,
  getConfigDir,
  getConfigPath,
  parseConfigPath,
  patchDeploymentRecord,
} from "src/toml";
import {
  listIntegrationRequests,
  addIntegrationRequest,
  removeIntegrationRequest,
} from "src/integrations";
import * as workspaces from "src/workspaces";
import { getConfigurationFiles } from "src/projectFiles";
import { EventStream } from "src/events";
import { getPythonInterpreterPath, getRInterpreterPath } from "../utils/vscode";
import { getInterpreterDefaults } from "src/interpreters";
import { scanRPackages } from "src/interpreters/rPackages";
import { ensureRenvInstalled, RenvInstallDeclinedError } from "src/utils/renv";
import { scanPythonDependencies } from "src/interpreters/scanPythonDependencies";
import {
  getSummaryStringFromError,
  getMessageFromError,
} from "src/utils/errors";
import type { Credential } from "src/api/types/credentials";
import { getNonce } from "src/utils/getNonce";
import { getUri } from "src/utils/getUri";
import { getUserAgent } from "src/utils/userAgent";
import { runDeployWithProgress, DeployOutcome } from "src/views/deployProgress";
import { connectPublish } from "src/publish/connectPublish";
import { connectCloudPublish } from "src/publish/connectCloudPublish";
import { renderQuartoContent } from "src/views/renders";
import { WebviewConduit } from "src/utils/webviewConduit";
import { fileExists, relativeDir, isRelativePathRoot } from "src/utils/files";
import { Utils as uriUtils } from "vscode-uri";
import { newDeployment } from "src/multiStepInputs/newDeployment";
import type {
  DeploymentSelector,
  PublishProcessParams,
} from "src/types/shared";
import {
  DeployMsg,
  EditConfigurationMsg,
  NavigateMsg,
  SaveSelectionStatedMsg,
  WebviewToHostMessage,
  WebviewToHostMessageType,
  VSCodeOpenRelativeMsg,
  VSCodeOpenMsg,
} from "src/types/messages/webviewToHostMessages";
import { HostToWebviewMessageType } from "src/types/messages/hostToWebviewMessages";
import { confirmDelete, confirmOverwrite } from "src/dialogs";
import {
  DeploymentQuickPick,
  IntegrationQuickPick,
} from "src/types/quickPicks";
import { selectNewOrExistingConfig } from "src/multiStepInputs/selectNewOrExistingConfig";
import { RPackage, RVersionConfig } from "src/api/types/packages";
import { calculateTitle } from "src/utils/titles";
import {
  ConfigWatcherManager,
  ContentRecordWatcherManager,
  WatcherManager,
} from "src/watchers";
import {
  BooleanContextValues,
  Commands,
  CONNECT_CLOUD_ENVIRONMENT,
  Contexts,
  DebounceDelaysMS,
  DEFAULT_PYTHON_PACKAGE_FILE,
  Views,
} from "src/constants";
import { showProgress } from "src/utils/progress";
import {
  newCredential,
  UnavailablePlatformError,
} from "src/multiStepInputs/newCredential";
import type { AuthMethodHint } from "src/multiStepInputs/newConnectCredential";
import { PublisherState } from "src/state";
import { throttleWithLastPending } from "src/utils/throttle";
import { showAssociateGUID } from "src/actions/showAssociateGUID";
import { extensionSettings } from "src/extension";
import { logger } from "src/logging";
import { openFileInEditor } from "src/commands";
import {
  SelectionCredentialMatch,
  setSelectionHasCredentialMatch,
  SelectionIsPreContentRecord,
  setSelectionIsPreContentRecord,
} from "../extension";
import {
  createNewCredentialLabel,
  getProductType,
  isConnectCloudProduct,
  isConnectProduct,
} from "src/utils/multiStepHelpers";
import { recordAddConnectCloudUrlParams } from "src/utils/connectCloudHelpers";
import { getRPackages } from "src/interpreters/rPackages";
import {
  getPythonPackages,
  needsPythonPackageScan,
} from "src/interpreters/pythonPackages";

enum HomeViewInitialized {
  initialized = "initialized",
  uninitialized = "uninitialized",
}

export type AddCredentialOutcome =
  | { status: "added"; credentialName: string; credentialGuid: string }
  | { status: "canceled" }
  | { status: "unavailable"; reason: string };

export class HomeViewProvider implements WebviewViewProvider, Disposable {
  private disposables: Disposable[] = [];

  private root: WorkspaceFolder | undefined;
  private webviewView?: WebviewView;
  private extensionUri: Uri;
  private webviewConduit: WebviewConduit;
  private initCompleteResolver: (() => void) | undefined = undefined;

  // Promise that methods can wait on, which will be resolved when
  // the initial queries finish. Then they can use our internal collections of
  // contentRecords, credentials and configs within this class
  private initComplete: Promise<void> = new Promise((resolve) => {
    this.initCompleteResolver = resolve;
  });

  private contentRecordWatchers: ContentRecordWatcherManager | undefined;
  private configWatchers: ConfigWatcherManager | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly stream: EventStream,
    private state: PublisherState,
  ) {
    const workspaceFolders = workspace.workspaceFolders;
    if (workspaceFolders !== undefined) {
      this.root = workspaceFolders[0];
    }

    this.extensionUri = this.context.extensionUri;
    this.webviewConduit = new WebviewConduit();
  }
  /**
   * Dispatch messages passed from the webview to the handling code
   */
  private async onConduitMessage(msg: WebviewToHostMessage) {
    switch (msg.kind) {
      case WebviewToHostMessageType.DEPLOY:
        return await this.onDeployMsg(msg);
      case WebviewToHostMessageType.INITIALIZING:
        return await this.onInitializingMsg();
      case WebviewToHostMessageType.EDIT_CONFIGURATION:
        return await this.onEditConfigurationMsg(msg);
      case WebviewToHostMessageType.SHOW_SELECT_CONFIGURATION:
        return await this.showSelectOrCreateConfigForDeployment();
      case WebviewToHostMessageType.NAVIGATE:
        return await this.onNavigateMsg(msg);
      case WebviewToHostMessageType.SAVE_SELECTION_STATE:
        return await this.onSaveSelectionState(msg);
      case WebviewToHostMessageType.REFRESH_PYTHON_PACKAGES:
        return await this.debounceRefreshPythonPackages();
      case WebviewToHostMessageType.REFRESH_R_PACKAGES:
        return await this.debounceRefreshRPackages();
      case WebviewToHostMessageType.ADD_SECRET:
        return await this.addSecret();
      case WebviewToHostMessageType.VSCODE_OPEN_RELATIVE:
        return await this.onRelativeOpenVSCode(msg);
      case WebviewToHostMessageType.SCAN_PYTHON_PACKAGE_REQUIREMENTS:
        return await this.onScanForPythonPackageRequirements();
      case WebviewToHostMessageType.SCAN_R_PACKAGE_REQUIREMENTS:
        return await this.onScanForRPackageRequirements();
      case WebviewToHostMessageType.VSCODE_OPEN:
        return await this.onVSCodeOpen(msg);
      case WebviewToHostMessageType.REQUEST_FILES_LISTS:
        return this.debounceSendRefreshedFilesLists();
      case WebviewToHostMessageType.REQUEST_CREDENTIALS:
        return await this.refreshCredentials();
      case WebviewToHostMessageType.INCLUDE_FILE:
        return this.updateFileList(msg.content.path, FileAction.INCLUDE);
      case WebviewToHostMessageType.EXCLUDE_FILE:
        return this.updateFileList(msg.content.path, FileAction.EXCLUDE);
      case WebviewToHostMessageType.SELECT_DEPLOYMENT:
        return this.showDeploymentQuickPick();
      case WebviewToHostMessageType.NEW_DEPLOYMENT:
        return this.showNewDeploymentMultiStep(Views.HomeView);
      case WebviewToHostMessageType.NEW_CREDENTIAL_FOR_DEPLOYMENT:
        return this.showNewCredentialForDeployment();
      case WebviewToHostMessageType.NEW_CREDENTIAL:
        return this.showNewCredential();
      case WebviewToHostMessageType.DELETE_CREDENTIAL:
        return this.deleteCredential(msg.content);
      case WebviewToHostMessageType.VIEW_PUBLISHING_LOG:
        return this.showPublishingLog();
      case WebviewToHostMessageType.SHOW_ASSOCIATE_GUID:
        return showAssociateGUID(this.state);
      case WebviewToHostMessageType.UPDATE_SELECTION_CREDENTIAL_STATE:
        return this.updateSelectionCredentialState(msg.content.state);
      case WebviewToHostMessageType.UPDATE_SELECTION_IS_PRE_CONTENT_RECORD:
        return this.updateSelectionIsPreContentRecordState(msg.content.state);
      case WebviewToHostMessageType.COPY_SYSTEM_INFO:
        return await this.copySystemInfo();
      case WebviewToHostMessageType.ADD_INTEGRATION_REQUEST:
        return await this.addIntegrationRequest();
      case WebviewToHostMessageType.DELETE_INTEGRATION_REQUEST:
        return await this.deleteIntegrationRequest(msg.content);
      case WebviewToHostMessageType.CLEAR_ALL_INTEGRATION_REQUESTS:
        return await this.clearAllIntegrationRequests();
      case WebviewToHostMessageType.RENDER_CONTENT:
        return await this.renderContent();
      default:
        window.showErrorMessage(
          `Internal Error: onConduitMessage unhandled msg: ${JSON.stringify(msg)}`,
        );
        return;
    }
  }

  private async onVSCodeOpen(msg: VSCodeOpenMsg) {
    return await commands.executeCommand(
      "vscode.open",
      Uri.parse(msg.content.uri),
    );
  }

  private async copySystemInfo() {
    return await commands.executeCommand(Commands.HomeView.CopySystemInfo);
  }

  private async renderContent() {
    let projectDir: string;
    let sourceEntrypoint: string;
    let renderedEntrypoint: string;
    const activeConfig = await this.state.getSelectedConfiguration();

    if (activeConfig === undefined) {
      console.error("homeView::renderContent: No active configuration.");
      return;
    }

    if (activeConfig && !isConfigurationError(activeConfig)) {
      projectDir = activeConfig.projectDir;
      sourceEntrypoint = activeConfig.configuration.source || "";
      renderedEntrypoint = activeConfig.configuration.entrypoint || "";
    } else {
      window.showErrorMessage(
        "Failed to render Quarto content. Deployment configuration is in error.",
      );
      return;
    }

    // Resolve projectDir to an absolute path. activeConfig.projectDir is
    // relative to the workspace root (e.g. "."), but QuartoProjectHelper
    // needs an absolute path for filesystem checks and quarto render commands.
    const root = this.root?.uri.fsPath;
    if (!root) {
      window.showErrorMessage("No workspace folder open.");
      return;
    }
    const absProjectDir = path.resolve(root, projectDir);

    // Currently we only support rendering content with Quarto
    renderQuartoContent(
      this.webviewConduit,
      absProjectDir,
      sourceEntrypoint,
      renderedEntrypoint,
    );
  }

  private async updateSelectionCredentialState(state: string) {
    const match =
      state === SelectionCredentialMatch.true
        ? SelectionCredentialMatch.true
        : SelectionCredentialMatch.false;
    return await setSelectionHasCredentialMatch(match);
  }

  private async updateSelectionIsPreContentRecordState(state: string) {
    const match =
      state === SelectionIsPreContentRecord.true
        ? SelectionIsPreContentRecord.true
        : SelectionIsPreContentRecord.false;
    return await setSelectionIsPreContentRecord(match);
  }

  // If a Python project has no requirements file (or other dependency
  // source), scan its imports to generate one and add it to the config's
  // files list, like the "Scan" button does. Returns true if the config
  // was changed.
  private async ensurePythonPackageFile(
    config: Configuration,
    rootDir: string,
    absProjectDir: string,
    pythonPath?: string,
  ): Promise<boolean> {
    if (!config.configuration.python) {
      return false;
    }
    const packageFile =
      config.configuration.python.packageFile || DEFAULT_PYTHON_PACKAGE_FILE;
    if (!(await needsPythonPackageScan(absProjectDir, packageFile))) {
      return false;
    }
    const result = await showProgress(
      `Scanning for Python dependencies to generate ${packageFile}`,
      Views.HomeView,
      () =>
        scanPythonDependencies(
          absProjectDir,
          pythonPath ?? "python3",
          packageFile,
        ),
    );
    await includeFileInConfig(
      config.configurationName,
      `/${packageFile}`,
      config.projectDir,
      rootDir,
    );
    await Promise.allSettled([
      this.refreshPythonPackages(),
      this.sendRefreshedFilesLists(),
    ]);
    if (result.incomplete.length > 0) {
      const importList = result.incomplete.join(", ");
      window.showWarningMessage(
        `Generated ${packageFile}, but could not find installed packages for some imports using ${result.python}. Imports: ${importList}`,
      );
    }
    return true;
  }

  // Read a config fresh from disk and apply interpreter defaults.
  // Returns undefined (with an error message shown) if the config
  // cannot be loaded.
  private async loadFreshConfig(
    configurationName: string,
    projectDir: string,
    rootDir: string,
    absProjectDir: string,
    pythonPath?: string,
    rPath?: string,
  ): Promise<Configuration | undefined> {
    try {
      const loaded = await loadConfiguration(
        configurationName,
        projectDir,
        rootDir,
      );
      const defaults = await getInterpreterDefaults(
        absProjectDir,
        pythonPath,
        rPath,
      );
      UpdateConfigWithDefaults(loaded, defaults);
      return loaded;
    } catch (error: unknown) {
      if (error instanceof ConfigurationLoadError) {
        window.showErrorMessage(
          `Invalid configuration ${configurationName}: ${error.configurationError.error.msg}`,
        );
        return undefined;
      }
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        window.showErrorMessage(
          `Configuration not found: ${configurationName}`,
        );
        return undefined;
      }
      throw error;
    }
  }

  private async initiateDeployment(
    deploymentName: string,
    credentialName: string,
    configurationName: string,
    projectDir: string,
    secrets?: Record<string, string>,
    // Guards the OAuth re-auth retry so a persistently-failing session can't
    // loop: a re-authenticated deploy runs with isRetry=true and won't re-prompt.
    isRetry = false,
    // Set for agent-tool-initiated deploys so canceling the chat request
    // aborts the deploy instead of leaving it running unobserved.
    cancellationToken?: CancellationToken,
  ): Promise<DeployOutcome> {
    try {
      const credential = this.state.findCredential(credentialName);

      if (!credential) {
        window.showErrorMessage(`Credential not found: ${credentialName}`);
        return {
          status: "failed",
          message: `Credential not found: ${credentialName}`,
        };
      }

      const root = this.root?.uri.fsPath;
      if (!root) {
        window.showErrorMessage("No workspace folder open.");
        return { status: "failed", message: "No workspace folder open." };
      }
      const resolved = workspaces.resolveWithinWorkspace(root, projectDir);
      if (!resolved.ok) {
        window.showErrorMessage(resolved.error);
        return { status: "failed", message: resolved.error };
      }
      const absProjectDir = resolved.absPath;

      const python = await getPythonInterpreterPath();
      const r = await getRInterpreterPath();

      // Always read the config fresh from disk rather than using the
      // in-memory cache. After a new deployment is created, the cached
      // config may be stale — missing TOML files in the files list and
      // missing interpreter defaults like r.version. The file watcher
      // will eventually refresh the cache, but the user can click Deploy
      // before that completes.
      const loadConfig = () =>
        this.loadFreshConfig(
          configurationName,
          projectDir,
          root,
          absProjectDir,
          python?.pythonPath,
          r?.rPath,
        );
      let config = await loadConfig();
      if (
        config &&
        (await this.ensurePythonPackageFile(
          config,
          root,
          absProjectDir,
          python?.pythonPath,
        ))
      ) {
        // Reload so the deploy sees the package file in the files list.
        config = await loadConfig();
      }
      if (!config) {
        return {
          status: "failed",
          message: "Configuration could not be loaded.",
        };
      }

      const contentRecord = this.state.findContentRecord(
        deploymentName,
        projectDir,
      );
      const existingContentId = contentRecord?.id;
      const existingCreatedAt = contentRecord?.createdAt;

      const positron = getPositronRepoSettings();
      const clientVersion =
        this.context.extension.packageJSON.version || "unknown";

      const progressOptions = {
        onComplete: () => this.refreshContentRecords(),
        onCancel: () => {
          this.webviewConduit.sendMsg({
            kind: HostToWebviewMessageType.PUBLISH_CANCEL,
          });
        },
        cancellationToken,
        stream: this.stream,
        serverUrl: credential.url,
        title: deploymentName,
      };

      if (credential.serverType === ServerType.CONNECT_CLOUD) {
        const cloudApi = new ConnectCloudAPI({
          apiBaseUrl: cloudEnvironmentBaseUrls[CONNECT_CLOUD_ENVIRONMENT],
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          environment: CONNECT_CLOUD_ENVIRONMENT,
          onTokenRefresh: async (tokens) => {
            credential.accessToken = tokens.access_token;
            credential.refreshToken = tokens.refresh_token;
            await storeCredential(this.context.secrets, credential);
          },
          userAgent: getUserAgent(),
        });

        return await runDeployWithProgress({
          deploy: (onProgress, signal) =>
            connectCloudPublish({
              api: cloudApi,
              projectDir: absProjectDir,
              saveName: deploymentName,
              config: config.configuration,
              configName: config.configurationName,
              serverType: credential.serverType,
              credential: {
                accountId: credential.accountId,
                accountName: credential.accountName,
                environment: CONNECT_CLOUD_ENVIRONMENT,
              },
              existingContentId: existingContentId
                ? ContentID(existingContentId)
                : undefined,
              existingCreatedAt,
              secrets,
              rPath: r?.rPath,
              positronR: positron.r,
              ensureRenv: (rPath) =>
                ensureRenvInstalled(rPath, absProjectDir, positron.r, signal),
              clientVersion,
              onProgress,
              signal,
            }),
          ...progressOptions,
        });
      } else {
        const verifyCertificates = extensionSettings.verifyCertificates();
        logger.info(
          `Deploying to ${credential.url} with TLS certificate verification ${
            verifyCertificates ? "enabled" : "disabled"
          }`,
        );
        const connectApi = new ConnectAPI(
          await connectAPIOptionsFromCredential(
            this.state.credentialsService,
            credential,
            {
              rejectUnauthorized: verifyCertificates,
            },
          ),
        );

        return await runDeployWithProgress({
          deploy: (onProgress, signal) =>
            connectPublish({
              api: connectApi,
              projectDir: absProjectDir,
              saveName: deploymentName,
              config: config.configuration,
              configName: config.configurationName,
              serverUrl: credential.url,
              serverType: credential.serverType,
              existingContentId,
              existingCreatedAt,
              secrets,
              rPath: r?.rPath,
              // Don't look for a git repository above the workspace folder.
              gitSearchRoot: workspace.getWorkspaceFolder(
                Uri.file(absProjectDir),
              )?.uri.fsPath,
              positronR: positron.r,
              ensureRenv: (rPath) =>
                ensureRenvInstalled(rPath, absProjectDir, positron.r, signal),
              clientVersion,
              onProgress,
              signal,
            }),
          ...progressOptions,
          onError: (err) =>
            this.handleDeployError(
              err,
              credential,
              isRetry,
              {
                deploymentName,
                credentialName,
                configurationName,
                projectDir,
                secrets,
              },
              cancellationToken,
            ),
        });
      }
    } catch (error: unknown) {
      // Surface failures that happen while setting up the deployment (e.g.
      // fetching a Snowflake token). Do not rethrow: the message dispatch in
      // WebviewConduit does not await or catch this handler, so rethrowing
      // would only produce an unhandled rejection after the user has already
      // been shown the error.
      const msg = getSummaryStringFromError("initiateDeployment", error);
      window.showErrorMessage(`Deployment failed: ${msg}`);
      return { status: "failed", message: msg };
    } finally {
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.PUBLISH_INIT,
      });
    }
  }

  /**
   * Headless deploy entry point for agent tooling. Runs the same deployment
   * pipeline as the webview Deploy button and resolves the structured outcome.
   */
  public async deployProject(
    deploymentName: string,
    credentialName: string,
    configurationName: string,
    projectDir: string,
    // Forwarded from the agent tool's invocation so canceling the chat
    // request aborts the deploy instead of leaving it running unobserved.
    cancellationToken?: CancellationToken,
  ): Promise<DeployOutcome> {
    // Focus the sidebar on the deployment we are about to deploy (the tool has
    // already written its config + record to disk) so the user watches progress
    // on the selected target, and a failure leaves it selected with its logs.
    // The webview Deploy path manages its own selection, so we only do this on
    // the programmatic (tool) path.
    await this.selectDeployment(deploymentName, projectDir);
    return this.initiateDeployment(
      deploymentName,
      credentialName,
      configurationName,
      projectDir,
      undefined,
      false,
      cancellationToken,
    );
  }

  /**
   * Select a deployment in the Home view sidebar by name + project directory.
   * Refreshes the configuration and content-record caches first so freshly
   * created files (e.g. those just written by the deploy tool) are present
   * before the selection is pushed down to the webview. No-op if the record
   * cannot be found.
   */
  public async selectDeployment(
    deploymentName: string,
    projectDir: string,
  ): Promise<void> {
    // Both caches need refreshing: the deploy tool may have just written a
    // new deployment record AND a new configuration to disk, and the
    // webview needs the configuration in cache to render the selection
    // (not just the content record used to find it below).
    await Promise.all([
      this.state.refreshContentRecords(),
      this.state.refreshConfigurations(),
    ]);
    const contentRecord = this.state.findContentRecord(
      deploymentName,
      projectDir,
    );
    if (!contentRecord) {
      return;
    }
    const deploymentSelector: DeploymentSelector = {
      deploymentName: contentRecord.deploymentName,
      deploymentPath: contentRecord.deploymentPath,
      projectDir: contentRecord.projectDir,
    };
    this.propagateDeploymentSelection(deploymentSelector);
  }

  private onDeployMsg(msg: DeployMsg) {
    return this.initiateDeployment(
      msg.content.deploymentName,
      msg.content.credentialName,
      msg.content.configurationName,
      msg.content.projectDir,
      msg.content.secrets,
    );
  }

  /**
   * Reacts to a failed deployment. When an OAuth session could not be refreshed
   * (SessionExpiredError), prompts the user to sign in again, persists the new
   * tokens, and retries the deployment once. Other failures are already surfaced
   * by runDeployWithProgress, so this is a no-op for them.
   *
   * The initial failure is always recorded via the publish/failure event
   * injected by runDeployWithProgress before this is called, so it's visible
   * in the logs regardless of what happens here. When a retry is attempted,
   * its DeployOutcome is returned so the caller sees the final result (e.g.
   * a successful retry) instead of the initial failure.
   */
  private async handleDeployError(
    err: unknown,
    credential: Credential,
    isRetry: boolean,
    deployArgs: {
      deploymentName: string;
      credentialName: string;
      configurationName: string;
      projectDir: string;
      secrets?: Record<string, string>;
    },
    cancellationToken?: CancellationToken,
  ): Promise<DeployOutcome | void> {
    if (
      isRetry ||
      !(err instanceof SessionExpiredError) ||
      !credential.oauthClientId
    ) {
      return;
    }

    const choice = await window.showWarningMessage(
      `Your session for "${credential.name}" has expired. Sign in again to finish deploying?`,
      "Sign In",
      "Cancel",
    );
    if (choice !== "Sign In") {
      return;
    }

    try {
      const updated = await signInAgain(
        this.state.credentialsService,
        credential,
        Views.HomeView,
        !extensionSettings.verifyCertificates(),
      );
      if (!updated) {
        return;
      }
      await this.refreshCredentials();
    } catch (reauthErr) {
      window.showErrorMessage(
        reauthErr instanceof SignInAgainUnavailableError
          ? reauthErr.message
          : `Sign-in failed: ${getMessageFromError(reauthErr)}`,
      );
      return;
    }

    // Retry the deployment once with the refreshed credential.
    return this.initiateDeployment(
      deployArgs.deploymentName,
      deployArgs.credentialName,
      deployArgs.configurationName,
      deployArgs.projectDir,
      deployArgs.secrets,
      true,
      cancellationToken,
    );
  }

  private async onInitializingMsg() {
    // inform webview of the platform specific path separator
    // (path package is a node library, wrapper for browser doesn't seem to work in webview correctly)
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.SET_PATH_SEPARATOR,
      content: {
        separator: path.sep,
      },
    });

    // send back the data needed. Optimize request for initialization...
    await this.refreshAll(false, true);
    this.setInitializationContext(HomeViewInitialized.initialized);

    // initialize our context to false - user hasn't hit publish yet!
    this.setUserHasInitiatedDeploymentContext(BooleanContextValues.False);

    // On first run, we have no saved state. Trigger a save
    // so we have the state, and can notify dependent views.
    this.requestWebviewSaveSelection();

    // Listen for credential updates.
    this.disposables.push(
      this.state.onDidRefreshCredentials((_e) => {
        this.updateWebViewViewCredentials();
      }),
    );

    await this.refreshIntegrationRequests();

    // Signal the webapp that we believe the initialization refreshes
    // are finished.
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.INITIALIZING_REQUEST_COMPLETE,
    });

    // signal our initialization has completed
    if (this.initCompleteResolver) {
      this.initCompleteResolver();
    }
  }

  private setInitializationContext(context: HomeViewInitialized) {
    commands.executeCommand(
      "setContext",
      Contexts.HomeView.Initialized,
      context,
    );
  }

  private setUserHasInitiatedDeploymentContext(value: BooleanContextValues) {
    commands.executeCommand(
      "setContext",
      Contexts.HomeView.UserHasInitiatedDeployment,
      value,
    );
  }

  private async onEditConfigurationMsg(msg: EditConfigurationMsg) {
    await openFileInEditor(msg.content.configurationPath, {
      selection: msg.content.selection,
    });
  }

  private async onNavigateMsg(msg: NavigateMsg) {
    await env.openExternal(Uri.parse(msg.content.uriPath));
  }

  private async onSaveSelectionState(msg: SaveSelectionStatedMsg) {
    await this.saveSelectionState(msg.content.state);
  }

  private async updateFileList(uri: string, action: FileAction) {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error("homeView::updateFileList: No active configuration.");
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::updateFileList: Skipping - error in active configuration.",
      );
      return;
    }
    try {
      await showProgress("Updating File List", Views.HomeView, async () => {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        await updateFileListInConfig(
          activeConfig.configurationName,
          `/${uri}`,
          action,
          activeConfig.projectDir,
          root,
        );
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "homeView::updateFileList",
        error,
      );
      window.showErrorMessage(`Failed to update config file. ${summary}`);
      return;
    }
  }

  private onPublishStart() {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.PUBLISH_START,
    });
    // Set this context and now the Posit Publishing Log view will be visible.
    this.setUserHasInitiatedDeploymentContext(BooleanContextValues.True);
  }

  private onPublishSuccess() {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.PUBLISH_FINISH_SUCCESS,
    });
  }

  private onPublishFailure(msg: EventStreamMessage) {
    this.onPublishFailureMessage(msg.data.message ?? "");
  }

  private onPublishFailureMessage(message: string) {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.PUBLISH_FINISH_FAILURE,
      content: {
        data: { message },
      },
    });
  }

  private async refreshCredentials() {
    await this.state.refreshCredentials();
  }

  private async refreshActiveConfig(cfg?: Configuration | ConfigurationError) {
    if (!cfg) {
      cfg = await this.state.getSelectedConfiguration();
    }

    this.sendRefreshedFilesLists();
    this.updateServerEnvironment();
    this.refreshPythonPackages();
    this.refreshRPackages();
    this.refreshIntegrationRequests();
    this.refreshConnectServerSettings();

    this.configWatchers?.dispose();
    if (cfg && isConfigurationError(cfg)) {
      return;
    }
    this.configWatchers = new ConfigWatcherManager(cfg);

    this.configWatchers.configFile?.onDidChange(() => {
      this.debounceSendRefreshedFilesLists();
      this.updateServerEnvironment();
      this.refreshIntegrationRequests();
    }, this);

    this.configWatchers.pythonPackageFile?.onDidCreate(
      this.debounceRefreshPythonPackages,
      this,
    );
    this.configWatchers.pythonPackageFile?.onDidChange(
      this.debounceRefreshPythonPackages,
      this,
    );
    this.configWatchers.pythonPackageFile?.onDidDelete(
      this.debounceRefreshPythonPackages,
      this,
    );

    this.configWatchers.rPackageFile?.onDidCreate(
      this.debounceRefreshRPackages,
      this,
    );
    this.configWatchers.rPackageFile?.onDidChange(
      this.debounceRefreshRPackages,
      this,
    );
    this.configWatchers.rPackageFile?.onDidDelete(
      this.debounceRefreshRPackages,
      this,
    );
  }

  private async refreshActiveContentRecord(
    contentRecord?: ContentRecord | PreContentRecord,
  ) {
    if (!contentRecord) {
      contentRecord = await this.state.getSelectedContentRecord();
    }
    this.contentRecordWatchers?.dispose();

    this.contentRecordWatchers = new ContentRecordWatcherManager(contentRecord);

    this.contentRecordWatchers.contentRecord?.onDidChange(
      this.updateServerEnvironment,
      this,
    );
  }

  private updateWebViewViewContentRecords(
    deploymentSelector?: DeploymentSelector | null,
  ) {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.REFRESH_CONTENTRECORD_DATA,
      content: {
        contentRecords: this.state.contentRecords,
        deploymentSelected: deploymentSelector,
      },
    });
  }

  private updateWebViewViewConfigurations() {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.REFRESH_CONFIG_DATA,
      content: {
        configurations: this.state.validConfigs,
        configurationsInError: this.state.configsInError,
      },
    });
  }

  private updateWebViewViewCredentials() {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.REFRESH_CREDENTIAL_DATA,
      content: {
        credentials: this.state.credentials,
      },
    });
  }

  private requestWebviewSaveSelection() {
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.SAVE_SELECTION,
    });
  }

  private async saveSelectionState(
    state: DeploymentSelector | null,
  ): Promise<void> {
    if (!state) {
      // NOTE: Didn't make these fields optional because of the burden of
      // type checking before use
      await this.state.updateSelection({
        deploymentName: "",
        deploymentPath: "",
        projectDir: "",
        version: "v1",
      });
    } else {
      await this.state.updateSelection({
        ...state,
        version: "v1",
      });
    }
    this.refreshActiveContentRecord();
    this.refreshActiveConfig();
  }

  public debounceRefreshPythonPackages = debounce(
    this.refreshPythonPackages,
    DebounceDelaysMS.refreshPythonPackages,
  );

  private async refreshPythonPackages() {
    const activeConfiguration = await this.state.getSelectedConfiguration();
    let pythonProject = true;
    let packages: string[] = [];
    let packageFile: string | undefined;
    let packageMgr: string | undefined;

    if (activeConfiguration && !isConfigurationError(activeConfiguration)) {
      const pythonSection = activeConfiguration.configuration.python;
      if (!pythonSection) {
        pythonProject = false;
      } else {
        packageMgr = pythonSection.packageManager;

        // Use the config's packageFile if set, otherwise fall back to
        // "requirements.txt". The config value can be "" when interpreter
        // defaults were computed before the file existed, so we must
        // resolve it before both reading the file and reporting to the UI.
        const resolvedPackageFile =
          pythonSection.packageFile || "requirements.txt";
        packageFile = resolvedPackageFile;
        const root = workspaces.path();
        if (!root) {
          return;
        }
        const projectDir = path.join(root, activeConfiguration.projectDir);

        try {
          packages = await showProgress(
            "Refreshing Python Packages",
            Views.HomeView,
            async () => {
              return await getPythonPackages(projectDir, resolvedPackageFile);
            },
          );
        } catch (err: unknown) {
          if (
            err instanceof Error &&
            err.message.startsWith("Requirements file not found")
          ) {
            // Requirements file not found; show the welcome view.
            packageFile = undefined;
          } else {
            // Unexpected I/O error (permission denied, disk failure, etc.)
            const summary = err instanceof Error ? err.message : String(err);
            window.showErrorMessage(
              `Failed to read Python packages: ${summary}`,
            );
            packageFile = undefined;
          }
        }
      }
    }
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.UPDATE_PYTHON_PACKAGES,
      content: {
        pythonProject,
        file: packageFile,
        manager: packageMgr,
        packages,
      },
    });
  }

  public debounceRefreshRPackages = debounce(
    this.refreshRPackages,
    DebounceDelaysMS.refreshRPackages,
  );

  private async refreshIntegrationRequests(credentialName?: string) {
    if (!credentialName) {
      const activeContentRecord = await this.state.getSelectedContentRecord();
      if (activeContentRecord === undefined) {
        this.webviewConduit.sendMsg({
          kind: HostToWebviewMessageType.REFRESH_INTEGRATION_REQUESTS,
          content: {
            integrationRequests: [],
          },
        });
        return;
      }
      const credential =
        this.state.findCredentialForContentRecord(activeContentRecord);
      credentialName = credential?.name;
    }

    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig && !isConfigurationError(activeConfig)) {
      try {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        const integrationRequests = await listIntegrationRequests(
          activeConfig.configurationName,
          activeConfig.projectDir,
          root,
        );

        const credential = credentialName
          ? this.state.findCredential(credentialName)
          : undefined;
        let integrations: Integration[] = [];
        if (
          credential?.url &&
          (credential?.apiKey || (credential?.token && credential?.privateKey))
        ) {
          const connectApi = new ConnectAPI(
            await connectAPIOptionsFromCredential(
              this.state.credentialsService,
              credential,
              {
                rejectUnauthorized: extensionSettings.verifyCertificates(),
              },
            ),
          );
          const response = await connectApi.getIntegrations();
          integrations = response.data ?? [];
        }
        const requests = integrationRequests.map((ir) => {
          const matchingIntegration = integrations.find(
            (integration) => integration.guid === ir.guid,
          );
          return {
            ...ir,
            displayName: matchingIntegration?.name,
            displayDescription: matchingIntegration?.description,
          };
        });

        this.webviewConduit.sendMsg({
          kind: HostToWebviewMessageType.REFRESH_INTEGRATION_REQUESTS,
          content: {
            integrationRequests: requests,
          },
        });
      } catch (_: unknown) {
        console.error(
          `Failed to fetch integration requests for [${credentialName}]`,
        );
        this.webviewConduit.sendMsg({
          kind: HostToWebviewMessageType.REFRESH_INTEGRATION_REQUESTS,
          content: {
            integrationRequests: [],
          },
        });
      }
    }
  }

  private async refreshRPackages() {
    const activeConfiguration = await this.state.getSelectedConfiguration();
    let rProject = true;
    let packages: RPackage[] = [];
    let packageFile: string | undefined;
    let packageMgr: string | undefined;
    let rVersionConfig: RVersionConfig | undefined;

    if (activeConfiguration && !isConfigurationError(activeConfiguration)) {
      const rSection = activeConfiguration.configuration.r;
      if (!rSection) {
        rProject = false;
      } else {
        packageMgr = rSection.packageManager;

        // Use the config's packageFile if set, otherwise fall back to
        // "renv.lock". The config value can be "" when interpreter
        // defaults were computed before the file existed.
        const resolvedPackageFile = rSection.packageFile || "renv.lock";
        packageFile = resolvedPackageFile;
        const root = workspaces.path();
        if (!root) {
          return;
        }
        const projectDir = path.join(root, activeConfiguration.projectDir);

        try {
          const response = await showProgress(
            "Refreshing R Packages",
            Views.HomeView,
            async () => {
              return await getRPackages(projectDir, resolvedPackageFile);
            },
          );

          packages = [];
          Object.keys(response.packages).forEach((key: string) => {
            const pkg = response.packages[key];
            if (pkg) {
              packages.push(pkg);
            }
          });
          rVersionConfig = response.r;
        } catch (err: unknown) {
          if (
            err instanceof Error &&
            err.message.startsWith("Lockfile not found")
          ) {
            // Lockfile not found; show the welcome view.
            packageFile = undefined;
          } else {
            // Unexpected error (invalid JSON, permission denied, etc.)
            const summary = err instanceof Error ? err.message : String(err);
            window.showErrorMessage(`Failed to read R packages: ${summary}`);
            packageFile = undefined;
          }
        }
      }
    }
    this.webviewConduit.sendMsg({
      kind: HostToWebviewMessageType.UPDATE_R_PACKAGES,
      content: {
        rProject,
        file: packageFile,
        manager: packageMgr,
        rVersion: rVersionConfig?.version,
        packages,
      },
    });
  }

  private async refreshConnectServerSettings() {
    const clearServerSettings = () => {
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.REFRESH_SERVER_SETTINGS,
        content: {
          serverSettings: undefined,
        },
      });
    };

    const activeContentRecord = await this.state.getSelectedContentRecord();
    if (activeContentRecord === undefined) {
      clearServerSettings();
      return;
    }

    const serverType = activeContentRecord.serverType || ServerType.CONNECT;
    const productType = getProductType(serverType);
    if (!isConnectProduct(productType)) {
      clearServerSettings();
      return;
    }

    const credential =
      this.state.findCredentialForContentRecord(activeContentRecord);
    if (credential === undefined) {
      clearServerSettings();
      return;
    }

    try {
      const connectApi = new ConnectAPI(
        await connectAPIOptionsFromCredential(
          this.state.credentialsService,
          credential,
          {
            rejectUnauthorized: extensionSettings.verifyCertificates(),
          },
        ),
      );
      const allSettings = await connectApi.getSettings();

      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.REFRESH_SERVER_SETTINGS,
        content: {
          serverSettings: allSettings.general,
        },
      });
    } catch (_: unknown) {
      clearServerSettings();
    }
  }

  private async onRelativeOpenVSCode(msg: VSCodeOpenRelativeMsg) {
    if (this.root === undefined) {
      return;
    }
    const activeContentRecord = await this.state.getSelectedContentRecord();
    if (!activeContentRecord) {
      return;
    }

    const fileUri = Uri.joinPath(
      this.root.uri,
      activeContentRecord.projectDir,
      msg.content.relativePath,
    );
    await commands.executeCommand("vscode.open", fileUri);
  }

  private async onScanForPythonPackageRequirements() {
    if (this.root === undefined) {
      // We shouldn't get here if there's no workspace folder open.
      return;
    }
    const activeConfiguration = await this.state.getSelectedConfiguration();
    if (
      activeConfiguration === undefined ||
      isConfigurationError(activeConfiguration)
    ) {
      // Cannot scan if there is no active configuration.
      return;
    }

    // Project is not configured for Python so cannot scan
    // Scan button is not visible when this is the case
    if (!activeConfiguration.configuration.python) {
      return;
    }

    const relPathPackageFile =
      activeConfiguration.configuration.python.packageFile ||
      "requirements.txt";

    const fileUri = Uri.joinPath(
      this.root.uri,
      activeConfiguration.projectDir,
      relPathPackageFile,
    );

    if (await fileExists(fileUri)) {
      const ok = await confirmOverwrite(
        `Are you sure you want to overwrite your existing ${relPathPackageFile} file?`,
      );
      if (!ok) {
        return;
      }
    }

    try {
      const data = await showProgress(
        "Refreshing Python Requirements File",
        Views.HomeView,
        async () => {
          const python = await getPythonInterpreterPath();
          const pythonPath = python?.pythonPath ?? "python3";
          const projectDir = path.join(
            this.root!.uri.fsPath,
            activeConfiguration.projectDir,
          );
          const result = await scanPythonDependencies(
            projectDir,
            pythonPath,
            relPathPackageFile,
          );
          // Deployment requires the package file to be in the file list.
          await includeFileInConfig(
            activeConfiguration.configurationName,
            `/${relPathPackageFile}`,
            activeConfiguration.projectDir,
            this.root!.uri.fsPath,
          );
          return result;
        },
      );

      await commands.executeCommand("vscode.open", fileUri);

      // Best-effort refresh so a transient UI error doesn't mask
      // a successful scan. File watchers will retry on their own.
      await Promise.allSettled([
        this.refreshPythonPackages(),
        this.sendRefreshedFilesLists(),
      ]);

      if (data.incomplete.length > 0) {
        const importList = data.incomplete.join(", ");
        const msg = `Could not find installed packages for some imports using ${data.python}. Install the required packages, or select a different interpreter, and try scanning again. Imports: ${importList}`;
        window.showWarningMessage(msg);
      }
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "homeView::onScanForPythonPackageRequirements",
        error,
      );
      window.showInformationMessage(summary);
    }
  }

  private async onScanForRPackageRequirements() {
    if (this.root === undefined) {
      // We shouldn't get here if there's no workspace folder open.
      return;
    }
    const activeConfiguration = await this.state.getSelectedConfiguration();
    if (
      activeConfiguration === undefined ||
      isConfigurationError(activeConfiguration)
    ) {
      // Cannot scan if there is no active configuration.
      return;
    }

    // Project is not configured for R so cannot scan.
    // "Set up renv" button is not visible when this is the case.
    if (!activeConfiguration.configuration.r) {
      return;
    }

    const relPathPackageFile = activeConfiguration.configuration.r.packageFile;
    const projectDir = path.join(
      this.root.uri.fsPath,
      activeConfiguration.projectDir,
    );

    const fileUri = Uri.joinPath(
      this.root.uri,
      activeConfiguration.projectDir,
      relPathPackageFile,
    );

    if (await fileExists(fileUri)) {
      const ok = await confirmOverwrite(
        `Are you sure you want to overwrite your existing ${relPathPackageFile} file?`,
      );
      if (!ok) {
        return;
      }
    }

    try {
      const r = await getRInterpreterPath();
      const rPath = r?.rPath || "R";

      // Collect IDE-controlled repo settings
      const positron = getPositronRepoSettings();

      // Before showProgress, so the install prompt and its own progress
      // notification don't appear under an idle "Creating" notification.
      await ensureRenvInstalled(rPath, projectDir, positron?.r);

      await showProgress(
        "Creating R Requirements File",
        Views.HomeView,
        async () => {
          await scanRPackages(
            projectDir,
            rPath,
            relPathPackageFile,
            positron?.r,
          );
          // Deployment requires the package file to be in the file list.
          await includeFileInConfig(
            activeConfiguration.configurationName,
            `/${relPathPackageFile}`,
            activeConfiguration.projectDir,
            this.root!.uri.fsPath,
          );
        },
      );
      await commands.executeCommand("vscode.open", fileUri);

      // Best-effort refresh so a transient UI error doesn't mask
      // a successful scan. File watchers will retry on their own.
      await Promise.allSettled([
        this.refreshRPackages(),
        this.sendRefreshedFilesLists(),
      ]);
    } catch (error: unknown) {
      if (error instanceof RenvInstallDeclinedError) {
        return;
      }
      const summary = getSummaryStringFromError(
        "homeView::onScanForRPackageRequirements",
        error,
      );
      window.showInformationMessage(summary);
    }
  }

  private propagateDeploymentSelection(
    deploymentSelector: DeploymentSelector | null,
  ) {
    // We have to break our protocol and go ahead and write this into storage,
    // in case this multi-stepper is actually running ahead of the webview
    // being brought up.
    this.saveSelectionState(deploymentSelector);
    // Now push down into the webview
    this.updateWebViewViewCredentials();
    this.updateWebViewViewConfigurations();
    this.updateWebViewViewContentRecords(deploymentSelector);
    // And have the webview save what it has selected.
    this.requestWebviewSaveSelection();
  }

  private async showSelectOrCreateConfigForDeployment(): Promise<
    DeploymentSelector | undefined
  > {
    const targetContentRecord = await this.state.getSelectedContentRecord();
    if (targetContentRecord === undefined) {
      console.error(
        "homeView::showSelectConfigForDeployment: No target deployment.",
      );
      return undefined;
    }
    try {
      // disable our home view, we are initiating a multi-step sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.SHOW_DISABLE_OVERLAY,
      });
      const config = await selectNewOrExistingConfig(
        targetContentRecord,
        Views.HomeView,
        await this.state.getSelectedConfiguration(),
      );
      if (config) {
        await showProgress("Updating Config", Views.HomeView, async () => {
          const root = workspaces.path();
          if (!root) {
            return;
          }
          await patchDeploymentRecord(
            targetContentRecord.deploymentName,
            targetContentRecord.projectDir,
            root,
            {
              configName: config.configurationName,
            },
          );
        });

        // now select the new, updated or existing deployment
        const deploymentSelector: DeploymentSelector = {
          deploymentPath: targetContentRecord.deploymentPath,
          deploymentName: targetContentRecord.deploymentName,
          projectDir: targetContentRecord.projectDir,
        };
        this.propagateDeploymentSelection(deploymentSelector);

        const credential =
          this.state.findCredentialForContentRecord(targetContentRecord);

        if (
          !targetContentRecord.deploymentName ||
          !credential ||
          !config.configurationName ||
          !targetContentRecord.projectDir
        ) {
          // display an error.
          return undefined;
        }
        return {
          deploymentName: targetContentRecord.deploymentName,
          deploymentPath: targetContentRecord.deploymentPath,
          projectDir: targetContentRecord.projectDir,
        };
      }
      return undefined;
    } finally {
      // enable our home view, we are done with our sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.HIDE_DISABLE_OVERLAY,
      });
    }
  }

  public async showNewDeploymentMultiStep(
    viewId: string,
    projectDir?: string,
    entryPointFile?: string,
    existingConfig?: Configuration,
  ): Promise<PublishProcessParams | undefined> {
    // We need the initial queries to finish, before we can
    // use them (contentRecords, credentials and configs)
    await this.initComplete;
    try {
      // disable our home view, we are initiating a multi-step sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.SHOW_DISABLE_OVERLAY,
      });
      const deploymentObjects = await newDeployment(
        viewId,
        this.state.credentialsService,
        projectDir,
        entryPointFile,
        existingConfig,
      );
      const { contentRecord, configuration, credential } = deploymentObjects;
      // a new deployment is considered successful, only if all objects below are present
      // there can be cases when one object is present (i.e credential) but not others
      // but that is still not considered a total success for creating a new deployment
      if (contentRecord && configuration && credential) {
        // add out new objects into our collections possibly ahead (we don't know) of
        // the file refresh activity (for contentRecord and config)
        // and the credential refresh that we will kick off
        //
        // Doing this as an alternative to forcing a full refresh
        // of all three APIs prior to updating the UX, which would
        // be seen as a visible delay (we'd have to have a progress indicator).
        let refreshCredentials = false;
        if (
          !this.state.findContentRecord(
            contentRecord.deploymentName,
            contentRecord.projectDir,
          )
        ) {
          this.state.contentRecords.push(contentRecord);
        }
        if (
          !this.state.findValidConfig(
            configuration.configurationName,
            configuration.projectDir,
          )
        ) {
          this.state.configurations.push(configuration);
        }
        if (!this.state.findCredential(credential.name)) {
          this.state.credentials.push(credential);
          refreshCredentials = true;
        }
        const deploymentSelector: DeploymentSelector = {
          deploymentPath: contentRecord.deploymentPath,
          deploymentName: contentRecord.deploymentName,
          projectDir: contentRecord.projectDir,
        };

        this.propagateDeploymentSelection(deploymentSelector);
        // Credentials aren't auto-refreshed, so we have to trigger it ourselves.
        if (refreshCredentials) {
          this.refreshCredentials();
        }
        return {
          deploymentName: contentRecord.deploymentName,
          deploymentPath: contentRecord.deploymentPath,
          projectDir: contentRecord.projectDir,
          credentialName: credential.name,
          configurationName: configuration.configurationName,
        };
      } else {
        // refresh the credential list in the case when creating a new deployment failed
        // but creating a new credential succeeded
        if (credential && !this.state.findCredential(credential.name)) {
          this.state.credentials.push(credential);
          this.refreshCredentials();
        }
      }
      return undefined;
    } finally {
      // enable our home view, we are done with the multi-step sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.HIDE_DISABLE_OVERLAY,
      });
    }
  }

  private inputSecretName = async (
    environment: EnvironmentConfig | undefined,
  ) => {
    const existingKeys = new Set();
    if (environment) {
      for (const secret in environment) {
        existingKeys.add(secret);
      }
    }

    return await window.showInputBox({
      title: "Add a Secret",
      prompt: "Enter the name of the secret.",
      ignoreFocusOut: true,
      validateInput: (value: string) => {
        if (value.length === 0) {
          return "Secret names cannot be empty.";
        }
        if (existingKeys.has(value)) {
          return "There is already an environment variable with this name. Secrets and environment variable names must be unique.";
        }
        return;
      },
    });
  };

  public addSecret = async () => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error("homeView::addSecret: No active configuration.");
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::addSecret: Unable to add secret into a configuration with error.",
      );
      return;
    }

    const name = await this.inputSecretName(
      activeConfig.configuration.environment,
    );
    if (name === undefined) {
      // Canceled by the user
      return;
    }

    try {
      await showProgress("Adding Secret", Views.HomeView, async () => {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        await addSecretToConfig(
          activeConfig.configurationName,
          name,
          activeConfig.projectDir,
          root,
        );
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError("addSecret", error);
      window.showInformationMessage(
        `Failed to add secret to configuration. ${summary}`,
      );
    }
  };

  public removeSecret = async (context: { name: string }) => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error("homeView::removeSecret: No active configuration.");
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::removeSecret: Unable to remove secret from a configuration with error.",
      );
      return;
    }

    try {
      await showProgress("Removing Secret", Views.HomeView, async () => {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        await removeSecretFromConfig(
          activeConfig.configurationName,
          context.name,
          activeConfig.projectDir,
          root,
        );
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError("removeSecret", error);
      window.showInformationMessage(
        `Failed to remove secret from configuration. ${summary}`,
      );
    }
  };

  public addIntegrationRequest = async () => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error("homeView::addIntegration: No active configuration.");
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::addIntegration: Unable to add integration into a configuration with error.",
      );
      return;
    }

    const root = workspaces.path();
    if (!root) {
      return;
    }

    const contentRecord = await this.state.getSelectedContentRecord();
    if (contentRecord === undefined) {
      console.error("homeView::addIntegration: No active content record.");
      return;
    }
    const credential = this.state.findCredentialForContentRecord(contentRecord);
    if (credential === undefined) {
      window.showErrorMessage(
        "No valid credential found for the current deployment server.",
      );
      return;
    }

    let integration: Integration | undefined;
    let integrations: Integration[] = [];
    try {
      await showProgress(
        "Retrieving Integrations from deployment server",
        Views.HomeView,
        async () => {
          const connectApi = new ConnectAPI(
            await connectAPIOptionsFromCredential(
              this.state.credentialsService,
              credential,
              {
                rejectUnauthorized: extensionSettings.verifyCertificates(),
              },
            ),
          );
          const response = await connectApi.getIntegrations();
          integrations = response.data;
        },
      );
      integration = await this.showIntegrationQuickPick(integrations);
    } catch (error: unknown) {
      console.error("Error fetching integrations:", error);
      window.showErrorMessage(
        "Failed to fetch available integrations. Please try again later.",
      );
      return;
    }

    if (integration === undefined) {
      // Canceled by the user
      return;
    }

    try {
      await showProgress(
        "Adding Integration Request",
        Views.HomeView,
        async () => {
          await addIntegrationRequest(
            activeConfig.configurationName,
            activeConfig.projectDir,
            root,
            {
              guid: integration.guid,
            },
          );
        },
      );

      // Refresh integration requests to show the newly added one in the UI
      await this.refreshIntegrationRequests(credential.name);
    } catch (error: unknown) {
      console.error("Failed to add integration request:", error);
      window.showInformationMessage(
        `Failed to add integration request to configuration. ${error}`,
      );
    }
  };

  public deleteIntegrationRequest = async (context: {
    request: IntegrationRequest;
  }) => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error(
        "homeView::deleteIntegrationRequest: No active configuration.",
      );
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::deleteIntegrationRequest: Unable to delete integration request from a configuration with error.",
      );
      return;
    }

    const root = workspaces.path();
    if (!root) {
      return;
    }

    try {
      await showProgress(
        "Removing Integration Request",
        Views.HomeView,
        async () => {
          await removeIntegrationRequest(
            activeConfig.configurationName,
            activeConfig.projectDir,
            root,
            {
              guid: context.request.guid,
            },
          );
        },
      );

      await this.refreshIntegrationRequests();
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "removeIntegrationRequest",
        error,
      );
      window.showInformationMessage(
        `Failed to remove integration request from configuration. ${summary}`,
      );
    }
  };

  public clearAllIntegrationRequests = async () => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig === undefined) {
      console.error(
        "homeView::clearAllIntegrationRequests: No active configuration.",
      );
      return;
    }
    if (isConfigurationError(activeConfig)) {
      console.error(
        "homeView::clearAllIntegrationRequests: Unable to delete integration request from a configuration with error.",
      );
      return;
    }

    const root = workspaces.path();
    if (!root) {
      return;
    }

    try {
      await showProgress(
        "Clearing Integration Requests",
        Views.HomeView,
        async () => {
          const reqs = await listIntegrationRequests(
            activeConfig.configurationName,
            activeConfig.projectDir,
            root,
          );
          for (const ir of reqs) {
            await removeIntegrationRequest(
              activeConfig.configurationName,
              activeConfig.projectDir,
              root,
              {
                guid: ir.guid,
              },
            );
          }
        },
      );
      await this.refreshIntegrationRequests();
    } catch (error: unknown) {
      console.error("Failed to clear all integration requests:", error);
      window.showInformationMessage(
        `Failed to clear all integration requests. ${error}`,
      );
    }
  };

  private async showNewCredential() {
    return await commands.executeCommand(Commands.HomeView.AddCredential);
  }

  private async showNewCredentialForDeployment() {
    const contentRecord = await this.state.getSelectedContentRecord();
    if (!contentRecord) {
      return;
    }

    return await commands.executeCommand(
      Commands.HomeView.AddCredential,
      contentRecord.serverUrl,
    );
  }

  /**
   * Add credential.
   *
   * Prompt the user for credential information. Then create or update the credential. Afterwards, refresh the provider.
   *
   * Once the server url is provided, the user is prompted with the url hostname as the default server name.
   *
   * Returns the outcome (added or canceled) so agent tooling can wait for the
   * user to finish before deciding whether to continue a pending deployment.
   */
  public addCredential = async (
    startingServerUrl?: string,
    startingServerType?: ServerType,
    authMethodHint?: AuthMethodHint,
    // Only true for the addCredential agent tool, which already confirmed
    // the URL with the user before calling in. Human entry points (the "+"
    // button, "Add credential for this deployment") must still see the
    // editable URL prompt even when they pass a pre-fill hint.
    trustServerUrl = false,
  ): Promise<AddCredentialOutcome> => {
    try {
      const credential = await newCredential(
        Views.HomeView,
        createNewCredentialLabel,
        this.state.credentialsService,
        startingServerUrl,
        undefined,
        startingServerType,
        authMethodHint,
        trustServerUrl,
      );
      if (!credential) {
        return { status: "canceled" };
      }
      await this.refreshCredentials();
      return {
        status: "added",
        credentialName: credential.name,
        credentialGuid: credential.guid,
      };
    } catch (error) {
      if (error instanceof UnavailablePlatformError) {
        return { status: "unavailable", reason: error.message };
      }
      /* the user dismissed this flow, do nothing more */
      return { status: "canceled" };
    }
  };

  /**
   * Deletes the supplied Credential
   */
  public deleteCredential = async (context: {
    credentialGUID: string;
    credentialName: string;
  }) => {
    const ok = await confirmDelete(
      `Are you sure you want to delete the credential '${context.credentialName}'?`,
    );
    if (!ok) {
      return;
    }
    try {
      await this.state.credentialsService.delete(GUID(context.credentialGUID));
      window.setStatusBarMessage(
        `Credential for ${context.credentialName} has been erased from our memory!`,
      );
    } catch (error: unknown) {
      const summary = getSummaryStringFromError("credential::delete", error);
      window.showInformationMessage(summary);
    }
    this.refreshCredentials();
  };

  public async deleteDeployment() {
    const contentRecord = await this.state.getSelectedContentRecord();
    if (!contentRecord) {
      return;
    }
    const name = contentRecord.deploymentName;
    // Pre-deployment records may not have content on the server yet.
    const contentId = contentRecord.id;

    let credential: Credential | undefined;
    if (contentId) {
      credential = this.state.findCredentialForContentRecord(contentRecord);
      if (!credential) {
        window.showErrorMessage(
          `Unable to delete deployment '${name}': no credential found for ${contentRecord.serverUrl}. Add a credential for this server and try again.`,
        );
        return;
      }
    }

    const configName = contentRecord.configurationName;
    const configFile = `${configName}.toml`;
    // A configuration can be referenced by more than one deployment record
    // (e.g. via "Select Active Configuration For Deployment"). Only delete it
    // when no other record in the project still uses it.
    const otherRecordsUsingConfig = this.state.contentRecords.filter(
      (r) =>
        r.projectDir === contentRecord.projectDir &&
        r.configurationName === configName &&
        r.deploymentPath !== contentRecord.deploymentPath,
    );
    let configPath: string | undefined;
    const root = workspaces.path();
    if (root && otherRecordsUsingConfig.length === 0) {
      const resolved = workspaces.resolveWithinWorkspace(
        root,
        contentRecord.projectDir,
      );
      if (resolved.ok) {
        const candidate = getConfigPath(resolved.absPath, configName);
        // configuration_name comes from the (untrusted) deployment record;
        // only delete a file that sits directly in the config directory.
        const inConfigDir =
          path.dirname(candidate) === getConfigDir(resolved.absPath);
        if (inConfigDir && fs.existsSync(candidate)) {
          configPath = candidate;
        }
      }
    }

    // The native modal is narrow, so keep the detail short: no host names,
    // file names, or bullet lists.
    const targets = contentId
      ? ["the content on the server", "its deployment record"]
      : ["its deployment record"];
    if (configPath) {
      targets.push("its configuration file");
    }
    const joined = new Intl.ListFormat("en", { type: "conjunction" }).format(
      targets,
    );
    let detail = `This permanently deletes ${joined}.`;
    if (otherRecordsUsingConfig.length > 0) {
      detail +=
        " Its configuration file is kept because another deployment uses it.";
    }
    const ok = await confirmDelete(`Delete deployment '${name}'?`, detail);
    if (!ok) {
      return;
    }

    if (contentId && credential) {
      try {
        await this.deleteContentOnServer(credential, contentId);
      } catch (error: unknown) {
        // Content that is already gone from the server is fine; proceed to
        // remove the local record.
        if (!(axios.isAxiosError(error) && error.response?.status === 404)) {
          const summary = getSummaryStringFromError(
            "deployment::delete",
            error,
          );
          window.showErrorMessage(
            `Unable to delete deployment '${name}' from the server: ${summary}`,
          );
          return;
        }
      }
    }

    try {
      await fs.promises.rm(contentRecord.deploymentPath, { force: true });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError("deployment::delete", error);
      window.showErrorMessage(
        `Unable to remove the local deployment record for '${name}': ${summary}`,
      );
      return;
    }

    if (configPath) {
      try {
        await fs.promises.rm(configPath, { force: true });
      } catch (error: unknown) {
        const summary = getSummaryStringFromError("deployment::delete", error);
        window.showErrorMessage(
          `Deployment '${name}' was deleted, but the configuration file '${configFile}' could not be removed: ${summary}`,
        );
      }
    }

    await this.saveSelectionState(null);
    await this.state.refreshContentRecords();
    await this.state.refreshConfigurations();
    this.updateWebViewViewConfigurations();
    this.updateWebViewViewContentRecords(null);
    window.setStatusBarMessage(`Deployment '${name}' has been deleted.`, 5000);
  }

  private async deleteContentOnServer(
    credential: Credential,
    contentId: string,
  ) {
    if (credential.serverType === ServerType.CONNECT_CLOUD) {
      const cloudApi = new ConnectCloudAPI({
        apiBaseUrl: cloudEnvironmentBaseUrls[CONNECT_CLOUD_ENVIRONMENT],
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        environment: CONNECT_CLOUD_ENVIRONMENT,
        onTokenRefresh: async (tokens) => {
          credential.accessToken = tokens.access_token;
          credential.refreshToken = tokens.refresh_token;
          await storeCredential(this.context.secrets, credential);
        },
        userAgent: getUserAgent(),
      });
      await cloudApi.deleteContent(ContentID(contentId));
      return;
    }
    const connectApi = new ConnectAPI(
      await connectAPIOptionsFromCredential(
        this.state.credentialsService,
        credential,
        {
          rejectUnauthorized: extensionSettings.verifyCertificates(),
        },
      ),
    );
    await connectApi.deleteContent(ConnectContentID(contentId));
  }

  private showPublishingLog() {
    return commands.executeCommand(Commands.Logs.Focus);
  }

  private async showIntegrationQuickPick(
    integrations: Integration[],
  ): Promise<Integration | undefined> {
    const integrationQuickPickList: IntegrationQuickPick[] = integrations.map(
      (integration) => {
        return {
          label: integration.name,
          description: integration.description,
          integration,
        } as IntegrationQuickPick;
      },
    );

    const toDispose: Disposable[] = [];
    const result = await new Promise<IntegrationQuickPick | undefined>(
      (resolve) => {
        const quickPick = window.createQuickPick<IntegrationQuickPick>();
        this.disposables.push(quickPick);

        quickPick.items = integrationQuickPickList;
        quickPick.title = "Select Integration";
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        quickPick.show();

        quickPick.onDidAccept(
          () => {
            quickPick.hide();
            if (quickPick.selectedItems.length > 0) {
              return resolve(quickPick.selectedItems[0]);
            }
            resolve(undefined);
          },
          undefined,
          toDispose,
        );
        quickPick.onDidHide(() => resolve(undefined), undefined, toDispose);
      },
    ).finally(() => Disposable.from(...toDispose).dispose());
    return result?.integration;
  }

  private async showDeploymentQuickPick(
    contentRecordsSubset?: AllContentRecordTypes[],
    projectDir?: string,
    entrypointName?: string,
    existingConfig?: Configuration,
  ): Promise<PublishProcessParams | undefined> {
    try {
      // disable our home view, we are initiating a multi-step sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.SHOW_DISABLE_OVERLAY,
      });

      // We need the latest lists. No choice but to refresh everything
      // once again.
      await this.refreshAll(true, true);

      // Create quick pick list from current contentRecords, credentials and configs
      let deploymentQuickPickList: DeploymentQuickPick[] = [];
      const lastContentRecord = await this.state.getSelectedContentRecord();
      const lastContentRecordName = lastContentRecord?.deploymentName;
      const lastContentRecordProjectDir = projectDir
        ? projectDir
        : lastContentRecord?.projectDir;
      const lastConfigName = lastContentRecord?.configurationName;
      const createNewDeploymentLabel = "Create a New Deployment";

      const includedContentRecords = contentRecordsSubset
        ? contentRecordsSubset
        : this.state.contentRecords;

      // Display New Deployment at beginning
      deploymentQuickPickList.push({
        label: "New",
        kind: QuickPickItemKind.Separator,
      });
      deploymentQuickPickList.push({
        iconPath: new ThemeIcon("plus"),
        label: createNewDeploymentLabel,
        detail: includedContentRecords.length
          ? "(or pick one of the existing deployments below)"
          : undefined,
        lastMatch: includedContentRecords.length ? false : true,
      });

      // Then we display the existing deployments
      if (includedContentRecords.length) {
        deploymentQuickPickList.push({
          label: "Existing",
          kind: QuickPickItemKind.Separator,
        });
      }
      const existingDeploymentQuickPickList: DeploymentQuickPick[] = [];
      includedContentRecords.forEach((contentRecord) => {
        if (
          isContentRecordError(contentRecord) ||
          (isPreContentRecord(contentRecord) &&
            !isPreContentRecordWithConfig(contentRecord))
        ) {
          // we won't include these for now. Perhaps in the future, we can show them
          // as disabled.
          return;
        }

        let config: Configuration | ConfigurationError | undefined;
        if (contentRecord.configurationName) {
          config = this.state.findValidConfig(
            contentRecord.configurationName,
            contentRecord.projectDir,
          );
          if (!config) {
            config = this.state.findConfigInError(
              contentRecord.configurationName,
              contentRecord.projectDir,
            );
          }
        }

        const credential =
          this.state.findCredentialForContentRecord(contentRecord);

        const result = calculateTitle(contentRecord, config);
        const title = result.title;
        let problem = result.problem;

        let configName = config?.configurationName;
        if (!configName) {
          configName = contentRecord.configurationName
            ? `Missing Configuration ${contentRecord.configurationName}`
            : `ERROR: No Config Entry in Deployment record - ${contentRecord.deploymentName}`;
          problem = true;
        }

        const details = [];
        if (credential?.name) {
          details.push(credential.name);
        } else {
          const serverType = contentRecord.serverType || ServerType.CONNECT;
          const productType = getProductType(serverType);
          let message = "Missing Credential";
          if (isConnectCloudProduct(productType)) {
            message += ` for ${ProductName.CONNECT_CLOUD}`;
          } else if (isConnectProduct(productType)) {
            message += ` for ${contentRecord.serverUrl}`;
          }
          details.push(message);
          problem = true;
        }

        // Show the entrypoint as a file path, even when it is a module
        // reference such as `pkg.server:app`.
        const configEntrypoint =
          config && !isConfigurationError(config)
            ? (entrypointFile(config.configuration)
                ?.split("/")
                .join(path.sep) ?? config.configuration.entrypoint)
            : undefined;
        if (isRelativePathRoot(contentRecord.projectDir)) {
          if (configEntrypoint !== undefined) {
            details.push(configEntrypoint);
          }
        } else {
          if (configEntrypoint !== undefined) {
            details.push(
              `${contentRecord.projectDir}${path.sep}${configEntrypoint}`,
            );
          } else {
            details.push(`${contentRecord.projectDir}${path.sep}`);
          }
        }
        const detail = details.join(" • ");

        const lastMatch =
          lastContentRecordName === contentRecord.deploymentName &&
          lastContentRecordProjectDir === contentRecord.projectDir &&
          lastConfigName === configName;

        const deployment: DeploymentQuickPick = {
          label: title,
          detail,
          iconPath: problem
            ? new ThemeIcon("error")
            : new ThemeIcon("cloud-upload"),
          contentRecord,
          config,
          credentialName: credential?.name,
          lastMatch,
        };
        // Should we not push deployments with no config or matching credentials?
        existingDeploymentQuickPickList.push(deployment);
      });
      existingDeploymentQuickPickList.sort(
        (a: QuickPickItem, b: QuickPickItem) => {
          const x = a.label.toLowerCase();
          const y = b.label.toLowerCase();
          return x < y ? -1 : x > y ? 1 : 0;
        },
      );
      deploymentQuickPickList = deploymentQuickPickList.concat(
        existingDeploymentQuickPickList,
      );

      const toDispose: Disposable[] = [];
      const deployment = await new Promise<DeploymentQuickPick | undefined>(
        (resolve) => {
          const quickPick = window.createQuickPick<DeploymentQuickPick>();
          this.disposables.push(quickPick);

          quickPick.items = deploymentQuickPickList;
          const lastMatches = deploymentQuickPickList.filter(
            (deployment) => deployment.lastMatch,
          );
          if (lastMatches) {
            quickPick.activeItems = lastMatches;
          }
          quickPick.title = "Select Deployment";
          quickPick.matchOnDescription = true;
          quickPick.matchOnDetail = true;
          quickPick.show();

          quickPick.onDidAccept(
            () => {
              quickPick.hide();
              if (quickPick.selectedItems.length > 0) {
                return resolve(quickPick.selectedItems[0]);
              }
              resolve(undefined);
            },
            undefined,
            toDispose,
          );
          quickPick.onDidHide(() => resolve(undefined), undefined, toDispose);
        },
      ).finally(() => Disposable.from(...toDispose).dispose());

      // If user selected create new, then switch over to that flow
      if (deployment?.label === createNewDeploymentLabel) {
        return this.showNewDeploymentMultiStep(
          Views.HomeView,
          projectDir,
          entrypointName,
          existingConfig,
        );
      }

      let deploymentSelector: DeploymentSelector | undefined;
      if (deployment && deployment.contentRecord) {
        deploymentSelector = {
          deploymentPath: deployment.contentRecord.deploymentPath,
          deploymentName: deployment.contentRecord.deploymentName,
          projectDir: deployment.contentRecord.projectDir,
        };
        this.updateWebViewViewCredentials();
        this.updateWebViewViewConfigurations();
        this.updateWebViewViewContentRecords(deploymentSelector);
        this.requestWebviewSaveSelection();
      }

      if (
        !deploymentSelector ||
        !deployment ||
        !deployment.contentRecord ||
        !deployment.detail ||
        !deployment.credentialName
      ) {
        return;
      }
      return {
        deploymentPath: deployment.contentRecord.deploymentPath,
        deploymentName: deployment.contentRecord.deploymentName,
        projectDir: deployment.contentRecord.projectDir,
        credentialName: deployment.credentialName,
        configurationName: deployment.contentRecord.configurationName,
      };
    } finally {
      // enable our home view, we are done with our sequence
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.HIDE_DISABLE_OVERLAY,
      });
    }
  }

  public resolveWebviewView(webviewView: WebviewView) {
    this.webviewView = webviewView;
    this.webviewConduit.init(this.webviewView.webview);

    // Allow scripts in the webview
    webviewView.webview.options = {
      // Enable JavaScript in the webview
      enableScripts: true,
      // Restrict the webview to only load resources from these directories
      localResourceRoots: [
        Uri.joinPath(this.extensionUri, "dist"),
        Uri.joinPath(this.extensionUri, "webviews", "homeView", "dist"),
        Uri.joinPath(
          this.extensionUri,
          "node_modules",
          "@vscode",
          "codicons",
          "dist",
        ),
      ],
    };

    // Set the HTML content that will fill the webview view
    webviewView.webview.html = this.getWebviewContent(
      webviewView.webview,
      this.extensionUri,
    );

    // Sets up an event listener to listen for messages passed from the webview view this.context
    // and executes code based on the message that is received
    const disp = this.webviewConduit.onMsg(this.onConduitMessage.bind(this));
    if (disp) {
      this.disposables.push(disp);
    }
  }
  /**
   * Defines and returns the HTML that should be rendered within the webview panel.
   *
   * @remarks This is also the place where references to the Vue webview build files
   * are created and inserted into the webview HTML.
   *
   * @param webview A reference to the extension webview
   * @param extensionUri The URI of the directory containing the extension
   * @returns A template string literal containing the HTML that should be
   * rendered within the webview panel
   */
  private getWebviewContent(webview: Webview, extensionUri: Uri) {
    // Inline stylesheets to work around Firefox's broken service-worker
    // interception of webview resource requests in Posit Workbench (#4013).
    const stylesContent = fs.readFileSync(
      path.join(
        extensionUri.fsPath,
        "webviews",
        "homeView",
        "dist",
        "index.css",
      ),
      "utf8",
    );

    // *.inlined.css is only produced during vscode:prepublish (fantasticon
    // is broken on Windows, so it stays out of esbuild-base). When absent,
    // fall back to webview URI links — the Workbench/Firefox bug doesn't
    // apply in the Extension Development Host.
    const codiconsInlinedPath = path.join(
      extensionUri.fsPath,
      "dist",
      "codicons",
      "codicon.inlined.css",
    );
    const positPublisherIconsInlinedPath = path.join(
      extensionUri.fsPath,
      "dist",
      "posit-publisher-icons.inlined.css",
    );
    const useInlinedIconFonts =
      fs.existsSync(codiconsInlinedPath) &&
      fs.existsSync(positPublisherIconsInlinedPath);

    let iconStyleTags: string;
    let fontSrcCsp: string;
    if (useInlinedIconFonts) {
      const codiconsContent = fs.readFileSync(codiconsInlinedPath, "utf8");
      const positPublisherFontContent = fs.readFileSync(
        positPublisherIconsInlinedPath,
        "utf8",
      );
      iconStyleTags = `<style>${codiconsContent}</style>
          <style>${positPublisherFontContent}</style>`;
      fontSrcCsp = "data:";
    } else {
      const codiconsUri = getUri(webview, extensionUri, [
        "dist",
        "codicons",
        "codicon.css",
      ]);
      const positPublisherFontCssUri = getUri(webview, extensionUri, [
        "dist",
        "posit-publisher-icons.css",
      ]);
      iconStyleTags = `<link rel="stylesheet" type="text/css" href="${codiconsUri}">
          <link rel="stylesheet" type="text/css" href="${positPublisherFontCssUri}">`;
      fontSrcCsp = webview.cspSource;
    }

    // The JS file from the Vue build output
    const scriptUri = getUri(webview, extensionUri, [
      "webviews",
      "homeView",
      "dist",
      "index.js",
    ]);

    const nonce = getNonce();

    // Tip: Install the es6-string-html VS Code extension to enable code highlighting below
    return /*html*/ `
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <meta http-equiv="Content-Security-Policy"
            content="
              default-src 'none';
              font-src ${fontSrcCsp};
              style-src ${webview.cspSource} 'unsafe-inline';
              script-src 'nonce-${nonce}';"
          />
          <style>${stylesContent}</style>
          ${iconStyleTags}
          <title>Hello World</title>
        </head>
        <body>
          <div id="app"></div>
          <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
        </body>
      </html>
    `;
  }

  public refreshAll = async (
    forceAll?: boolean,
    includeSavedState?: boolean,
  ) => {
    try {
      await showProgress("Refreshing Data", Views.HomeView, async () => {
        const apis: Promise<unknown>[] = [this.state.refreshCredentials()];
        if (forceAll) {
          // we have been told to refresh everything
          apis.push(this.state.refreshContentRecords());
          apis.push(this.state.refreshConfigurations());
        }
        return await Promise.all(apis);
      });
    } catch (error: unknown) {
      const summary = getSummaryStringFromError(
        "refreshAll::Promise.all",
        error,
      );
      window.showInformationMessage(summary);
      return;
    }

    const selectedContentRecord = await this.state.getSelectedContentRecord();
    const selectedConfig = await this.state.getSelectedConfiguration();
    const selectionState = includeSavedState
      ? this.state.getSelection()
      : undefined;
    this.updateWebViewViewCredentials();
    this.updateWebViewViewConfigurations();
    this.updateWebViewViewContentRecords(selectionState || null);
    if (includeSavedState && selectionState) {
      this.refreshActiveContentRecord(selectedContentRecord);
      this.refreshActiveConfig(selectedConfig);
    }
  };

  private refreshContentRecordsMutex = new Mutex();
  public refreshContentRecords = () => {
    return throttleWithLastPending(
      this.refreshContentRecordsMutex,
      async () => {
        await this.state.refreshContentRecords();
        this.updateWebViewViewContentRecords();
        this.refreshActiveContentRecord();
      },
    );
  };

  private refreshConfigurationsMutex = new Mutex();
  public refreshConfigurations = () => {
    return throttleWithLastPending(
      this.refreshConfigurationsMutex,
      async () => {
        await this.state.refreshConfigurations();
        this.updateWebViewViewConfigurations();
        this.refreshActiveConfig();
      },
    );
  };

  public sendRefreshedFilesLists = async () => {
    const activeConfig = await this.state.getSelectedConfiguration();
    if (activeConfig && !isConfigurationError(activeConfig)) {
      try {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        const projectDir = path.join(root, activeConfig.projectDir);

        const files = await showProgress(
          "Refreshing Files",
          Views.HomeView,
          async () => {
            return await getConfigurationFiles(
              projectDir,
              activeConfig.configurationName,
            );
          },
        );

        this.webviewConduit.sendMsg({
          kind: HostToWebviewMessageType.REFRESH_FILES,
          content: {
            files,
          },
        });
      } catch (error: unknown) {
        const summary = getSummaryStringFromError(
          "sendRefreshedFilesLists, getConfigurationFiles",
          error,
        );
        window.showErrorMessage(`Failed to refresh files. ${summary}`);
        return;
      }
    }
  };

  public updateServerEnvironment = async () => {
    const clearEnvironment = () => {
      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.UPDATE_SERVER_ENVIRONMENT,
        content: {
          environment: [],
        },
      });
    };

    const deployment = await this.state.getSelectedContentRecord();
    if (!deployment || !isContentRecord(deployment)) {
      clearEnvironment();
      return;
    }

    const credential = this.state.findCredentialForContentRecord(deployment);
    if (credential === undefined) {
      clearEnvironment();
      return;
    }

    try {
      const response = await showProgress(
        "Getting Deployment Environment",
        Views.HomeView,
        async () => {
          const connectApi = new ConnectAPI(
            await connectAPIOptionsFromCredential(
              this.state.credentialsService,
              credential,
              {
                rejectUnauthorized: extensionSettings.verifyCertificates(),
              },
            ),
          );
          return connectApi.getEnvVars(deployment.id);
        },
      );

      this.webviewConduit.sendMsg({
        kind: HostToWebviewMessageType.UPDATE_SERVER_ENVIRONMENT,
        content: {
          environment: response.data,
        },
      });
    } catch (_error: unknown) {
      clearEnvironment();
    }
  };

  public debounceSendRefreshedFilesLists = debounce(async () => {
    return await this.sendRefreshedFilesLists();
  }, DebounceDelaysMS.file);

  public async handleFileInitiatedDeploymentSelection(uri: Uri) {
    // Guide the user to create a new Deployment with that file as the entrypoint
    // if one doesn’t exist
    // Select the Deployment with an active configuration for that entrypoint if there
    // is only one
    // With multiple, if a compatible one is already active, then do nothing.
    // Otherwise, prompt for selection between multiple compatible deployments

    // The file may be a configuration file rather than an entrypoint, in
    // which case we look for deployments using that configuration.
    const root = workspaces.path();
    const configFile = root ? parseConfigPath(uri.fsPath, root) : undefined;

    const entrypointDir = configFile ? configFile.projectDir : relativeDir(uri);
    // If the file is outside the workspace, it cannot be an entrypoint
    if (entrypointDir === undefined) {
      return undefined;
    }
    const entrypointName = configFile ? undefined : uriUtils.basename(uri);
    // The entrypoint's path relative to the workspace root, forward slashes.
    const entrypointRelPath =
      entrypointName === undefined
        ? undefined
        : path.posix.join(
            entrypointDir.split(path.sep).join("/"),
            entrypointName,
          );

    // A configuration's project directory can be a parent of its entrypoint's
    // folder, so for an entrypoint we look in each folder up to the workspace
    // root. A configuration file belongs to its own folder only.
    const searchDirs = configFile
      ? [entrypointDir]
      : ancestorDirs(entrypointDir);
    const configKey = (projectDir: string, configName: string) =>
      `${path.normalize(projectDir)}\0${configName}`;

    await this.refreshAll(true, true);

    // We need the initial queries to finish, before we can
    // use them (contentRecords, credentials and configs)
    await this.initComplete;

    // get all of the deployments for each searched projectDir
    // get the configs which are filtered for the entrypoint in those projectDirs
    // determine a list of deployments that use those filtered configs

    const contentRecordList: (ContentRecord | PreContentRecord)[] = [];
    const getContentRecords = async () => {
      try {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        for (const dir of searchDirs) {
          const allRecords = await loadAllDeployments(dir, root);
          const contentRecords = allRecords.map((record) =>
            recordAddConnectCloudUrlParams(record, env.appName),
          );
          contentRecords.forEach((cfg) => {
            if (!isContentRecordError(cfg)) {
              contentRecordList.push(cfg);
            }
          });
        }
      } catch (error: unknown) {
        const summary = getSummaryStringFromError(
          "handleFileInitiatedDeploymentSelection, loadAllDeployments",
          error,
        );
        window.showInformationMessage(
          `Unable to continue due to deployment error. ${summary}`,
        );
        throw error;
      }
    };

    const configMap = new Map<string, Configuration>();
    const getConfigurations = async () => {
      try {
        const root = workspaces.path();
        if (!root) {
          return;
        }
        for (const dir of searchDirs) {
          const allConfigs = await loadAllConfigurations(dir, root);
          allConfigs.forEach((cfg) => {
            if (
              !isConfigurationError(cfg) &&
              (configFile
                ? cfg.configurationName === configFile.configName
                : entrypointRelPath !== undefined &&
                  configDeploysFile(
                    cfg.configuration,
                    cfg.projectDir,
                    entrypointRelPath,
                  ))
            ) {
              configMap.set(
                configKey(cfg.projectDir, cfg.configurationName),
                cfg,
              );
            }
          });
        }
      } catch (error: unknown) {
        const summary = getSummaryStringFromError(
          "handleFileInitiatedDeploymentSelection, loadAllConfigurations",
          error,
        );
        window.showErrorMessage(`Unable to load configurations: ${summary}`);
        throw error;
      }
    };

    try {
      await showProgress(
        "Initializing::handleFileInitiatedDeployment",
        Views.HomeView,
        async () => {
          return await Promise.all([getContentRecords(), getConfigurations()]);
        },
      );
    } catch {
      // errors have already been displayed by the underlying promises..
      return undefined;
    }

    // Build up a list of compatible content records with this entrypoint
    // Unable to do this within the API because pre-deployments do not have
    // their entrypoint recorded.
    const compatibleContentRecords: (ContentRecord | PreContentRecord)[] = [];
    contentRecordList.forEach((cfg) => {
      if (configMap.get(configKey(cfg.projectDir, cfg.configurationName))) {
        compatibleContentRecords.push(cfg);
      }
    });

    const existingConfig = configFile
      ? configMap.get(configKey(entrypointDir, configFile.configName))
      : undefined;
    if (configFile && !existingConfig) {
      window.showErrorMessage(
        `Unable to deploy with configuration ${configFile.configName}. Please correct any errors in the file.`,
      );
      return undefined;
    }

    // if no deployments, create one
    if (!compatibleContentRecords.length) {
      // call new deployment
      const selected = await this.showNewDeploymentMultiStep(
        Views.HomeView,
        entrypointDir,
        entrypointName,
        existingConfig,
      );
      return selected;
    }
    // only one deployment, just select it
    if (compatibleContentRecords.length === 1 && compatibleContentRecords[0]) {
      const contentRecord = compatibleContentRecords[0];
      const deploymentSelector: DeploymentSelector = {
        deploymentPath: contentRecord.deploymentPath,
        deploymentName: contentRecord.deploymentName,
        projectDir: contentRecord.projectDir,
      };
      await this.propagateDeploymentSelection(deploymentSelector);
      const credential =
        this.state.findCredentialForContentRecord(contentRecord);
      let credentialName = credential?.name;
      if (!credentialName) {
        try {
          // disable our home view, we are initiating a multi-step sequence
          // NOTE: Doing this here, because we don't always want newCredential
          // to disable the overlay (not necessary for add credential from credential view)
          this.webviewConduit.sendMsg({
            kind: HostToWebviewMessageType.SHOW_DISABLE_OVERLAY,
          });
          const credential = await newCredential(
            Views.HomeView,
            createNewCredentialLabel,
            this.state.credentialsService,
            contentRecord.serverUrl,
          );
          credentialName = credential?.name;
          if (!credentialName) {
            return undefined;
          }
        } catch {
          /* the user dismissed this flow, do nothing more */
          return undefined;
        } finally {
          // enable our home view, we are done with our sequence
          this.webviewConduit.sendMsg({
            kind: HostToWebviewMessageType.HIDE_DISABLE_OVERLAY,
          });
        }
      }
      const target: PublishProcessParams = {
        deploymentName: contentRecord.deploymentName,
        deploymentPath: contentRecord.deploymentPath,
        projectDir: contentRecord.projectDir,
        configurationName: contentRecord.configurationName,
        credentialName,
      };
      return target;
    }
    // if there are multiple compatible deployments, then make sure one of these isn't
    // already selected. If it is, do nothing, otherwise pick between the compatible ones.
    const currentContentRecord = await this.state.getSelectedContentRecord();
    if (
      !currentContentRecord ||
      !compatibleContentRecords.find((cfg) => {
        return cfg.deploymentPath === currentContentRecord.deploymentPath;
      })
    ) {
      // none of the compatible ones are selected
      const selected = await this.showDeploymentQuickPick(
        compatibleContentRecords,
        entrypointDir,
        entrypointName,
        existingConfig,
      );
      return selected;
    }
    // compatible content record already active. Publish
    const credential =
      this.state.findCredentialForContentRecord(currentContentRecord);
    let credentialName = credential?.name;
    if (!credentialName) {
      try {
        const credential = await newCredential(
          Views.HomeView,
          createNewCredentialLabel,
          this.state.credentialsService,
          currentContentRecord.serverUrl,
        );
        credentialName = credential?.name;
      } catch {
        /* the user dismissed this flow, do nothing more */
      }
      if (!credentialName) {
        return undefined;
      }
    }
    const target: PublishProcessParams = {
      deploymentName: currentContentRecord.deploymentName,
      deploymentPath: currentContentRecord.deploymentPath,
      projectDir: currentContentRecord.projectDir,
      credentialName,
      configurationName: currentContentRecord.configurationName,
    };
    return target;
  }

  /**
   * Cleans up and disposes of webview resources when view is disposed
   */
  public dispose() {
    Disposable.from(...this.disposables).dispose();

    this.state.dispose();
    this.configWatchers?.dispose();
  }

  public register(watchers: WatcherManager) {
    this.stream.register("publish/start", () => {
      this.onPublishStart();
    });
    this.stream.register("publish/success", () => {
      this.onPublishSuccess();
    });
    this.stream.register("publish/failure", (msg: EventStreamMessage) => {
      this.onPublishFailure(msg);
    });

    this.context.subscriptions.push(
      window.registerWebviewViewProvider(Views.HomeView, this, {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      }),
    );

    commands.registerCommand(
      Commands.HomeView.AddIntegrationRequest,
      this.addIntegrationRequest,
      this,
    );

    this.state.getSelectedContentRecord().then(() => {
      this.context.subscriptions.push();
    });

    this.context.subscriptions.push(
      commands.registerCommand(
        Commands.HomeView.SelectDeployment,
        this.showDeploymentQuickPick,
        this,
      ),
      commands.registerCommand(
        Commands.HomeView.NewDeployment,
        () => this.showNewDeploymentMultiStep(Views.HomeView),
        this,
      ),
      commands.registerCommand(Commands.HomeView.Refresh, () =>
        this.refreshAll(true, true),
      ),
      commands.registerCommand(
        Commands.HomeView.ShowSelectConfigForDeployment,
        this.showSelectOrCreateConfigForDeployment,
        this,
      ),
      commands.registerCommand(
        Commands.HomeView.AssociateDeployment,
        () => showAssociateGUID(this.state),
        this,
      ),
      commands.registerCommand(
        Commands.HomeView.DeleteDeployment,
        this.deleteDeployment,
        this,
      ),
      commands.registerCommand(
        Commands.HomeView.CreateConfigForDeployment,
        this.showSelectOrCreateConfigForDeployment,
        this,
      ),
      commands.registerCommand(
        Commands.HomeView.NavigateToDeploymentServer,
        async () => {
          const deployment = await this.state.getSelectedContentRecord();
          if (deployment) {
            await env.openExternal(Uri.parse(deployment.serverUrl));
          }
        },
      ),
      commands.registerCommand(
        Commands.HomeView.NavigateToDeploymentContent,
        async () => {
          const contentRecord = await this.state.getSelectedContentRecord();
          if (contentRecord && !isPreContentRecord(contentRecord)) {
            await env.openExternal(Uri.parse(contentRecord.dashboardUrl));
          }
        },
      ),
      commands.registerCommand(Commands.HomeView.ShowContentLogs, async () => {
        const contentRecord = await this.state.getSelectedContentRecord();
        if (contentRecord && !isPreContentRecord(contentRecord)) {
          await env.openExternal(Uri.parse(contentRecord.logsUrl));
        }
      }),
      commands.registerCommand(
        Commands.HomeView.EditCurrentConfiguration,
        async () => {
          const config = await this.state.getSelectedConfiguration();
          if (config) {
            return await commands.executeCommand(
              "vscode.open",
              Uri.file(config.configurationPath),
            );
          }
          console.error(
            "Ignoring ${Commands.HomeView.EditCurrentConfiguration} Command since no configuration is selected",
          );
          return undefined;
        },
      ),
      commands.registerCommand(
        Commands.Files.Refresh,
        this.sendRefreshedFilesLists,
        this,
      ),
      commands.registerCommand(
        Commands.PythonPackages.Edit,
        async () => {
          if (this.root === undefined) {
            return;
          }
          const cfg = await this.state.getSelectedConfiguration();
          if (!cfg || isConfigurationError(cfg)) {
            return;
          }
          const packageFile = cfg.configuration.python?.packageFile;
          if (packageFile === undefined) {
            return;
          }
          const fileUri = Uri.joinPath(this.root.uri, packageFile);
          await commands.executeCommand("vscode.open", fileUri);
        },
        this,
      ),
      commands.registerCommand(
        Commands.PythonPackages.Refresh,
        this.refreshPythonPackages,
        this,
      ),
      commands.registerCommand(
        Commands.PythonPackages.Scan,
        this.onScanForPythonPackageRequirements,
        this,
      ),
      commands.registerCommand(
        Commands.RPackages.Edit,
        async () => {
          if (this.root === undefined) {
            return;
          }
          const cfg = await this.state.getSelectedConfiguration();
          if (!cfg || isConfigurationError(cfg)) {
            return;
          }
          const packageFile = cfg.configuration.r?.packageFile;
          if (packageFile === undefined) {
            return;
          }
          const fileUri = Uri.joinPath(this.root.uri, packageFile);
          await commands.executeCommand("vscode.open", fileUri);
        },
        this,
      ),
      commands.registerCommand(
        Commands.RPackages.Refresh,
        this.refreshRPackages,
        this,
      ),
    );

    this.context.subscriptions.push(
      commands.registerCommand(Commands.HomeView.OpenGettingStarted, () => {
        env.openExternal(
          Uri.parse(
            "https://github.com/posit-dev/publisher/blob/main/docs/index.md",
          ),
        );
      }),
    );

    this.context.subscriptions.push(
      commands.registerCommand(Commands.HomeView.OpenFeedback, () => {
        env.openExternal(
          Uri.parse("https://github.com/posit-dev/publisher/discussions"),
        );
      }),
    );

    this.context.subscriptions.push(
      commands.registerCommand(
        Commands.HomeView.RemoveSecret,
        this.removeSecret,
      ),
    );

    this.context.subscriptions.push(
      commands.registerCommand(Commands.HomeView.RefreshCredentials, () =>
        this.refreshCredentials(),
      ),
      commands.registerCommand(
        Commands.HomeView.AddCredential,
        this.addCredential,
      ),
      commands.registerCommand(
        Commands.HomeView.DeleteCredential,
        this.deleteCredential,
      ),
    );

    // directories
    watchers.positDir?.onDidDelete(() => {
      this.refreshContentRecords();
      this.refreshConfigurations();
    }, this);
    watchers.publishDir?.onDidDelete(() => {
      this.refreshContentRecords();
      this.refreshConfigurations();
    }, this);
    watchers.contentRecordsDir?.onDidDelete(this.refreshContentRecords, this);

    // configurations
    watchers.configurations?.onDidCreate(this.refreshConfigurations, this);
    watchers.configurations?.onDidChange(this.refreshConfigurations, this);
    watchers.configurations?.onDidDelete(this.refreshConfigurations, this);

    // content records
    watchers.contentRecords?.onDidCreate(this.refreshContentRecords, this);
    watchers.contentRecords?.onDidChange(this.refreshContentRecords, this);
    watchers.contentRecords?.onDidDelete(this.refreshContentRecords, this);

    // all files
    watchers.allFiles?.onDidCreate(this.debounceSendRefreshedFilesLists, this);
    watchers.allFiles?.onDidDelete(this.debounceSendRefreshedFilesLists, this);
  }
}
