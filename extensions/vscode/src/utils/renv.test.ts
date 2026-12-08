// Copyright (C) 2026 by Posit Software, PBC.

import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showWarningMessage: vi.fn(),
  isRenvInstalled: vi.fn(),
  installRenv: vi.fn(),
  getPositronRPackageManager: vi.fn(),
}));

vi.mock("vscode", () => ({
  ProgressLocation: { Notification: 15 },
  window: {
    showWarningMessage: mocks.showWarningMessage,
    withProgress: (_opts: unknown, task: () => Promise<unknown>) => task(),
  },
}));

vi.mock("../interpreters/rPackages", () => ({
  isRenvInstalled: mocks.isRenvInstalled,
  installRenv: mocks.installRenv,
  repoURLFromOptions: () => "https://repo.example.com",
}));

vi.mock("./vscode", () => ({
  getPositronRPackageManager: mocks.getPositronRPackageManager,
}));

import { ensureRenvInstalled } from "./renv";

const rPath = "/opt/R/bin/R";
const cwd = "/my project";

describe("ensureRenvInstalled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.installRenv.mockResolvedValue(undefined);
    mocks.getPositronRPackageManager.mockResolvedValue(undefined);
  });

  test("does nothing when renv is installed", async () => {
    mocks.isRenvInstalled.mockResolvedValue(true);

    await ensureRenvInstalled(rPath, cwd);

    expect(mocks.isRenvInstalled).toHaveBeenCalledWith(rPath, cwd);
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
  });

  test("throws without installing when the user declines", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue(undefined);

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow(
      "The renv R package is required",
    );
    expect(mocks.installRenv).not.toHaveBeenCalled();
    expect(mocks.getPositronRPackageManager).not.toHaveBeenCalled();
  });

  test("installs through a matching Positron session", async () => {
    mocks.isRenvInstalled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    const packageManager = {
      installPackages: vi.fn().mockResolvedValue(undefined),
    };
    mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

    await ensureRenvInstalled(rPath, cwd);

    expect(mocks.getPositronRPackageManager).toHaveBeenCalledWith(rPath);
    expect(packageManager.installPackages).toHaveBeenCalledWith([
      { name: "renv" },
    ]);
    expect(mocks.installRenv).not.toHaveBeenCalled();
  });

  test("installs with R when there is no Positron session", async () => {
    mocks.isRenvInstalled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.showWarningMessage.mockResolvedValue("Install renv");

    await ensureRenvInstalled(rPath, cwd);

    expect(mocks.installRenv).toHaveBeenCalledWith(
      rPath,
      cwd,
      "https://repo.example.com",
    );
  });

  test("throws when renv is still missing after installation", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow(
      `the R interpreter at ${rPath} can't load it`,
    );
  });

  test("propagates installation errors", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    mocks.installRenv.mockRejectedValue(new Error("no network"));

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow("no network");
  });
});
