// Copyright (C) 2026 by Posit Software, PBC.

import crypto from "node:crypto";
import { describe, it, expect } from "vitest";
import { Method } from "../client";
import { setupContractTest, TEST_CONTENT_ID, TEST_BUNDLE_ID } from "../helpers";

describe("UploadBundleWithMetadata", () => {
  const { client } = setupContractTest();
  // The mock server captures bodies as UTF-8 text, so use ASCII bytes to keep
  // the captured body byte-for-byte comparable with what was sent.
  const bundleData = new Uint8Array(Buffer.from("not-really-a-tarball"));
  const metadata = {
    source: "git",
    source_repo: "https://github.com/org/repo.git",
    source_branch: "main",
    source_commit: "0123456789abcdef0123456789abcdef01234567-dirty",
    source_description: "Fix the thing — with “quotes” and ünïcode",
  };

  async function upload() {
    const result = await client.call(Method.UploadBundleWithMetadata, {
      contentId: TEST_CONTENT_ID,
      bundleData,
      metadata,
    });
    expect(result.capturedRequest).not.toBeNull();
    return { result, req: result.capturedRequest! };
  }

  /** Splits a multipart/form-data body into parts (headers + content). */
  function parseMultipart(body: string, contentType: string) {
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
    expect(boundary).toBeTruthy();
    const segments = body.split(`--${boundary}`);
    // Leading preamble is empty; the last segment is the "--\r\n" terminator.
    expect(segments[0]).toBe("");
    expect(segments.at(-1)).toBe("--\r\n");
    return segments.slice(1, -1).map((segment) => {
      expect(segment.startsWith("\r\n")).toBe(true);
      expect(segment.endsWith("\r\n")).toBe(true);
      const inner = segment.slice(2, -2);
      const split = inner.indexOf("\r\n\r\n");
      return {
        headers: inner.slice(0, split),
        content: inner.slice(split + 4),
      };
    });
  }

  describe("request correctness", () => {
    it("sends POST to /__api__/v1/content/:id/bundles", async () => {
      const { req } = await upload();
      expect(req.method).toBe("POST");
      expect(req.path).toBe(`/__api__/v1/content/${TEST_CONTENT_ID}/bundles`);
    });

    it("sends multipart/form-data with a matching Content-Length", async () => {
      const { req } = await upload();
      expect(req.headers["content-type"]).toMatch(
        /^multipart\/form-data; boundary=[0-9a-f]+$/,
      );
      expect(Number(req.headers["content-length"])).toBe(
        Buffer.byteLength(req.body ?? "", "utf-8"),
      );
    });

    it("sends the MD5 of the archive alone as X-Content-Checksum", async () => {
      // For multipart uploads, Connect checks this header against the archive
      // part, not the whole request body.
      const { req } = await upload();
      expect(req.headers["x-content-checksum"]).toBe(
        crypto.createHash("md5").update(bundleData).digest("base64"),
      );
    });

    it("sends the archive part followed by the metadata part", async () => {
      const { req } = await upload();
      const parts = parseMultipart(
        req.body ?? "",
        String(req.headers["content-type"]),
      );
      expect(parts).toHaveLength(2);

      const [archive, meta] = parts;
      expect(archive!.headers).toContain(
        'Content-Disposition: form-data; name="archive"; filename="bundle.tar.gz"',
      );
      expect(archive!.content).toBe(Buffer.from(bundleData).toString("utf-8"));

      expect(meta!.headers).toBe(
        'Content-Disposition: form-data; name="metadata"',
      );
      expect(JSON.parse(meta!.content)).toEqual(metadata);
    });
  });

  describe("response parsing", () => {
    it("parses bundle ID from response", async () => {
      const { result } = await upload();
      expect(result.status).toBe("success");
      expect((result.result as { bundleId: string }).bundleId).toBe(
        TEST_BUNDLE_ID,
      );
    });
  });
});
