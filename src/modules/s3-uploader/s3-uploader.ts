import fs from "node:fs";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { MaxSizeExceededError, MB } from "../validation/size-limit.js";

export interface UploadToS3Params {
  filePath: string;
  bucket: string;
  key: string;
  region?: string;
  /** Maximum allowed size in bytes; if the file exceeds it, S3 is not called. */
  maxBytes?: number;
  /** Defaults to "application/zip". */
  contentType?: string;
  /** Injected client (tests). If provided, uploadToS3 does not destroy it. */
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
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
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
  if (!bucket.trim()) {
    throw new S3UploadError("S3 bucket name cannot be empty.", {
      bucket,
      key,
    });
  }
  if (!key.trim()) {
    throw new S3UploadError("S3 key cannot be empty.", {
      bucket,
      key,
    });
  }

  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch (error) {
    const message = isErrnoCode(error, "ENOENT")
      ? `File to upload not found: ${filePath}`
      : `Could not read file to upload: ${filePath}: ${describeError(error)}`;
    throw new S3UploadError(message, { bucket, key, cause: error });
  }
  if (!stats.isFile()) {
    throw new S3UploadError(
      `Path to upload is not a regular file: ${filePath}`,
      { bucket, key },
    );
  }
  const fileSize = stats.size;

  // Nothing touches the network or opens the file until the size check passes.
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
      `Failed to upload s3://${bucket}/${key}: ${describeError(error)}`,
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
