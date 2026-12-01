#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import os from "node:os";
import { ProjectInspector } from "./inspector/ProjectInspector.js";
import { exportJson } from "./lib/utils/json-export.js";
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

function createSpinner() {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frameIndex = 0;
  let lastText = "";
  let interval: ReturnType<typeof setInterval> | undefined;
  const isTty = Boolean(process.stdout.isTTY);

  const render = (text: string) => {
    lastText = text;
    if (!isTty) return;
    readline.cursorTo(process.stdout, 0);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(`${frames[frameIndex]} ${text}`);
  };

  return {
    update(text: string) {
      if (!interval && isTty) {
        interval = setInterval(() => {
          frameIndex = (frameIndex + 1) % frames.length;
          render(lastText);
        }, 80);
      }
      if (isTty) {
        render(text);
      } else if (text !== lastText) {
        lastText = text;
        console.log(text);
      }
    },
    stop() {
      if (interval) {
        clearInterval(interval);
        interval = undefined;
      }
      if (isTty) {
        readline.cursorTo(process.stdout, 0);
        readline.clearLine(process.stdout, 0);
      }
    },
  };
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

    const spinner = createSpinner();
    const progressBar = !options.verbose ? createProgressBar() : undefined;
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

    console.log(`Proyecto: ${report.rootPath}`);
    console.log(
      `Peso total: ${formatMb(report.totalBytes)} (${report.fileCount} archivos, ${report.directoryCount} carpetas)`,
    );
    console.log(
      `Archivos/carpetas prescindibles: ${report.unnecessaryFiles.length} (${formatMb(report.unnecessaryBytes)})`,
    );

    if (report.usedPackages.length === 0) {
      console.log("\nDependencias usadas: ninguna detectada.");
    } else {
      console.log(
        `\nDependencias de produccion usadas:\n- ${
          report.usedPackages
            .filter((pkg) => pkg.section === "dependencies")
            .map((pkg) => pkg.name)
            .join("\n- ") || "ninguna"
        }`,
      );
      console.log(
        `\nDependencias de desarrollo usadas:\n- ${
          report.usedPackages
            .filter((pkg) => pkg.section === "devDependencies")
            .map((pkg) => pkg.name)
            .join("\n- ") || "ninguna"
        }`,
        "\n",
      );
    }

    if (report.unusedPackages.length === 0) {
      console.log("Dependencias no usadas: ninguna detectada.");
    } else {
      console.log("Dependencias no usadas (candidatas a revisar):");
      for (const pkg of report.unusedPackages) {
        console.log(`- ${pkg.name} (${pkg.section})`);
      }
    }

    if (options.verbose && report.unnecessaryFiles.length > 0) {
      console.log(
        `\nDetalle de prescindibles(Peso total: ${formatMb(report.unnecessaryBytes)}):`,
      );
      for (const item of report.unnecessaryFiles) {
        console.log(
          `  - [${item.reason}] ${item.relativePath} (${formatMb(item.sizeBytes)})`,
        );
      }
    }

    if (report.heavyDependencies.length > 0) {
      const depsToShow = options.verbose
        ? report.heavyDependencies
        : report.heavyDependencies.slice(0, 5);
      console.log("\nDependencias más pesadas:");
      for (const dep of depsToShow) {
        console.log(`  - ${dep.name}: ${formatMb(dep.sizeBytes)}`);
      }
    }

    if (report.warnings.length > 0) {
      console.log("\nAvisos:");
      for (const warning of report.warnings) {
        console.log(`  ! ${warning}`);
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

      console.log(`\nOptimización (${optimizerMode}):`);
      console.log(`  - Archivos podados: ${pruned.removedCount}`);
      console.log(`  - Peso optimizado (.zip): ${formatMb(archive.size)}`);
      console.log(
        `  - Ahorro estimado: ${formatMb(savedBytes)} (${reductionPercent}%)`,
      );

      if (options.maxMb !== undefined) {
        const archiveMb = archive.size / (1024 * 1024);
        if (archiveMb > options.maxMb) {
          throw new Error(
            `El paquete (${archiveMb.toFixed(2)} MB) excede el límite --max-mb de ${options.maxMb} MB.`,
          );
        }
      }

      // Aquí irá S3Uploader cuando options.upload sea true
      if (!options.upload) {
        console.log("  - Subida a S3 omitida (--no-upload).");
      }

      const finalReport = {
        timestamp: new Date().toISOString(),
        projectPath: targetPath,
        originalBytes: report.totalBytes,
        optimizedBytes: archive.size,
        savedBytes,
        reductionPercent,
        removedFilesCount: pruned.removedCount,
        topDependencies: report.heavyDependencies.slice(0, 5).map((dep) => ({
          name: dep.name,
          bytes: dep.sizeBytes,
        })),
        s3: {
          uploaded: false,
          bucket: options.bucket ?? null,
          key: null,
          uri: null,
        },
      };

      const savedJsonPath = exportJson(finalReport, options.json);
      if (savedJsonPath) {
        console.log(`  - Reporte JSON guardado en: ${savedJsonPath}`);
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
