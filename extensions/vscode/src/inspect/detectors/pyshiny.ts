// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";
import { ContentType } from "src/api/types/configurations";
import { ContentTypeDetector, PartialConfig } from "../types";
import { globDir } from "../helpers/globDir";
import { hasPythonImports } from "../helpers/pythonImports";
import { shinyExpressEntrypoint } from "src/api/types/entrypoint";

const shinyExpressImportRE =
  /(import\s+shiny.express)|(from\s+shiny.express\s+import)|(from\s+shiny\s+import.*\bexpress\b)/;

export function hasShinyExpressImport(content: string): boolean {
  return shinyExpressImportRE.test(content);
}

export class PyShinyDetector implements ContentTypeDetector {
  async inferType(
    baseDir: string,
    entrypoint?: string,
  ): Promise<PartialConfig[]> {
    if (entrypoint) {
      if (!entrypoint.endsWith(".py")) {
        return [];
      }
    }

    const configs: PartialConfig[] = [];
    const pyFiles = await globDir(baseDir, "*.py");

    for (const filePath of pyFiles) {
      const relEntrypoint = path.basename(filePath);
      if (entrypoint && relEntrypoint !== entrypoint) {
        continue;
      }

      const content = await fs.readFile(filePath, "utf-8");
      if (!hasPythonImports(content, ["shiny"])) {
        continue;
      }

      const isExpress = hasShinyExpressImport(content);

      const config: PartialConfig = {
        type: ContentType.PYTHON_SHINY,
        entrypoint: relEntrypoint,
        files: [`/${relEntrypoint}`],
        python: {},
      };

      if (isExpress) {
        config.entrypointObjectRef = shinyExpressEntrypoint(relEntrypoint);
      }

      configs.push(config);
    }
    return configs;
  }
}
