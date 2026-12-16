// Copyright (C) 2026 by Posit Software, PBC.

import { Uri, commands, window, workspace } from "vscode";
import { logger } from "./logging";
import {
  normalizeServerUrl,
  prepareConnectContentFolder,
} from "./connect_content_folder";
import { PublisherState } from "./state";
import { describeError } from "./utils/errors";

// Provide a UI entrypoint to open Connect content by server URL and GUID.
export async function promptOpenConnectContent(
  storageDir: string,
  publisherStateReady: Promise<PublisherState>,
) {
  const serverUrlInput = await window.showInputBox({
    prompt: "Connect server URL",
    ignoreFocusOut: true,
  });
  if (!serverUrlInput) {
    return;
  }
  const serverUrl = normalizeServerUrl(serverUrlInput);
  if (!serverUrl) {
    logger.error(`Invalid server URL: ${serverUrlInput}`);
    return;
  }
  const contentGuid = await window.showInputBox({
    prompt: "Connect content GUID",
    ignoreFocusOut: true,
  });
  if (!contentGuid) {
    return;
  }
  await handleConnectUri(
    Uri.from({
      scheme: "vscode",
      authority: "posit.publisher",
      path: "/connect",
      query: `server=${encodeURIComponent(serverUrl)}&content=${encodeURIComponent(contentGuid)}`,
    }),
    storageDir,
    publisherStateReady,
  );
}

// Validate a connect URI and open the content's project folder in the current window.
export async function handleConnectUri(
  uri: Uri,
  storageDir: string,
  publisherStateReady: Promise<PublisherState>,
) {
  logger.info(`handleConnectUri start for ${uri.toString()}`);
  if (uri.path !== "/connect") {
    logger.info(`Ignoring unsupported URI: ${uri.toString()}`);
    return;
  }
  const params = new URLSearchParams(uri.query);
  const server = params.get("server") ?? "";
  const content = params.get("content") ?? "";
  const normalizedServer = normalizeServerUrl(server);
  if (!server || !content || !normalizedServer) {
    logger.error(`Missing or invalid server/content in URI: ${uri.toString()}`);
    return;
  }

  if (!workspace.isTrusted) {
    await window.showErrorMessage(
      "Publisher is disabled in Restricted Mode. Open this link from a trusted or empty window to open Connect content.",
    );
    return;
  }

  try {
    logger.info(`Opening Connect content ${content} on ${normalizedServer}.`);
    const dir = await prepareConnectContentFolder(
      storageDir,
      publisherStateReady,
      normalizedServer,
      content,
    );
    // Publisher only works in single-folder windows, so never add a workspace folder.
    await commands.executeCommand("vscode.openFolder", Uri.file(dir), {
      forceReuseWindow: true,
      forceNewWindow: false,
    });
    logger.info(`Opened Connect content ${content} from ${normalizedServer}.`);
  } catch (error) {
    logger.error(
      `Failed to open Connect content ${content} from ${normalizedServer}: ${error}`,
    );
    await window.showErrorMessage(
      `Unable to open Connect content ${content}: ${describeError(error)}`,
    );
  }
}
