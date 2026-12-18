// Copyright (C) 2026 by Posit Software, PBC.

// Contract: open_connect.ts → window.showInputBox, commands.executeCommand

import { describe, it, expect, beforeEach, vi } from "vitest";
import { window, workspace, commands, Uri } from "vscode";
import type { PublisherState } from "src/state";

// Mock internal dependencies
vi.mock("src/logging", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("src/connect_content_folder", () => ({
  normalizeServerUrl: vi.fn((url: string) => {
    try {
      return new URL(url).origin;
    } catch {
      return "";
    }
  }),
  prepareConnectContentFolder: vi.fn(
    async () => "/storage/connect_example_com/test-guid__1",
  ),
}));

const {
  promptOpenConnectContent,
  handleConnectUri,
  openConnectContentWorkspace,
} = await import("src/open_connect");
const { prepareConnectContentFolder } =
  await import("src/connect_content_folder");

const storageDir = "/storage";
const stateReady = Promise.resolve({} as PublisherState);

function makeConnectUri(
  path = "/connect",
  query = "server=https%3A%2F%2Fconnect.example.com&content=test-guid",
) {
  return {
    path,
    query,
    scheme: "vscode",
    authority: "posit.publisher",
    fsPath: path,
    fragment: "",
    with: vi.fn(),
    toString: () =>
      `vscode://posit.publisher${path}${query ? "?" + query : ""}`,
  };
}

describe("open-connect contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("promptOpenConnectContent", () => {
    it("calls window.showInputBox for server URL with ignoreFocusOut", async () => {
      vi.mocked(window.showInputBox).mockResolvedValueOnce(undefined);

      await promptOpenConnectContent(storageDir, stateReady);

      expect(window.showInputBox).toHaveBeenCalledWith({
        prompt: "Connect server URL",
        ignoreFocusOut: true,
      });
    });

    it("calls window.showInputBox for content GUID after server URL", async () => {
      vi.mocked(window.showInputBox)
        .mockResolvedValueOnce("https://connect.example.com")
        .mockResolvedValueOnce(undefined);

      await promptOpenConnectContent(storageDir, stateReady);

      expect(window.showInputBox).toHaveBeenCalledTimes(2);
      expect(window.showInputBox).toHaveBeenNthCalledWith(2, {
        prompt: "Connect content GUID",
        ignoreFocusOut: true,
      });
    });

    it("exits early if user cancels server URL input", async () => {
      vi.mocked(window.showInputBox).mockResolvedValueOnce(undefined);

      await promptOpenConnectContent(storageDir, stateReady);

      expect(window.showInputBox).toHaveBeenCalledTimes(1);
    });

    it("exits early if user cancels content GUID input", async () => {
      vi.mocked(window.showInputBox)
        .mockResolvedValueOnce("https://connect.example.com")
        .mockResolvedValueOnce(undefined);

      await promptOpenConnectContent(storageDir, stateReady);

      expect(commands.executeCommand).not.toHaveBeenCalled();
    });
  });

  describe("openConnectContentWorkspace", () => {
    const openWithFolder = async (uri: object) => {
      const origFolders = workspace.workspaceFolders;
      workspace.workspaceFolders = [{ index: 0, name: "x", uri }] as any;
      try {
        await openConnectContentWorkspace(storageDir, stateReady);
      } finally {
        workspace.workspaceFolders = origFolders;
      }
    };

    it.each([
      ["https@connect.example.com", "https://connect.example.com"],
      ["http@localhost:3939", "http://localhost:3939"],
    ])(
      "opens the local folder for a connect-content://%s workspace folder",
      async (authority, server) => {
        await openWithFolder({
          scheme: "connect-content",
          authority,
          path: "/test-guid",
        });

        expect(prepareConnectContentFolder).toHaveBeenCalledWith(
          storageDir,
          stateReady,
          server,
          "test-guid",
        );
        expect(commands.executeCommand).toHaveBeenCalledWith(
          "vscode.openFolder",
          expect.objectContaining({ scheme: "file" }),
          { forceReuseWindow: true, forceNewWindow: false },
        );
      },
    );

    it("does nothing for a regular file workspace folder", async () => {
      await openWithFolder({ scheme: "file", authority: "", path: "/work" });

      expect(prepareConnectContentFolder).not.toHaveBeenCalled();
      expect(commands.executeCommand).not.toHaveBeenCalled();
    });
  });

  describe("handleConnectUri", () => {
    it.each([
      ["an empty window", []],
      ["a window with folders open", [{ index: 0, name: "x" }]],
    ])(
      "opens the folder in the current window as a single folder in %s",
      async (_, folders) => {
        const origFolders = workspace.workspaceFolders;
        workspace.workspaceFolders = folders as any;

        try {
          await handleConnectUri(
            makeConnectUri() as any,
            storageDir,
            stateReady,
          );
        } finally {
          workspace.workspaceFolders = origFolders;
        }

        expect(Uri.file).toHaveBeenCalledWith(
          "/storage/connect_example_com/test-guid__1",
        );
        expect(commands.executeCommand).toHaveBeenCalledWith(
          "vscode.openFolder",
          expect.objectContaining({
            scheme: "file",
            fsPath: "/storage/connect_example_com/test-guid__1",
          }),
          { forceReuseWindow: true, forceNewWindow: false },
        );
      },
    );

    it("ignores URIs that are not /connect", async () => {
      await handleConnectUri(
        makeConnectUri("/something-else", "") as any,
        storageDir,
        stateReady,
      );

      expect(commands.executeCommand).not.toHaveBeenCalled();
    });
  });
});
