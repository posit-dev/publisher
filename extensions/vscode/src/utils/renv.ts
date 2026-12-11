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
  installRepoURLFromOptions,
  isRenvInstalled,
} from "../interpreters/rPackages";
import { logger } from "../logging";
import { getPositronRPackageManager } from "./vscode";

const INSTALL_RENV = "Install renv";
const CANCELLED_MESSAGE = "renv installation was cancelled";
// A busy R session queues the install behind whatever it is running.
const SESSION_INSTALL_TIMEOUT = 300_000; // 5 minutes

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
 * same interpreter, when there is one. If there is no such session, or
 * `rPath` still can't load renv after the session install finished, failed
 * or timed out, `install.packages()` is run with `rPath`.
 *
 * The check and the installation can be cancelled through `signal`, and the
 * installation also from its progress notification.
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
  // Status-bar progress, so a slow R start isn't silent.
  const installed = await window.withProgress(
    { location: ProgressLocation.Window, title: "Checking for renv" },
    () => isRenvInstalled(rPath, cwd, signal),
  );
  if (installed) {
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
      // A signal that aborted before the listener was added won't fire it.
      if (signal?.aborted) {
        controller.abort();
      }
      const tokenListener = token.onCancellationRequested(onAbort);
      try {
        if (await installWithPositronSession(rPath, controller.signal)) {
          // Check whatever the session's outcome: it may have installed into
          // a library that the scan's R doesn't use (e.g. an renv-activated
          // project library), and an install that timed out may still have
          // run, so installing again could race with it.
          if (await isRenvInstalled(rPath, cwd, controller.signal)) {
            return;
          }
          logger.info(
            `${rPath} can't load renv after the Positron R session install; installing with install.packages()`,
          );
        }
        await installRenv(
          rPath,
          cwd,
          installRepoURLFromOptions(positronR),
          controller.signal,
        );
        // installRenv checks in its own R process, which put the library on
        // .libPaths() itself; check that a new R process finds it too.
        if (!(await isRenvInstalled(rPath, cwd, controller.signal))) {
          throw new Error(
            `renv was installed, but the R interpreter at ${rPath} can't load it. ` +
              "Check R's library paths (.libPaths()), or add an renv.lock file to the project.",
          );
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        tokenListener.dispose();
      }
    },
  );
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error(CANCELLED_MESSAGE);
  }
}

/**
 * Install renv through a running Positron R session that uses the R at
 * `rPath`. Returns true if there was such a session, whether its install
 * succeeded, failed or timed out, and false if there was none. Throws if
 * `signal` aborts.
 */
async function installWithPositronSession(
  rPath: string,
  signal: AbortSignal,
): Promise<boolean> {
  const packageManager = await getPositronRPackageManager(rPath);
  if (!packageManager) {
    return false;
  }
  try {
    await installWithTimeout(
      (cancellationToken) =>
        packageManager.installPackages([{ name: "renv" }], cancellationToken),
      signal,
    );
  } catch (error: unknown) {
    throwIfCancelled(signal);
    logger.warn(
      `Installing renv through the Positron R session failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return true;
  }
  throwIfCancelled(signal);
  return true;
}

/**
 * Run a Positron package manager install, cancelling it when `signal` aborts
 * or after SESSION_INSTALL_TIMEOUT, so a busy session can't make it wait
 * indefinitely. Whether cancelling drops a queued install is up to Positron.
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
          reject(new Error("timed out waiting for the R session"));
        }, SESSION_INSTALL_TIMEOUT);
        onAbort = () => {
          source.cancel();
          reject(new Error(CANCELLED_MESSAGE));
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
