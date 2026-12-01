#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectInspector } from "./inspector/project-inspector.js";
import { createProgressBar } from "./lib/utils/progress-bar.js";
import {
  buildBundle,
  cleanupTempDir,
  createArchive,
  pruneUnwantedFiles,
} from "./modules/bundle-optimizer/bundle-optimizer.js";

export interface CliOptions {
  bucket?: string;
  prefix?: string;
  upload: boolean;
  json?: string | boolean;
  maxMb?: number;
  verbose: boolean;
}

function parseMaxMb(value: string): number {
  const parsedValue = Number(value.trim());
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new InvalidArgumentError("Debe ser un número positivo.");
  }
  return parsedValue;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const program = new Command();

program
  .name("leanpack")
  .description(
    "A cli tool to inspect, optimize, upload & make a savings report",
  )
  .version("1.0.0")
  .argument("[targetPath]", "Carpeta del proyecto Serverless a analizar", ".")
  .option("--bucket <bucket>", "Bucket de Amazon S3 destino")
  .option("--prefix <prefix>", "Prefijo o carpeta dentro del bucket S3", "")
  .option("--no-upload", "No subir el paquete optimizado a S3")
  .option(
    "--json [outputPath]",
    "Exportar reporte en formato JSON (opcionalmente a una ruta)",
  )
  .option(
    "--max-mb <maxMb>",
    "Umbral máximo permitido en MB (código de salida 1 si excede)",
    parseMaxMb,
  )
  .option(
    "--verbose",
    "Mostrar información detallada durante la ejecución",
    false,
  )
  .action(async (targetPath: string, options: CliOptions) => {
    const resolvedPath = path.resolve(process.cwd(), targetPath);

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
    }
    const jsonToStdout = options.json === "-";
    const out = (msg = "") =>
      jsonToStdout ? console.error(msg) : console.log(msg);
    const progressBar =
      !options.verbose && !jsonToStdout && process.stdout.isTTY
        ? createProgressBar()
        : undefined;
    const inspector = new ProjectInspector(options.verbose ? 20 : 10);

    let report;
    try {
      progressBar?.update(5, "Iniciando inspección...");
      report = await inspector.inspect(resolvedPath, {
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
            // Avance de 65% a 98% midiendo dependencias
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

    out(`Proyecto: ${report.rootPath}`);
    out(
      `Peso total: ${formatMb(report.totalBytes)} (${report.fileCount} archivos, ${report.directoryCount} carpetas)`,
    );
    out(
      `Archivos/carpetas prescindibles: ${report.unnecessaryFiles.length} (${formatMb(report.unnecessaryBytes)})`,
    );

    if (report.usedPackages.length === 0) {
      out("\nDependencias usadas: ninguna detectada.");
    } else {
      out(
        `\nDependencias de produccion usadas:\n- ${
          report.usedPackages
            .filter((pkg) => pkg.section === "dependencies")
            .map((pkg) => pkg.name)
            .join("\n- ") || "ninguna"
        }`,
      );
      out(
        `\nDependencias de desarrollo usadas:\n- ${
          report.usedPackages
            .filter((pkg) => pkg.section === "devDependencies")
            .map((pkg) => pkg.name)
            .join("\n- ") || "ninguna"
        }\n`,
      );
    }

    if (report.unusedPackages.length === 0) {
      out("Dependencias no usadas: ninguna detectada.");
    } else {
      out("Dependencias no usadas (candidatas a revisar):");
      for (const pkg of report.unusedPackages) {
        out(`- ${pkg.name} (${pkg.section})`);
      }
    }

    if (options.verbose && report.unnecessaryFiles.length > 0) {
      out(
        `\nDetalle de prescindibles(Peso total: ${formatMb(report.unnecessaryBytes)}):`,
      );
      for (const item of report.unnecessaryFiles) {
        out(
          `  - [${item.reason}] ${item.relativePath} (${formatMb(item.sizeBytes)})`,
        );
      }
    }

    if (report.heavyDependencies.length > 0) {
      const depsToShow = options.verbose
        ? report.heavyDependencies
        : report.heavyDependencies.slice(0, 5);
      out("\nDependencias más pesadas:");
      for (const dep of depsToShow) {
        out(`  - ${dep.name}: ${formatMb(dep.sizeBytes)}`);
      }
    }

    if (report.warnings.length > 0) {
      out("\nAvisos:");
      for (const warning of report.warnings) {
        out(`  ! ${warning}`);
      }
    }

    const defaultEntryCandidates = [
      "src/handler.ts",
      "src/handler.js",
      "src/index.ts",
      "src/index.js",
    ];

    const entryPoints = defaultEntryCandidates
      .map((rel) => path.join(resolvedPath, rel))
      .filter((fullPath) => fs.existsSync(fullPath));

    const optimizerMode = entryPoints.length > 0 ? "bundle" : "copy";
    const archiveTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "leanpack-zip-"),
    );

    let bundlePath: string | undefined;

    try {
      const bundleResult = buildBundle(entryPoints, {
        mode: optimizerMode,
        workingDir: resolvedPath,
        minify: true,
        sourcemap: false,
      });

      if (!bundleResult.success || !bundleResult.bundlePath) {
        throw new Error(bundleResult.message);
      }

      bundlePath = bundleResult.bundlePath;

      const pruned = pruneUnwantedFiles(
        bundleResult.files,
        {
          excludePatterns: [
            ".map",
            ".d.ts",
            ".test.",
            ".spec.",
            "README.md",
            "CHANGELOG.md",
            "LICENSE",
            ".git/",
          ],
        },
        bundlePath,
      );

      const archive = await createArchive(pruned.keptFiles, archiveTempDir, {
        baseDir: bundlePath,
        fileName: `${path.basename(resolvedPath)}-bundle.zip`,
        compressionLevel: 9,
      });

      const savedBytes = Math.max(0, report.totalBytes - archive.size);
      const reductionPercent =
        report.totalBytes > 0
          ? Number(((savedBytes / report.totalBytes) * 100).toFixed(2))
          : 0;

      out(`\nOptimización (${optimizerMode}):`);
      out(`  - Archivos podados: ${pruned.removedCount}`);
      out(`  - Peso optimizado (.zip): ${formatMb(archive.size)}`);
      out(
        `  - Ahorro estimado: ${formatMb(savedBytes)} (${reductionPercent}%)`,
      );

      // Aquí irá S3Uploader cuando options.upload sea true
      if (!options.upload) {
        out("  - Subida a S3 omitida (--no-upload).");
      }

      const archiveMb = archive.size / (1024 * 1024);

      const finalReport = {
        timestamp: new Date().toISOString(),
        projectPath: resolvedPath,
        originalBytes: report.totalBytes,
        optimizedBytes: archive.size,
        savedBytes,
        reductionPercent,
        candidatesCount: report.unnecessaryFiles.length,
        candidatesBytes: report.unnecessaryBytes,
        prunedFilesCount: pruned.removedCount,
        usedDependencies: report.usedPackages.map((p) => p.name),
        unusedDependencies: report.unusedPackages.map((p) => ({
          name: p.name,
          section: p.section,
          status: "review",
        })),
        topDependencies: report.heavyDependencies.slice(0, 5).map((d) => ({
          name: d.name,
          bytes: d.sizeBytes,
        })),
        s3: {
          uploaded: false,
          bucket: options.bucket ?? null,
          key: null,
          uri: null,
        },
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
      if (options.maxMb !== undefined && archiveMb > options.maxMb) {
        throw new Error(
          `El paquete (${archiveMb.toFixed(2)} MB) excede el límite --max-mb de ${options.maxMb} MB.`,
        );
      }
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
