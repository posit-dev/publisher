// Copyright (C) 2026 by Posit Software, PBC.

import { workspace } from "vscode";

// Settings lookups shared by modules that can't import extension.ts (which
// imports them).

/** The positPublisher.verifyCertificates setting; defaults to true. */
export function verifyCertificates(): boolean {
  return (
    workspace
      .getConfiguration("positPublisher")
      .get<boolean>("verifyCertificates") ?? true
  );
}
