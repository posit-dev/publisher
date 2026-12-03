// Copyright (C) 2026 by Posit Software, PBC.

import * as fs from "fs/promises";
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

type DirEntry = { name: string; isDir: boolean };

export class RShinyDetector implements ContentTypeDetector {
  async inferType(
    baseDir: string,
    entrypoint?: string,
  ): Promise<PartialConfig[]> {
    if (entrypoint && !entrypoint.toLowerCase().endsWith(".r")) {
      return [];
    }

    // Map lowercased names to the on-disk entry, so that the files list and
    // entrypoint use the spelling found on disk.
    const entries = new Map<string, DirEntry>();
    try {
      const dirents = await fs.readdir(baseDir, { withFileTypes: true });
      for (const d of dirents) {
        entries.set(d.name.toLowerCase(), {
          name: d.name,
          isDir: d.isDirectory(),
        });
      }
    } catch (err) {
      logger.debug(`[rshiny] unable to read directory ${baseDir}: ${err}`);
      return [];
    }

    const findFile = (name: string) => {
      const entry = entries.get(name);
      return entry && !entry.isDir ? entry.name : undefined;
    };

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
        const entry = entries.get(companion.name);
        if (entry && entry.isDir === companion.isDir) {
          files.push(`/${entry.name}`);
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
