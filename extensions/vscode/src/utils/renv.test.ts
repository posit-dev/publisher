// Copyright (C) 2026 by Posit Software, PBC.

import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showWarningMessage: vi.fn(),
  isRenvInstalled: vi.fn(),
  installRenv: vi.fn(),
  getPositronRPackageManager: vi.fn(),
}));

// A minimal CancellationTokenSource. vi.mock factories are hoisted, so the
// class must be defined in vi.hoisted too.
const { FakeTokenSource } = vi.hoisted(() => {
  class FakeTokenSource {
    private listeners: Array<() => void> = [];
    isCancellationRequested = false;
    token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        this.listeners.push(listener);
        return {
          dispose: () => {
            this.listeners = this.listeners.filter((l) => l !== listener);
          },
        };
      },
    };
    cancel() {
      this.token.isCancellationRequested = true;
      this.listeners.forEach((l) => l());
    }
    dispose() {}
  }
  return { FakeTokenSource };
});
type FakeTokenSource = InstanceType<typeof FakeTokenSource>;

// The token handed to the progress task, so tests can cancel from the
// notification.
let progressTokenSource: FakeTokenSource;

vi.mock("vscode", () => ({
  CancellationTokenSource: FakeTokenSource,
  ProgressLocation: { Window: 10, Notification: 15 },
  window: {
    showWarningMessage: mocks.showWarningMessage,
    withProgress: (
      _opts: unknown,
      task: (progress: unknown, token: unknown) => Promise<unknown>,
    ) => {
      progressTokenSource = new FakeTokenSource();
      return task({}, progressTokenSource.token);
    },
  },
}));

vi.mock("../interpreters/rPackages", () => ({
  isRenvInstalled: mocks.isRenvInstalled,
  installRenv: mocks.installRenv,
  installRepoURLFromOptions: () => "https://repo.example.com",
}));

