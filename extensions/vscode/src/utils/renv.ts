// Copyright (C) 2026 by Posit Software, PBC.

import { ProgressLocation, window } from "vscode";

import type { PositronRSettings } from "../api/types/positron";
import {
  installRenv,
  isRenvInstalled,
  repoURLFromOptions,
} from "../interpreters/rPackages";
import { getPositronRPackageManager } from "./vscode";

const INSTALL_RENV = "Install renv";

/**
 * Make sure the renv package is available to the R at `rPath`, which
 * Publisher needs in order to scan a project's R dependencies when the
 * project has no renv.lock.
 *
 * If renv is missing, ask the user whether to install it. The install goes
 * through the package manager of a running Positron R session that uses the
 * same interpreter, when there is one; otherwise `install.packages()` is run
 * with `rPath`.
 *
 * Throws if the user declines or the installation fails.
 */
export async function ensureRenvInstalled(
  rPath: string,
  cwd: string,
  positronR?: PositronRSettings,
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
    throw new Error(
      "The renv R package is required to detect R package dependencies " +
        "when the project has no renv.lock file. Install renv with " +
        'install.packages("renv"), or add an renv.lock file to the project.',
    );
  }

  await window.withProgress(
    { location: ProgressLocation.Notification, title: "Installing renv" },
    async () => {
      const packageManager = await getPositronRPackageManager(rPath);
      if (packageManager) {
        await packageManager.installPackages([{ name: "renv" }]);
      } else {
        await installRenv(rPath, cwd, repoURLFromOptions(positronR));
      }
    },
  );

  // The Positron session may install into a different library than the one
  // the scan sees, so confirm with the R that will run the scan.
  if (!(await isRenvInstalled(rPath, cwd))) {
    throw new Error(
      `renv was installed, but the R interpreter at ${rPath} can't load it. ` +
        'Install renv with install.packages("renv") in that R, or add an ' +
        "renv.lock file to the project.",
    );
  }
}
