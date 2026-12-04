// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
import * as path from "path";
import { ContentType } from "src/api/types/configurations";
import { logger } from "src/logging";
import { ContentTypeDetector, PartialConfig } from "../types";

// Shiny supports two documented app layouts, both loaded as a directory by
// shiny::shinyAppDir():
//
//   - Single-file: app.R
//   - Multi-file:  server.R plus ui.R (or www/index.html), with an optional
//                  global.R that is sourced before both
//
// In either layout, Shiny also serves static assets from www/ and sources
// helper scripts from R/. Shiny matches all of these names case-insensitively,
// and global.R is only sourced in the multi-file layout. Names below are
// lowercase so they can be compared against lowercased directory entries.
type Companion = { name: string; isDir: boolean };

const supportDirs: Companion[] = [
  { name: "www", isDir: true },
  { name: "r", isDir: true },
];

const appLayout = {
  entrypoint: "app.r",
  companions: supportDirs,
};

const multiFileLayout = {
  entrypoint: "server.r",
  companions: [
    { name: "ui.r", isDir: false },
    { name: "global.r", isDir: false },
    ...supportDirs,
  ],
};

const layouts = [appLayout, multiFileLayout];

// Files that are part of a multi-file app but are not themselves the
// entrypoint. If one of these is selected as the entrypoint and server.R is
// present, the app is detected with server.R as its entrypoint instead.
const multiFileNonEntrypoints = ["ui.r", "global.r"];

// Reports whether a configuration deploys the file `selectedFile` (a base name
// in the configuration's project directory). This is an exact entrypoint
// match, except that for R Shiny configurations ui.R and global.R match a
// server.R entrypoint, since the detector deploys them as part of the
// server.R app.
export function entrypointDeploysFile(
  config: { type: ContentType; entrypoint?: string },
  selectedFile: string,
): boolean {
  const { type, entrypoint } = config;
  if (entrypoint === undefined) {
    return false;
  }
  if (entrypoint === selectedFile) {
    return true;
  }
  return (
    type === ContentType.R_SHINY &&
    entrypoint.toLowerCase() === multiFileLayout.entrypoint &&
    multiFileNonEntrypoints.includes(selectedFile.toLowerCase())
  );
}

type DirEntry = { name: string; isDir: boolean };

export class RShinyDetector implements ContentTypeDetector {
  async inferType(
    baseDir: string,
    entrypoint?: string,
  ): Promise<PartialConfig[]> {
    if (entrypoint && !entrypoint.toLowerCase().endsWith(".r")) {
      return [];
    }

    // Map lowercased names to the on-disk entries, so that the files list and
    // entrypoint use the spelling found on disk. A case-sensitive filesystem
    // can hold several spellings of one name (e.g. an R/ directory and a file
    // named r), so keep them all and pick the one of the expected kind.
    const entries = new Map<string, DirEntry[]>();
    try {
      const dirents = await fs.readdir(baseDir, { withFileTypes: true });
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of dirents) {
        let isDir = d.isDirectory();
        if (d.isSymbolicLink()) {
          // Follow symlinks so that a linked www/ or R/ counts as a directory.
          try {
            isDir = (await fs.stat(path.join(baseDir, d.name))).isDirectory();
          } catch {
            continue; // dangling link
          }
        }
        const key = d.name.toLowerCase();
        const list = entries.get(key) ?? [];
        list.push({ name: d.name, isDir });
        entries.set(key, list);
      }
    } catch (err) {
      logger.debug(`[rshiny] unable to read directory ${baseDir}: ${err}`);
      return [];
    }

    const find = (name: string, isDir: boolean) =>
      entries.get(name)?.find((e) => e.isDir === isDir)?.name;
    const findFile = (name: string) => find(name, false);

    let wanted = entrypoint?.toLowerCase();
    if (
      wanted &&
      multiFileNonEntrypoints.includes(wanted) &&
      findFile(multiFileLayout.entrypoint)
    ) {
      wanted = multiFileLayout.entrypoint;
    }

    const configs: PartialConfig[] = [];
    for (const layout of layouts) {
      if (wanted && wanted !== layout.entrypoint) {
        continue;
      }
      const relEntrypoint = findFile(layout.entrypoint);
      if (!relEntrypoint) {
        continue;
      }
      const files = [`/${relEntrypoint}`];
      for (const companion of layout.companions) {
        const name = find(companion.name, companion.isDir);
        if (name) {
          files.push(`/${name}`);
        }
      }
      configs.push({
        type: ContentType.R_SHINY,
        entrypoint: relEntrypoint,
        files,
        r: {},
      });
    }
    return configs;
  }
}
