// Copyright (C) 2026 by Posit Software, PBC.

import { window } from "vscode";

import { Credential } from "src/api";
import { CredentialsService } from "src/credentials/service";
import { checkSyntaxApiKey } from "src/utils/apiKeys";
import { describeError } from "src/utils/errors";
import { testAuthentication } from "src/utils/testCredentials";
import { confirmUserChange, currentUserName } from "./signInAgain";

/**
 * Asks for an API key for an existing Connect credential and stores it on the
 * credential in place of its token + private key or OAuth tokens, keeping its
 * GUID and name so deployments that use it keep working (and use the API key
 * from then on).
 *
 * For when the server can't do browser (OAuth) sign-in, but the credential
 * has to be one other extensions can use.
 *
 * If the key belongs to a different Connect user than the credential did,
 * asks before updating it.
 *
 * Returns false if the user canceled.
 *
 * @param reason why an API key is needed, shown above the prompt.
 */
export async function signInWithApiKey(
  service: CredentialsService,
  cred: Credential,
  reason: string,
  insecure: boolean,
): Promise<boolean> {
  const previousUser = currentUserName(service, cred, insecure);

  // Validation runs as the user types, so remember whose each valid key is.
  const users = new Map<string, string | undefined>();
  const apiKey = await window.showInputBox({
    title: `Sign in to ${cred.url}`,
    prompt: `${reason} Enter a Posit Connect API key. Publisher saves it on the credential "${cred.name}" and uses it for deployments too, so you only need to do this once.`,
    placeHolder: "API key",
    password: true,
    ignoreFocusOut: true,
    validateInput: async (input: string) => {
      const syntaxError = checkSyntaxApiKey(input);
      if (syntaxError) {
        return `Invalid API key (${syntaxError}).`;
      }
      try {
        const result = await testAuthentication({
          url: cred.url,
          apiKey: input,
          insecure,
        });
        if (result.error) {
          return `Invalid API key (${result.error.msg})`;
        }
        users.set(input, result.user?.username);
      } catch (error: unknown) {
        return `Invalid API key (${describeError(error)})`;
      }
      return undefined;
    },
  });
  if (!apiKey) {
    return false;
  }

  const userName = users.get(apiKey);
  if (!(await confirmUserChange(cred, await previousUser, userName))) {
    return false;
  }

  // Let a token refresh that's in flight finish first, so it can't write
  // OAuth tokens back onto the credential after the API key.
  await service.waitForPendingRefresh(cred.guid);
  await service.update(cred.guid, {
    apiKey,
    token: "",
    privateKey: "",
    oauthClientId: "",
    accessToken: "",
    refreshToken: "",
    tokenExpiresAt: "",
  });
  return true;
}
