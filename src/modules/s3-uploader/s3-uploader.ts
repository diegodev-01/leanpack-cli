import fs from "node:fs";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { MaxSizeExceededError, MB } from "../validation/size-limit.js";

export interface UploadToS3Params {
  filePath: string;
  bucket: string;
  key: string;
  region?: string;
  /** Tamaño máximo permitido en bytes; si el archivo lo excede no se llama a S3. */
  maxBytes?: number;
  /** Por defecto "application/zip". */
  contentType?: string;
  /** Cliente inyectado (tests). Si se pasa, uploadToS3 no lo destruye. */
  client?: S3Client;
}

export interface S3UploadErrorOptions {
  bucket: string;
  key: string;
  statusCode?: number;
  code?: string;
  cause?: unknown;
}

export class S3UploadError extends Error {
  readonly bucket: string;
  readonly key: string;
  readonly statusCode?: number;
  readonly code?: string;

  constructor(
    message: string,
    { bucket, key, statusCode, code, cause }: S3UploadErrorOptions,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "S3UploadError";
    this.bucket = bucket;
    this.key = key;
    if (statusCode !== undefined) this.statusCode = statusCode;
    if (code !== undefined) this.code = code;
  }
}

interface SdkErrorLike {
  name?: string;
  message?: string;
  $metadata?: { httpStatusCode?: number };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function uploadToS3({
  filePath,
  bucket,
  key,
  region,
  maxBytes,
  contentType = "application/zip",
  client: injectedClient,
}: UploadToS3Params): Promise<void> {
  let fileSize: number;
  try {
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) {
      throw new Error("No es un archivo regular.");
    }
    fileSize = stats.size;
  } catch (error) {
    throw new S3UploadError(`No se encontró el archivo a subir: ${filePath}`, {
      bucket,
      key,
      cause: error,
    });
  }

  if (!bucket.trim()) {
    throw new S3UploadError("El nombre del bucket de S3 no puede estar vacío.", {
      bucket,
      key,
    });
  }
  if (!key.trim()) {
    throw new S3UploadError("La clave (key) de S3 no puede estar vacía.", {
      bucket,
      key,
    });
  }

  if (maxBytes !== undefined && fileSize > maxBytes) {
    throw new MaxSizeExceededError(fileSize, maxBytes / MB);
  }

  const client =
    injectedClient ?? new S3Client({ ...(region ? { region } : {}) });
  let bodyStream: fs.ReadStream | undefined;

  try {
    bodyStream = fs.createReadStream(filePath);
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bodyStream,
        ContentType: contentType,
        ContentLength: fileSize,
      }),
    );
  } catch (error) {
    const sdkError = (error ?? {}) as SdkErrorLike;
    throw new S3UploadError(
      `Error al subir s3://${bucket}/${key}: ${describeError(error)}`,
      {
        bucket,
        key,
        statusCode: sdkError.$metadata?.httpStatusCode,
        code: sdkError.name,
        cause: error,
      },
    );
  } finally {
    bodyStream?.destroy();
    if (!injectedClient) client.destroy();
  }
}
