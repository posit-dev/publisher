// Copyright (C) 2026 by Posit Software, PBC.

import {
  CancellationTokenSource,
  ProgressLocation,
  window,
  type CancellationToken,
} from "vscode";

import type { PositronRSettings } from "../api/types/positron";
import {
  installRenv,
  isRenvInstalled,
  R_SCAN_TIMEOUT,
  repoURLFromOptions,
} from "../interpreters/rPackages";
import { getPositronRPackageManager } from "./vscode";

const INSTALL_RENV = "Install renv";

/** Thrown when the user chooses not to install renv. */
export class RenvInstallDeclinedError extends Error {
  constructor() {
    super(
      "The renv R package is required to detect R package dependencies " +
        "when the project has no renv.lock file. Install renv with " +
        'install.packages("renv"), or add an renv.lock file to the project.',
    );
    this.name = "RenvInstallDeclinedError";
  }
}

/**
 * Make sure the renv package is available to the R at `rPath`, which
 * Publisher needs in order to scan a project's R dependencies when the
 * project has no renv.lock.
 *
 * If renv is missing, ask the user whether to install it. The install goes
 * through the package manager of a running Positron R session that uses the
 * same interpreter, when there is one. If there is no such session, or the
 * session installed renv into a library that `rPath` doesn't see,
 * `install.packages()` is run with `rPath`.
 *
 * The installation can be cancelled from its progress notification or
 * through `signal`.
 *
 * Throws RenvInstallDeclinedError if the user declines, and an Error if the
 * installation fails or is cancelled.
 */
export async function ensureRenvInstalled(
  rPath: string,
  cwd: string,
  positronR?: PositronRSettings,
  signal?: AbortSignal,
): Promise<void> {
  if (await isRenvInstalled(rPath, cwd)) {
    return;
  }

  const choice = await window.showWarningMessage(
    "The renv R package is required to detect your project's R dependencies, but it is not installed.",
    {
      modal: true,
      detail: `Publisher will install renv for the R interpreter at ${rPath}. Alternatively, add an renv.lock file to your project.`,
    },
    INSTALL_RENV,
  );
  if (choice !== INSTALL_RENV) {
    throw new RenvInstallDeclinedError();
  }
  throwIfCancelled(signal);

  await window.withProgress(
    {
      location: ProgressLocation.Notification,
      title: "Installing renv",
      cancellable: true,
    },
    async (_progress, token) => {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort);
      const tokenListener = token.onCancellationRequested(onAbort);
      try {
        const packageManager = await getPositronRPackageManager(rPath);
        if (packageManager) {
          await installWithTimeout(
            (cancellationToken) =>
              packageManager.installPackages(
                [{ name: "renv" }],
                cancellationToken,
              ),
            controller.signal,
          );
          throwIfCancelled(controller.signal);
          // The session may install into a library that the scan's R
          // doesn't use (e.g. an renv-activated project library).
          if (await isRenvInstalled(rPath, cwd)) {
            return;
          }
        }
        // installRenv fails if R still can't load renv afterwards.
        await installRenv(
          rPath,
          cwd,
          repoURLFromOptions(positronR),
          controller.signal,
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
        tokenListener.dispose();
      }
    },
  );
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("renv installation was cancelled");
  }
}

/**
 * Run a Positron package manager install, cancelling it when `signal` aborts
 * or after R_SCAN_TIMEOUT. A busy R session queues the install behind
 * whatever it is running, so without a limit it could wait indefinitely.
 */
async function installWithTimeout(
  install: (token: CancellationToken) => PromiseLike<void>,
  signal: AbortSignal,
): Promise<void> {
  const source = new CancellationTokenSource();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      install(source.token),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          source.cancel();
          reject(
            new Error(
              "renv installation timed out waiting for the R session. " +
                "Make sure the R console isn't busy, then try again.",
            ),
          );
        }, R_SCAN_TIMEOUT);
        onAbort = () => {
          source.cancel();
          reject(new Error("renv installation was cancelled"));
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort);
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    source.dispose();
  }
}
