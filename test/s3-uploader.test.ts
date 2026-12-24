import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  S3UploadError,
  uploadToS3,
} from "../src/modules/s3-uploader/s3-uploader.js";
import { MaxSizeExceededError, MB } from "../src/modules/validation/size-limit.js";

function createFakeClient() {
  const send = vi.fn();
  const destroy = vi.fn();
  return { send, destroy, client: { send, destroy } as unknown as S3Client };
}

describe("uploadToS3", () => {
  let tmpDir: string;
  let zipPath: string;
  const content = Buffer.alloc(2048, 1);

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "leanpack-test-"));
    zipPath = path.join(tmpDir, "pkg.zip");
    await fs.promises.writeFile(zipPath, content);
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("envía PutObjectCommand con Bucket, Key, ContentType y ContentLength", async () => {
    const { client, send } = createFakeClient();
    send.mockResolvedValue({});

    await expect(
      uploadToS3({ filePath: zipPath, bucket: "mi-bucket", key: "a/pkg.zip", client }),
    ).resolves.toBeUndefined();

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({
      Bucket: "mi-bucket",
      Key: "a/pkg.zip",
      ContentType: "application/zip",
      ContentLength: content.length,
    });
  });

  it("permite sobrescribir el ContentType", async () => {
    const { client, send } = createFakeClient();
    send.mockResolvedValue({});

    await uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      contentType: "application/octet-stream",
      client,
    });

    const command = send.mock.calls[0]?.[0] as PutObjectCommand;
    expect(command.input.ContentType).toBe("application/octet-stream");
  });

  it("rechaza con MaxSizeExceededError sin llamar a send si excede maxBytes", async () => {
    const { client, send } = createFakeClient();

    const promise = uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      maxBytes: content.length - 1,
      client,
    });

    await expect(promise).rejects.toBeInstanceOf(MaxSizeExceededError);
    await expect(promise).rejects.toMatchObject({
      sizeBytes: content.length,
      maxMb: (content.length - 1) / MB,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("sube cuando el tamaño es exactamente maxBytes", async () => {
    const { client, send } = createFakeClient();
    send.mockResolvedValue({});

    await uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      maxBytes: content.length,
      client,
    });

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rechaza con S3UploadError si el archivo no existe", async () => {
    const { client, send } = createFakeClient();
    const missing = path.join(tmpDir, "no-existe.zip");

    const promise = uploadToS3({ filePath: missing, bucket: "b", key: "k", client });

    await expect(promise).rejects.toBeInstanceOf(S3UploadError);
    await expect(promise).rejects.toThrow(
      `No se encontró el archivo a subir: ${missing}`,
    );
    await expect(promise).rejects.toHaveProperty("cause");
    expect(send).not.toHaveBeenCalled();
  });

  it("rechaza con S3UploadError si la ruta no es un archivo regular", async () => {
    const { client, send } = createFakeClient();

    await expect(
      uploadToS3({ filePath: tmpDir, bucket: "b", key: "k", client }),
    ).rejects.toBeInstanceOf(S3UploadError);
    expect(send).not.toHaveBeenCalled();
  });

  it("envuelve los errores del SDK en S3UploadError", async () => {
    const { client, send } = createFakeClient();
    const sdkError = Object.assign(new Error("Access Denied"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403 },
    });
    send.mockRejectedValue(sdkError);

    const promise = uploadToS3({
      filePath: zipPath,
      bucket: "mi-bucket",
      key: "a/pkg.zip",
      client,
    });

    await expect(promise).rejects.toBeInstanceOf(S3UploadError);
    const error = (await promise.catch((e: unknown) => e)) as S3UploadError;
    expect(error.statusCode).toBe(403);
    expect(error.code).toBe("AccessDenied");
    expect(error.cause).toBe(sdkError);
    expect(error.bucket).toBe("mi-bucket");
    expect(error.key).toBe("a/pkg.zip");
    expect(error.message).toBe(
      "Error al subir s3://mi-bucket/a/pkg.zip: Access Denied",
    );
  });

  it("no destruye el cliente inyectado", async () => {
    const { client, send, destroy } = createFakeClient();
    send.mockResolvedValue({});
    await uploadToS3({ filePath: zipPath, bucket: "b", key: "k", client });

    send.mockRejectedValue(new Error("boom"));
    await expect(
      uploadToS3({ filePath: zipPath, bucket: "b", key: "k", client }),
    ).rejects.toBeInstanceOf(S3UploadError);

    expect(destroy).not.toHaveBeenCalled();
  });

  it.each([
    ["bucket vacío", "   ", "k"],
    ["key vacía", "b", "  "],
  ])("rechaza sin llamar a send con %s", async (_label, bucket, key) => {
    const { client, send } = createFakeClient();

    await expect(
      uploadToS3({ filePath: zipPath, bucket, key, client }),
    ).rejects.toBeInstanceOf(S3UploadError);
    expect(send).not.toHaveBeenCalled();
  });

  it("sube cuando maxBytes es mayor que el archivo y envía el ContentLength correcto", async () => {
    const { client, send } = createFakeClient();
    send.mockResolvedValue({});

    await uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      maxBytes: content.length * 10,
      client,
    });

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]?.[0] as PutObjectCommand;
    expect(command.input.ContentLength).toBe(content.length);
  });

  it("destruye el stream de lectura cuando send rechaza", async () => {
    const { client, send } = createFakeClient();
    send.mockRejectedValue(new Error("boom"));
    const spy = vi.spyOn(fs, "createReadStream");

    try {
      await expect(
        uploadToS3({ filePath: zipPath, bucket: "b", key: "k", client }),
      ).rejects.toBeInstanceOf(S3UploadError);

      expect(spy).toHaveBeenCalledTimes(1);
      const stream = spy.mock.results[0]?.value as fs.ReadStream;
      expect(stream.destroyed).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("envuelve rechazos que no son Error usando String(error) y conserva la causa", async () => {
    const { client, send } = createFakeClient();
    send.mockRejectedValue("timeout");

    const error = (await uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      client,
    }).catch((e: unknown) => e)) as S3UploadError;

    expect(error).toBeInstanceOf(S3UploadError);
    expect(error.message).toBe("Error al subir s3://b/k: timeout");
    expect(error.statusCode).toBeUndefined();
    expect(error.cause).toBe("timeout");
  });

  it("usa el name del error cuando el mensaje está vacío", async () => {
    const { client, send } = createFakeClient();
    const sdkError = Object.assign(new Error(""), { name: "NoSuchBucket" });
    send.mockRejectedValue(sdkError);

    const error = (await uploadToS3({
      filePath: zipPath,
      bucket: "b",
      key: "k",
      client,
    }).catch((e: unknown) => e)) as S3UploadError;

    expect(error).toBeInstanceOf(S3UploadError);
    expect(error.message).toMatch(/: NoSuchBucket$/);
    expect(error.code).toBe("NoSuchBucket");
  });

  it("informa un mensaje específico cuando la ruta no es un archivo regular", async () => {
    const { client, send } = createFakeClient();

    const error = (await uploadToS3({
      filePath: tmpDir,
      bucket: "b",
      key: "k",
      client,
    }).catch((e: unknown) => e)) as S3UploadError;

    expect(error).toBeInstanceOf(S3UploadError);
    expect(error.message).toBe(
      `La ruta a subir no es un archivo regular: ${tmpDir}`,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("informa un mensaje distinto de 'no encontrado' ante otros errores de stat", async () => {
    const { client, send } = createFakeClient();
    const eacces = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const spy = vi.spyOn(fs.promises, "stat").mockRejectedValue(eacces);

    try {
      const error = (await uploadToS3({
        filePath: zipPath,
        bucket: "b",
        key: "k",
        client,
      }).catch((e: unknown) => e)) as S3UploadError;

      expect(error).toBeInstanceOf(S3UploadError);
      expect(error.message).toBe(
        `No se pudo leer el archivo a subir: ${zipPath}: permission denied`,
      );
      expect(error.cause).toBe(eacces);
      expect(send).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("valida bucket y key antes de consultar el archivo", async () => {
    const { client, send } = createFakeClient();
    const missing = path.join(tmpDir, "no-existe.zip");

    await expect(
      uploadToS3({ filePath: missing, bucket: "  ", key: "k", client }),
    ).rejects.toThrow("El nombre del bucket de S3 no puede estar vacío.");
    await expect(
      uploadToS3({ filePath: missing, bucket: "b", key: "", client }),
    ).rejects.toThrow("La clave (key) de S3 no puede estar vacía.");
    expect(send).not.toHaveBeenCalled();
  });
});
