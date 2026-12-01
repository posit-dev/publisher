// Copyright (C) 2026 by Posit Software, PBC.

import { ConnectAPI } from "@posit-dev/connect-api";
import { window } from "vscode";

import { Credential } from "src/api";
import {
  connectAPIOptionsFromCredential,
  CredentialsService,
} from "src/credentials/service";
import { logger } from "src/logging";
import { ConnectOAuthActivator, OAuthTransportUnavailableError } from "./oauth";

/** The server can't do browser (OAuth) sign-in, so the credential can't be updated. */
export class SignInAgainUnavailableError extends Error {
  constructor(
    message: string,
    /** Why OAuth isn't available, e.g. "does not support browser sign-in (OAuth)". */
    public readonly detail: string,
  ) {
    super(message);
    this.name = "SignInAgainUnavailableError";
  }
}

/**
 * Runs browser (OAuth) sign-in for an existing Connect credential and stores
 * the new tokens on it, keeping its GUID and name so deployments that use it
 * keep working. Any API key or token + private key on it is cleared, since
 * OAuth takes precedence and keeping both would be confusing.
 *
 * If the user signs in as a different Connect user than the credential
 * belonged to, asks before updating it, since deployments that use it would
 * then be made as that user.
 *
 * Returns false if the user chose not to update the credential. Throws
 * SignInAgainUnavailableError if the server doesn't support OAuth, or the
 * sign-in error.
 *
 * @param viewId the view to show progress in; "" for the window status bar.
 */
export async function signInAgain(
  service: CredentialsService,
  cred: Credential,
  viewId: string,
  insecure: boolean,
): Promise<boolean> {
  const unavailable = (detail: string) =>
    new SignInAgainUnavailableError(
      `${cred.url} ${detail}, so Publisher cannot sign in to it again. The credential "${cred.name}" was not changed. To use an API key instead, delete the credential in Publisher and add it again.`,
      detail,
    );

  const activator = await ConnectOAuthActivator.forServer(
    cred.url,
    viewId,
    insecure,
  );
  if (!activator) {
    throw unavailable("does not support browser sign-in (OAuth)");
  }

  // Look up who the credential belongs to while the user signs in.
  const previousUser = currentUserName(service, cred, insecure);

  let result;
  try {
    result = await activator.authenticate();
  } catch (error: unknown) {
    if (error instanceof OAuthTransportUnavailableError) {
      const missing =
        error.reason === "missingRegistrationEndpoint"
          ? "dynamic client registration"
          : "device authorization";
      throw unavailable(
        `does not advertise ${missing} for browser sign-in (OAuth)`,
      );
    }
    throw error;
  }

  if (!(await confirmUserChange(cred, await previousUser, result.userName))) {
    return false;
  }

  // Let a token refresh that's in flight finish first, so it can't write its
  // older tokens over the new ones.
  await service.waitForPendingRefresh(cred.guid);
  await service.update(cred.guid, {
    oauthClientId: result.oauthClientId,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    tokenExpiresAt: result.tokenExpiresAt,
    apiKey: "",
    token: "",
    privateKey: "",
  });
  return true;
}

/**
 * If the user signed in as a different Connect user than the credential
 * belonged to, asks before updating it, since deployments that use it would
 * then be made as that user. Returns whether to go ahead.
 */
export async function confirmUserChange(
  cred: Credential,
  previous: string | undefined,
  next: string | undefined,
): Promise<boolean> {
  if (!previous || !next || previous === next) {
    return true;
  }
  const update = "Update Credential";
  const choice = await window.showWarningMessage(
    `You signed in to ${cred.url} as "${next}", but the credential "${cred.name}" is for "${previous}". If you update it, deployments that use it will be made as "${next}".`,
    { modal: true },
    update,
  );
  return choice === update;
}

/**
 * The username the credential authenticates as, or undefined if that can't be
 * found out (e.g. its session has expired).
 */
export async function currentUserName(
  service: CredentialsService,
  cred: Credential,
  insecure: boolean,
): Promise<string | undefined> {
  try {
    const api = new ConnectAPI(
      await connectAPIOptionsFromCredential(service, cred, {
        rejectUnauthorized: !insecure,
      }),
    );
    return (await api.getCurrentUser()).username;
  } catch (error: unknown) {
    logger.debug(
      `Could not look up the user for credential ${cred.name}: ${error}`,
    );
    return undefined;
  }
}
