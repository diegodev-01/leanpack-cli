import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s3Mock = vi.hoisted(() => ({
  constructed: vi.fn(),
  send: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  const original = await importOriginal<typeof import("@aws-sdk/client-s3")>();
  // Constructor espía: registra cada instancia y reemplaza send/destroy.
  const SpyS3Client = vi.fn(function (this: unknown, config?: unknown) {
    s3Mock.constructed(config);
    return { send: s3Mock.send, destroy: s3Mock.destroy };
  });
  return { ...original, S3Client: SpyS3Client };
});

import {
  S3UploadError,
  uploadToS3,
} from "../src/modules/s3-uploader/s3-uploader.js";
import { MaxSizeExceededError } from "../src/modules/validation/size-limit.js";

describe("uploadToS3 sin cliente inyectado", () => {
  let tmpDir: string;
  let zipPath: string;
  const content = Buffer.alloc(2048, 1);

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "leanpack-test-"),
    );
    zipPath = path.join(tmpDir, "pkg.zip");
    await fs.promises.writeFile(zipPath, content);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("falla por tamaño sin crear el S3Client ni abrir el archivo", async () => {
    const createReadStream = vi.spyOn(fs, "createReadStream");

    await expect(
      uploadToS3({
        filePath: zipPath,
        bucket: "b",
        key: "k",
        maxBytes: content.length - 1,
      }),
    ).rejects.toBeInstanceOf(MaxSizeExceededError);

    expect(s3Mock.constructed).not.toHaveBeenCalled();
    expect(createReadStream).not.toHaveBeenCalled();
    expect(s3Mock.send).not.toHaveBeenCalled();
  });

  it("destruye el cliente interno una vez cuando send rechaza", async () => {
    s3Mock.send.mockRejectedValue(new Error("boom"));

    await expect(
      uploadToS3({ filePath: zipPath, bucket: "b", key: "k" }),
    ).rejects.toBeInstanceOf(S3UploadError);

    expect(s3Mock.constructed).toHaveBeenCalledTimes(1);
    expect(s3Mock.send).toHaveBeenCalledTimes(1);
    expect(s3Mock.destroy).toHaveBeenCalledTimes(1);
  });
});
