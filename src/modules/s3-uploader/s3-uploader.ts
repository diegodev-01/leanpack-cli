import fs from "node:fs";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface UploadToS3Params {
  filePath: string;
  bucket: string;
  key: string;
  region?: string;
}

export async function uploadToS3({
  filePath,
  bucket,
  key,
  region,
}: UploadToS3Params): Promise<void> {
  const client = new S3Client({
    ...(region ? { region } : {}),
  });

  const bodyStream = fs.createReadStream(filePath);

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bodyStream,
        ContentType: "application/zip",
      }),
    );
  } finally {
    bodyStream.destroy();
  }
}
