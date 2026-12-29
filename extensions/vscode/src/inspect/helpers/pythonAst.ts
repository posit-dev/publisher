// Copyright (C) 2026 by Posit Software, PBC.

import { execFile } from "child_process";

/**
 * Run a Python script that parses `filePath` (its first argument) and prints
 * JSON, with the given interpreter or `python3` from the PATH. The script
 * must only read the file, never import it. Returns undefined when no
 * interpreter starts, the script fails (for example because the file doesn't
 * parse), or the output isn't JSON.
 */
export function runPythonAstScript(
  script: string,
  filePath: string,
  pythonPath?: string,
): Promise<unknown> {
  return new Promise((resolve) => {
    execFile(
      pythonPath || "python3",
      ["-I", "-c", script, filePath],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}
