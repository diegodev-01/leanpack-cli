#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveEntryPoints } from "./modules/inspector/entry-points.js";
import { ProjectInspector } from "./modules/inspector/project-inspector.js";
import { createProgressBar } from "./lib/utils/progress-bar.js";
import {
  buildBundle,
  cleanupTempDir,
  createArchive,
  installProductionDeps,
  pruneUnwantedFiles,
} from "./modules/bundle-optimizer/bundle-optimizer.js";
import { collectFiles } from "./modules/bundle-optimizer/helpers/files-collecter.js";
import { S3UploadError, uploadToS3 } from "./modules/s3-uploader/s3-uploader.js";
import { decideUpload } from "./modules/s3-uploader/upload-plan.js";
import {
  assertWithinMaxMb,
  MaxSizeExceededError,
  MB,
} from "./modules/validation/size-limit.js";

export interface CliOptions {
  bucket?: string;
  prefix?: string;
  upload: boolean;
  json?: string | boolean;
  maxMb?: number;
  verbose: boolean;
  out?: string;
  help: boolean;
  externalSdk: boolean;
  installProd: boolean;
}

// Límites de Lambda en bytes, con MB binario (1024 * 1024) de size-limit.ts,
// la misma unidad que --max-mb. Solo generan avisos por pantalla: no cambian
// el código de salida, la decisión de subir a S3 ni el reporte JSON.
// El presupuesto del usuario es --max-mb: ese sí bloquea la subida y sale con 1.

// 50 MB: límite del zip al subirlo directo a Lambda (vía S3 no aplica).
const LAMBDA_ZIP_LIMIT = 50 * MB;
// 250 MB: límite descomprimido, incluyendo las capas (layers).
const LAMBDA_UNZIPPED_LIMIT = 250 * MB;

const PRUNE_PATTERNS = [
  "*.map",
  "*.d.ts",
  "*.test.*",
  "*.spec.*",
  "readme*",
  "changelog*",
  ".env",
  ".env.*",
  "leanpack-report.json",
  ".git/",
  ".leanpack/",
  ".serverless/",
];

function parseMaxMb(value: string): number {
  const parsedValue = Number(value.trim());
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new InvalidArgumentError("Debe ser un número positivo.");
  }
  return parsedValue;
}

