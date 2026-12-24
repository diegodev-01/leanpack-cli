import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createBrokenBundleFixture,
  createBundleFixture,
  createCopyFixture,
  respondAccessDenied,
  runCli,
  startFakeS3,
} from "./helpers/cli.js";

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanpack-cli-it2-"));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Crea un directorio privado por prueba para que nada se escriba en el repo. */
function makeCaseDir(name: string): string {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("CLI: modo bundle vs copy", () => {
  it("proyecto con entry point: modo bundle con ahorro calculado contra la base", async () => {
    const caseDir = makeCaseDir("bundle");
    const project = path.join(caseDir, "proyecto");
    createBundleFixture(project);
    const reportPath = path.join(caseDir, "report.json");

    const result = await runCli([
      project,
      "--no-upload",
      "--out",
      path.join(caseDir, "out"),
      "--json",
      reportPath,
    ]);

    expect(result.status).toBe(0);
    const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    expect(report.mode).toBe("bundle");
    expect(report.baselineBytes).toBeGreaterThan(0);
    expect(typeof report.reductionVsBaselinePercent).toBe("number");
    expect(typeof report.savedVsBaselineBytes).toBe("number");
    expect(report.optimizedBytes).toBeGreaterThan(0);
    expect(report.unzippedBytes).toBeGreaterThan(0);
    expect(fs.existsSync(report.artifactPath)).toBe(true);
    expect(report.s3.uploaded).toBe(false);
    expect(result.stdout).not.toContain("Modo copy sin --install-prod");
  }, 40_000);

  it("proyecto sin entry points: modo copy sin comparación contra la base", async () => {
    const caseDir = makeCaseDir("copy");
    const project = path.join(caseDir, "proyecto");
    createCopyFixture(project);
    const reportPath = path.join(caseDir, "report.json");

    const result = await runCli([
      project,
      "--no-upload",
      "--out",
      path.join(caseDir, "out"),
      "--json",
      reportPath,
    ]);

    expect(result.status).toBe(0);
    const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    expect(report.mode).toBe("copy");
    expect(report.reductionVsBaselinePercent).toBeNull();
    expect(report.savedVsBaselineBytes).toBeNull();
    expect(report.optimizedBytes).toBeGreaterThan(0);
    expect(report.unzippedBytes).toBeGreaterThan(0);
    expect(fs.existsSync(report.artifactPath)).toBe(true);
    expect(result.stdout).toContain("Modo copy sin --install-prod");
  }, 40_000);
});

describe("CLI: --json - (reporte por stdout)", () => {
  it("éxito: stdout es un único JSON válido y el progreso va a stderr", async () => {
    const caseDir = makeCaseDir("stdout-ok");
    const project = path.join(caseDir, "proyecto");
    createBundleFixture(project);

    const result = await runCli([
      project,
      "--no-upload",
      "--out",
      path.join(caseDir, "out"),
      "--json",
      "-",
    ]);

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.mode).toBe("bundle");
    expect(report.s3.uploaded).toBe(false);
    expect(result.stderr).toContain("Optimización");
    expect(result.stderr).toContain("Proyecto:");
  }, 40_000);

  it("falla por --max-mb: stdout sigue siendo un único JSON válido y el error va a stderr", async () => {
    const caseDir = makeCaseDir("stdout-fail");
    const project = path.join(caseDir, "proyecto");
    createBundleFixture(project);
    const s3 = await startFakeS3(respondAccessDenied);

    try {
      const result = await runCli(
        [
          project,
          "--bucket",
          "b",
          "--max-mb",
          "0.000001",
          "--out",
          path.join(caseDir, "out"),
          "--json",
          "-",
        ],
        { env: { AWS_ENDPOINT_URL_S3: s3.endpoint } },
      );

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout);
      expect(report.s3.uploaded).toBe(false);
      expect(report.s3).not.toHaveProperty("error");
      expect(result.stderr).toContain("excede el límite --max-mb");
      expect(s3.requests).toHaveLength(0);
    } finally {
      await s3.close();
    }
  }, 40_000);
});

// os.tmpdir() respeta TMPDIR en POSIX, así que el proceso hijo crea sus
// directorios leanpack-zip-* y leanpack-bundle-* dentro del directorio privado.
// Se ignoran otras entradas (p. ej. la caché de tsx).
describe.skipIf(process.platform === "win32")(
  "CLI: limpieza de temporales en finally",
  () => {
    function leanpackTempEntries(privateTmp: string): string[] {
      return fs
        .readdirSync(privateTmp)
        .filter(
          (name) =>
            name.startsWith("leanpack-zip-") ||
            name.startsWith("leanpack-bundle-"),
        );
    }

    function setup(name: string) {
      const caseDir = makeCaseDir(name);
      const privateTmp = path.join(caseDir, "tmp");
      fs.mkdirSync(privateTmp);
      return {
        caseDir,
        privateTmp,
        out: path.join(caseDir, "out"),
        project: path.join(caseDir, "proyecto"),
      };
    }

    it("éxito con --no-upload: no quedan temporales", async () => {
      const { project, out, privateTmp } = setup("tmp-ok");
      createBundleFixture(project);

      const result = await runCli([project, "--no-upload", "--out", out], {
        env: { TMPDIR: privateTmp },
      });

      expect(result.status).toBe(0);
      expect(leanpackTempEntries(privateTmp)).toEqual([]);
    }, 40_000);

    it("excede --max-mb: no quedan temporales", async () => {
      const { project, out, privateTmp } = setup("tmp-limite");
      createBundleFixture(project);
      const s3 = await startFakeS3(respondAccessDenied);

      try {
        const result = await runCli(
          [project, "--bucket", "b", "--max-mb", "0.000001", "--out", out],
          { env: { TMPDIR: privateTmp, AWS_ENDPOINT_URL_S3: s3.endpoint } },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("excede el límite --max-mb");
        expect(leanpackTempEntries(privateTmp)).toEqual([]);
      } finally {
        await s3.close();
      }
    }, 40_000);

    it("falla la subida a S3: no quedan temporales", async () => {
      const { project, out, privateTmp } = setup("tmp-s3");
      createBundleFixture(project);
      const s3 = await startFakeS3(respondAccessDenied);

      try {
        const result = await runCli(
          [project, "--bucket", "b", "--out", out],
          { env: { TMPDIR: privateTmp, AWS_ENDPOINT_URL_S3: s3.endpoint } },
        );

        expect(result.status).toBe(1);
        expect(result.stdout).toContain("Error al subir a S3:");
        expect(leanpackTempEntries(privateTmp)).toEqual([]);
      } finally {
        await s3.close();
      }
    }, 40_000);

    it("falla la construcción del bundle: no quedan temporales", async () => {
      const { project, out, privateTmp } = setup("tmp-build");
      createBrokenBundleFixture(project);

      const result = await runCli([project, "--no-upload", "--out", out], {
        env: { TMPDIR: privateTmp },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Error al ejecutar el comando");
      expect(leanpackTempEntries(privateTmp)).toEqual([]);
    }, 40_000);
  },
);
