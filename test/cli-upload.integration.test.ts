import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createBundleFixture,
  respondAccessDenied,
  runCli,
  startFakeS3,
} from "./helpers/cli.js";

describe("CLI: reporte JSON ante fallos de límite o de subida", () => {
  let tmpDir: string;
  let fixtureDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanpack-cli-it-"));
    fixtureDir = path.join(tmpDir, "proyecto");
    createBundleFixture(fixtureDir);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function run(args: string[], endpoint: string) {
    return runCli(
      [fixtureDir, "--out", path.join(tmpDir, "out"), ...args],
      { env: { AWS_ENDPOINT_URL_S3: endpoint } },
    );
  }

  it("excede --max-mb: sale con 1, omite la subida y escribe el reporte sin s3.error", async () => {
    const s3 = await startFakeS3(respondAccessDenied);
    try {
      const reportPath = path.join(tmpDir, "limite.json");
      const result = await run(
        ["--bucket", "b", "--max-mb", "0.000001", "--json", reportPath],
        s3.endpoint,
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("excede el límite --max-mb");
      expect(result.stdout).toContain(
        "Subida a S3 omitida: el paquete excede --max-mb.",
      );
      // Ninguna petición llegó a S3.
      expect(s3.requests).toHaveLength(0);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
      expect(report.s3.uploaded).toBe(false);
      expect(report.s3.uri).toBeNull();
      expect(report.s3).not.toHaveProperty("error");
    } finally {
      await s3.close();
    }
  }, 40_000);

  it("falla la subida a S3: sale con 1 y el reporte conserva s3.error", async () => {
    const s3 = await startFakeS3(respondAccessDenied);
    try {
      const reportPath = path.join(tmpDir, "subida.json");
      const result = await run(["--bucket", "b", "--json", reportPath], s3.endpoint);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Error al subir a S3:");
      expect(s3.requests.filter((r) => r.method === "PUT").length).toBeGreaterThanOrEqual(1);

      const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
      expect(report.s3.uploaded).toBe(false);
      expect(report.s3.bucket).toBe("b");
      expect(report.s3.uri).toBeNull();
      expect(report.s3.error.message).toContain("Error al subir s3://b/");
      expect(report.s3.error.statusCode).toBe(403);
      expect(report.s3.error.code).toBe("AccessDenied");
    } finally {
      await s3.close();
    }
  }, 40_000);

  it("endpoint de S3 inalcanzable: sale con 1 y s3.error sin statusCode HTTP", async () => {
    const reportPath = path.join(tmpDir, "inalcanzable.json");
    const result = await run(
      ["--bucket", "b", "--json", reportPath],
      "http://127.0.0.1:9",
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Error al subir a S3:");

    const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    expect(report.s3.uploaded).toBe(false);
    expect(report.s3.error.message).toContain("Error al subir s3://b/");
    expect(report.s3.error.statusCode).toBeNull();
  }, 40_000);
});