function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(2)} MB`;
}

const program = new Command();

program
  .name("leanpack")
  .description(
    "CLI que audita, adelgaza y empaqueta proyectos serverless para AWS, y reporta cuánto peso se ahorró",
  )
  .version("1.0.0")
  .argument("[targetPath]", "Carpeta del proyecto Serverless a analizar", ".")
  .option("--bucket <bucket>", "Bucket de Amazon S3 destino")
  .option("--prefix <prefix>", "Prefijo o carpeta dentro del bucket S3", "")
  .option("--no-upload", "No subir el paquete optimizado a S3")
  .option(
    "--json [outputPath]",
    "Exportar reporte JSON (sin ruta: <proyecto>/leanpack-report.json; '-' para stdout)",
  )
  .option(
    "--max-mb <maxMb>",
    "Umbral máximo permitido en MB (código de salida 1 si excede)",
    parseMaxMb,
  )
  .option(
    "--out <dir>",
    "Carpeta donde guardar el .zip (por defecto <proyecto>/.leanpack)",
  )
  .option(
    "--no-external-sdk",
    "Incluir @aws-sdk/* dentro del bundle (por defecto se excluye)",
  )
  .option(
    "--install-prod",
    "En modo copy, instalar dependencias de producción en el paquete",
    false,
  )
  .option(
    "--verbose",
    "Mostrar información detallada durante la ejecución",
    false,
  )
  .option("--help", "Mostrar ayuda y ejemplos de uso", false)
  .action(async (targetPath: string, options: CliOptions) => {
    const resolvedPath = path.resolve(process.cwd(), targetPath);
    if (options.help) {
      program.outputHelp();
      process.exit(0);
    }

    if (
      !fs.existsSync(resolvedPath) ||
      !fs.statSync(resolvedPath).isDirectory()
    ) {
      program.error(`La ruta no existe o no es un directorio: ${resolvedPath}`);
    }

    if (options.upload && !options.bucket) {
      program.error(
        "El bucket de S3 es requerido, debes indicar --bucket <bucket> o usar --no-upload.",
      );
    } else if (!options.upload && options.bucket) {
      console.warn(
        "Advertencia: se indicó un bucket de S3 pero también --no-upload, el paquete no se subirá.",
      );
    }

    if (options.bucket) {
      const bucketName = options.bucket.trim();
      if (!bucketName) {
        program.error("El nombre del bucket de S3 no puede estar vacío.");
      }
    }

    // --- Salida -----------------------------------------------------------
    const jsonToStdout = options.json === "-";
    const out = (msg = "") =>
      jsonToStdout ? console.error(msg) : console.log(msg);
    const section = (title: string, items: string[], emptyText?: string) => {
      if (items.length === 0) {
        if (emptyText) out(`\n${emptyText}`);
        return;
      }
      out(`\n${title}`);
      for (const item of items) out(`- ${item}`);
    };

    // --- Entry points y modo (antes de inspeccionar) -----------------------
    const {
      entries: entryPoints,
      source: entrySource,
      warnings: entryWarnings,
    } = resolveEntryPoints(resolvedPath);
    const optimizerMode = entryPoints.length > 0 ? "bundle" : "copy";

    // --- Inspección ---------------------------------------------------------
    const progressBar =
      !options.verbose && !jsonToStdout && process.stdout.isTTY
        ? createProgressBar()
        : undefined;
    const inspector = new ProjectInspector(options.verbose ? 20 : 10);

    let report;
    try {
      progressBar?.update(5, "Iniciando inspección...");
      report = await inspector.inspect(resolvedPath, {
        entryPoints,
        onProgress(progress) {
          if (!progressBar) return;

          if (progress.phase === "scanning") {
            const scanPercent =
              5 + Math.min(60, (progress.fileCount / 500) * 60);
            progressBar.update(
              scanPercent,
              `Escaneando (${progress.fileCount} archivos)`,
            );
          } else {
            const measured = progress.dependenciesMeasured ?? 0;
            const depPercent = 65 + Math.min(33, (measured / 150) * 33);
            progressBar.update(depPercent, `Dependencias (${measured})`);
          }
        },
      });
      progressBar?.update(100, "Listo");
    } finally {
      progressBar?.stop();
    }
    report.warnings.push(...entryWarnings);

    // --- Resumen de la inspección -------------------------------------------
    out(`Proyecto: ${report.rootPath}`);
    out(
      `Peso total: ${formatMb(report.totalBytes)} (${report.fileCount} archivos, ${report.directoryCount} carpetas)`,
    );
    out(
      `Archivos/carpetas prescindibles: ${report.unnecessaryFiles.length} (${formatMb(report.unnecessaryBytes)})`,
    );
    out(
      `Entry points (${entrySource}): ${entryPoints.length || "ninguno"} -> modo ${optimizerMode}`,
    );

    section(
      `Dependencias de producción usadas (${report.usedPackages.length}):`,
      report.usedPackages.map((pkg) => pkg.name),
      "Dependencias de producción usadas: ninguna detectada.",
    );
    section(
      "Dependencias de producción no usadas (candidatas a revisar):",
      report.unusedPackages.map((pkg) => pkg.name),
      "Dependencias de producción no usadas: ninguna detectada.",
    );
    section(
      "Imports sin declarar en package.json (fallarán tras `npm ci`):",
      report.undeclaredImports,
    );
    section(
      optimizerMode === "copy"
        ? "Imports que solo están en devDependencies (NO viajan en el paquete):"
        : "Imports que solo están en devDependencies (ok en bundle, pero no en copy):",
      report.devOnlyImports,
    );

    if (options.verbose && report.unnecessaryFiles.length > 0) {
      section(
        `Detalle de prescindibles (peso total: ${formatMb(report.unnecessaryBytes)}):`,
        report.unnecessaryFiles.map(
          (item) =>
            `[${item.reason}] ${item.relativePath} (${formatMb(item.sizeBytes)})`,
        ),
      );
    }

    if (report.heavyDependencies.length > 0) {
      const depsToShow = options.verbose
        ? report.heavyDependencies
        : report.heavyDependencies.slice(0, 5);
      section(
        "Dependencias de producción más pesadas (peso propio):",
        depsToShow.map((dep) => `${dep.name}: ${formatMb(dep.sizeBytes)}`),
      );
    }

    if (report.warnings.length > 0) {
      out("\nAvisos:");
      for (const warning of report.warnings) out(`  ! ${warning}`);
    }

    // --- Optimización -------------------------------------------------------
    const archiveTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "leanpack-zip-"),
    );
    let bundlePath: string | undefined;

    try {
      const bundleResult = await buildBundle(entryPoints, {
        mode: optimizerMode,
        workingDir: resolvedPath,
        minify: true,
        sourcemap: false,
        external: options.externalSdk ? ["@aws-sdk/*"] : [],
      });

      if (!bundleResult.success || !bundleResult.bundlePath) {
        throw new Error(bundleResult.message);
      }

      bundlePath = bundleResult.bundlePath;
      let files = bundleResult.files;

      if (optimizerMode === "copy" && options.installProd) {
        out("\nInstalando dependencias de producción en el paquete...");
        try {
          installProductionDeps(bundlePath);
          files = collectFiles(bundlePath); // recolectar de nuevo tras instalar
        } catch (error) {
          out(
            `  ! No se pudieron instalar las dependencias: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      const pruned = pruneUnwantedFiles(
        files,
        { excludePatterns: PRUNE_PATTERNS },
        bundlePath,
      );
      const keptFiles = pruned.keptFiles ?? [];

      const archive = await createArchive(keptFiles, archiveTempDir, {
        baseDir: bundlePath,
        fileName: `${path.basename(resolvedPath)}-bundle.zip`,
        compressionLevel: 9,
      });

      const unzippedBytes = keptFiles.reduce((acc, file) => acc + file.size, 0);
      const savedBytes = Math.max(0, report.totalBytes - archive.size);
      const reductionPercent =
        report.totalBytes > 0
          ? Number(((savedBytes / report.totalBytes) * 100).toFixed(2))
          : 0;

      const baselineComparable =
        optimizerMode === "bundle" || options.installProd;
      const savedVsBaseline = Math.max(0, report.baselineBytes - unzippedBytes);
      const reductionVsBaselinePercent =
        baselineComparable && report.baselineBytes > 0
          ? Number(((savedVsBaseline / report.baselineBytes) * 100).toFixed(2))
          : null;

      // Conservar el zip antes de que el finally borre el directorio temporal
      const outDir = path.resolve(
        process.cwd(),
        options.out ?? path.join(resolvedPath, ".leanpack"),
      );
      fs.mkdirSync(outDir, { recursive: true });
      const finalZip = path.join(outDir, path.basename(archive.archivePath));
      fs.copyFileSync(archive.archivePath, finalZip);

      out(`\nOptimización (${optimizerMode}):`);
      out(`  - Archivos podados: ${pruned.removedCount}`);
      out(`  - Peso optimizado (.zip): ${formatMb(archive.size)}`);
      out(`  - Tamaño descomprimido: ${formatMb(unzippedBytes)}`);
      out(
        `  - Base de comparación: ${formatMb(report.baselineBytes)} (código + ${report.productionPackagesCount} paquetes de producción)`,
      );
      if (reductionVsBaselinePercent !== null) {
        out(
          `  - Ahorro vs base: ${formatMb(savedVsBaseline)} (${reductionVsBaselinePercent}%)`,
        );
      } else {
        out(
          "  ! Modo copy sin --install-prod: el paquete no incluye dependencias, no se compara con la base.",
        );
      }
      out(
        `  - Ahorro vs carpeta completa: ${formatMb(savedBytes)} (${reductionPercent}%)`,
      );
      out(`  - Paquete guardado en: ${finalZip}`);

      for (const warning of bundleResult.warnings ?? []) {
        out(`  ! esbuild: ${warning}`);
      }
      if (archive.size > LAMBDA_ZIP_LIMIT) {
        out(
          "  ! El zip supera 50 MB: no se puede subir directo a Lambda (usa S3 o capas).",
        );
      }
      if (unzippedBytes > LAMBDA_UNZIPPED_LIMIT) {
        out("  ! Descomprimido supera 250 MB: excede el límite de Lambda.");
      }

      // El umbral --max-mb se evalúa antes de cualquier trabajo con S3.
      // Los errores (límite o subida) se lanzan al final para que el reporte exista aunque falle.
      let limitError: MaxSizeExceededError | undefined;
      try {
        assertWithinMaxMb(archive.size, options.maxMb);
      } catch (error) {
        if (!(error instanceof MaxSizeExceededError)) throw error;
        limitError = error;
      }

      let s3Result: {
        uploaded: boolean;
        bucket: string | null;
        key: string | null;
        uri: string | null;
        error?: {
          message: string;
          code: string | null;
          statusCode: number | null;
        };
      } = {
        uploaded: false,
        bucket: options.bucket ?? null,
        key: null,
        uri: null,
      };

      let uploadError: unknown;

      const uploadDecision = decideUpload({
        upload: options.upload,
        bucket: options.bucket,
        limitExceeded: limitError !== undefined,
      });

      if (uploadDecision === "upload" && options.bucket) {
        const bucket = options.bucket.trim();
        const cleanPrefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
        const zipName = path.basename(finalZip);
        const key = cleanPrefix ? `${cleanPrefix}/${zipName}` : zipName;

        out(`\nSubiendo paquete a s3://${bucket}/${key}...`);
        try {
          await uploadToS3({
            filePath: finalZip,
            bucket,
            key,
            maxBytes:
              options.maxMb !== undefined ? options.maxMb * MB : undefined,
          });

          s3Result = {
            uploaded: true,
            bucket,
            key,
            uri: `s3://${bucket}/${key}`,
          };
          out(`  - Subido correctamente a: ${s3Result.uri}`);
        } catch (error) {
          uploadError = error;
          const isS3Error = error instanceof S3UploadError;
          const message = error instanceof Error ? error.message : String(error);
          s3Result = {
            uploaded: false,
            bucket,
            key,
            uri: null,
            error: {
              message,
              code: (isS3Error ? error.code : undefined) ?? null,
              statusCode: (isS3Error ? error.statusCode : undefined) ?? null,
            },
          };
          out(`  ! Error al subir a S3: ${message}`);
        }
      } else if (uploadDecision === "skip-limit-exceeded") {
        out("  ! Subida a S3 omitida: el paquete excede --max-mb.");
      } else if (uploadDecision === "skip-no-upload") {
        out("  - Subida a S3 omitida (--no-upload).");
      }

      // --- Reporte JSON -------------------------------------------------------
      const finalReport = {
        timestamp: new Date().toISOString(),
        projectPath: resolvedPath,
        mode: optimizerMode,
        entryPoints: entryPoints.map((entry) =>
          path.relative(resolvedPath, entry),
        ),
        originalBytes: report.totalBytes,
        optimizedBytes: archive.size,
        unzippedBytes,
        baselineBytes: report.baselineBytes,
        productionPackagesCount: report.productionPackagesCount,
        savedBytes,
        savedVsBaselineBytes:
          reductionVsBaselinePercent === null ? null : savedVsBaseline,
        reductionVsBaselinePercent,
        reductionVsFolderPercent: reductionPercent,
        candidatesCount: report.unnecessaryFiles.length,
        candidatesBytes: report.unnecessaryBytes,
        prunedFilesCount: pruned.removedCount,
        usedDependencies: report.usedPackages.map((p) => p.name),
        unusedDependencies: report.unusedPackages.map((p) => ({
          name: p.name,
          status: "review",
        })),
        undeclaredImports: report.undeclaredImports,
        devOnlyImports: report.devOnlyImports,
        topDependencies: report.heavyDependencies.slice(0, 5).map((d) => ({
          name: d.name,
          bytes: d.sizeBytes,
        })),
        warnings: report.warnings,
        artifactPath: finalZip,
        s3: s3Result,
      };

      if (options.json !== undefined) {
        if (options.json === "-") {
          process.stdout.write(JSON.stringify(finalReport, null, 2) + "\n");
        } else {
          const outputPath =
            typeof options.json === "string"
              ? path.resolve(process.cwd(), options.json)
              : path.join(resolvedPath, "leanpack-report.json");

          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          fs.writeFileSync(
            outputPath,
            JSON.stringify(finalReport, null, 2) + "\n",
          );
          out(`  - Reporte JSON guardado en: ${outputPath}`);
        }
      }

      if (limitError) throw limitError;
      if (uploadError !== undefined) throw uploadError;
    } finally {
      cleanupTempDir(bundlePath);
      cleanupTempDir(archiveTempDir);
    }
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error al ejecutar el comando: ${message}`);
  process.exit(1);
});
