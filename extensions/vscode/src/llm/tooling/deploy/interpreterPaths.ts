// Copyright (C) 2026 by Posit Software, PBC.

import {
  getPythonInterpreterPath,
  getRInterpreterPath,
} from "src/utils/vscode";

export type InterpreterPaths = {
  pythonPath?: string;
  rPath?: string;
};

/**
 * The Python and R interpreters selected in the editor, as the new-deployment
 * wizard uses them, so that the deploy tools inspect a project the same way.
 */
export async function selectedInterpreterPaths(): Promise<InterpreterPaths> {
  const [python, r] = await Promise.all([
    getPythonInterpreterPath(),
    getRInterpreterPath(),
  ]);
  return { pythonPath: python?.pythonPath, rPath: r?.rPath };
}