vi.mock("../logging", () => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock("./vscode", () => ({
  getPositronRPackageManager: mocks.getPositronRPackageManager,
}));

import { ensureRenvInstalled, RenvInstallDeclinedError } from "./renv";

const rPath = "/opt/R/bin/R";
const cwd = "/my project";

describe("ensureRenvInstalled", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.installRenv.mockResolvedValue(undefined);
    mocks.getPositronRPackageManager.mockResolvedValue(undefined);
  });

  test("does nothing when renv is installed", async () => {
    mocks.isRenvInstalled.mockResolvedValue(true);

    await ensureRenvInstalled(rPath, cwd);

    expect(mocks.isRenvInstalled).toHaveBeenCalledWith(rPath, cwd, undefined);
    expect(mocks.showWarningMessage).not.toHaveBeenCalled();
  });

  test("passes the deploy's signal to the renv check", async () => {
    mocks.isRenvInstalled.mockResolvedValue(true);
    const deploy = new AbortController();

    await ensureRenvInstalled(rPath, cwd, undefined, deploy.signal);

    expect(mocks.isRenvInstalled).toHaveBeenCalledWith(
      rPath,
      cwd,
      deploy.signal,
    );
  });

  test("throws without installing when the user declines", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue(undefined);

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toBeInstanceOf(
      RenvInstallDeclinedError,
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
    expect(packageManager.installPackages).toHaveBeenCalledWith(
      [{ name: "renv" }],
      expect.objectContaining({
        onCancellationRequested: expect.any(Function),
      }),
    );
    expect(mocks.installRenv).not.toHaveBeenCalled();
  });

  test("falls back to R when the session installs where R can't see it", async () => {
    // Missing before, and still missing after, the session install.
    mocks.isRenvInstalled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    const packageManager = {
      installPackages: vi.fn().mockResolvedValue(undefined),
    };
    mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

    await ensureRenvInstalled(rPath, cwd);

    expect(packageManager.installPackages).toHaveBeenCalled();
    expect(mocks.installRenv).toHaveBeenCalledWith(
      rPath,
      cwd,
      "https://repo.example.com",
      expect.any(AbortSignal),
    );
  });

  test("falls back to R when a session install never finishes", async () => {
    vi.useFakeTimers();
    try {
      mocks.isRenvInstalled
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      mocks.showWarningMessage.mockResolvedValue("Install renv");
      let sessionToken: FakeTokenSource["token"] | undefined;
      const packageManager = {
        installPackages: vi.fn(
          (_packages: unknown, token: FakeTokenSource["token"]) => {
            sessionToken = token;
            return new Promise<void>(() => {});
          },
        ),
      };
      mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

      const result = ensureRenvInstalled(rPath, cwd);
      await vi.advanceTimersByTimeAsync(300_000);
      await result;
      expect(sessionToken?.isCancellationRequested).toBe(true);
      expect(mocks.installRenv).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("doesn't install again when a timed-out session install finished anyway", async () => {
    vi.useFakeTimers();
    try {
      mocks.isRenvInstalled
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      mocks.showWarningMessage.mockResolvedValue("Install renv");
      const packageManager = {
        installPackages: vi.fn(() => new Promise<void>(() => {})),
      };
      mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

      const result = ensureRenvInstalled(rPath, cwd);
      await vi.advanceTimersByTimeAsync(300_000);
      await result;
      expect(mocks.isRenvInstalled).toHaveBeenCalledTimes(2);
      expect(mocks.installRenv).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("cancels a session install from the progress notification", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    let sessionToken: FakeTokenSource["token"] | undefined;
    const packageManager = {
      installPackages: vi.fn(
        (_packages: unknown, token: FakeTokenSource["token"]) => {
          sessionToken = token;
          progressTokenSource.cancel();
          return new Promise<void>(() => {});
        },
      ),
    };
    mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow(
      "renv installation was cancelled",
    );
    expect(sessionToken?.isCancellationRequested).toBe(true);
    expect(mocks.installRenv).not.toHaveBeenCalled();
  });

  test("passes an aborting signal to install.packages() when the deploy is cancelled", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    const deploy = new AbortController();
    let installSignal: AbortSignal | undefined;
    mocks.installRenv.mockImplementation(
      (_r: string, _cwd: string, _repo: string, signal: AbortSignal) => {
        installSignal = signal;
        deploy.abort();
        return Promise.reject(new Error("renv installation was cancelled"));
      },
    );

    await expect(
      ensureRenvInstalled(rPath, cwd, undefined, deploy.signal),
    ).rejects.toThrow("cancelled");
    expect(installSignal?.aborted).toBe(true);
  });

  test("does not install when the deploy is cancelled during the prompt", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    const deploy = new AbortController();
    mocks.showWarningMessage.mockImplementation(() => {
      deploy.abort();
      return Promise.resolve("Install renv");
    });

    await expect(
      ensureRenvInstalled(rPath, cwd, undefined, deploy.signal),
    ).rejects.toThrow("cancelled");
    expect(mocks.getPositronRPackageManager).not.toHaveBeenCalled();
    expect(mocks.installRenv).not.toHaveBeenCalled();
  });

  test("aborts the install when the deploy is cancelled just before the progress starts", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    const deploy = new AbortController();
    let installSignal: AbortSignal | undefined;
    mocks.installRenv.mockImplementation(
      (_r: string, _cwd: string, _repo: string, signal: AbortSignal) => {
        installSignal = signal;
        return Promise.reject(new Error("renv installation was cancelled"));
      },
    );
    // Abort just before the progress task adds its abort listener, so the
    // listener never fires.
    const realAdd = deploy.signal.addEventListener.bind(deploy.signal);
    vi.spyOn(deploy.signal, "addEventListener").mockImplementation(
      (...args: Parameters<AbortSignal["addEventListener"]>) => {
        deploy.abort();
        realAdd(...args);
      },
    );

    await expect(
      ensureRenvInstalled(rPath, cwd, undefined, deploy.signal),
    ).rejects.toThrow("cancelled");
    expect(installSignal?.aborted).toBe(true);
  });

  test("falls back to R when the session install fails", async () => {
    mocks.isRenvInstalled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    const packageManager = {
      installPackages: vi.fn().mockRejectedValue(new Error("pak failed")),
    };
    mocks.getPositronRPackageManager.mockResolvedValue(packageManager);

    await ensureRenvInstalled(rPath, cwd);

    expect(packageManager.installPackages).toHaveBeenCalled();
    expect(mocks.installRenv).toHaveBeenCalled();
  });

  test("fails when a new R process can't load renv after installing", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow(
      "can't load it",
    );
    expect(mocks.installRenv).toHaveBeenCalled();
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
      expect.any(AbortSignal),
    );
  });

  test("propagates installation errors", async () => {
    mocks.isRenvInstalled.mockResolvedValue(false);
    mocks.showWarningMessage.mockResolvedValue("Install renv");
    mocks.installRenv.mockRejectedValue(new Error("no network"));

    await expect(ensureRenvInstalled(rPath, cwd)).rejects.toThrow("no network");
  });
});
