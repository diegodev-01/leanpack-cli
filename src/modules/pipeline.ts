import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { ProjectInspector } from "./inspector/project-inspector.js";
import { createProgressBar } from "../lib/utils/progress-bar.js";
import {
  buildBundle,
  cleanupTempDir,
  createArchive,
  installProductionDeps,
  pruneUnwantedFiles,
} from "../modules/bundle-optimizer/bundle-optimizer.js";
import { collectFiles } from "../modules/bundle-optimizer/helpers/files-collecter.js";
import { uploadToS3 } from "../modules/s3-uploader/s3-uploader.js";
import type { CliOptions } from "../cli.js";

export type OptimizerMode = "bundle" | "copy";

export interface RuntimeContext {
  options: CliOptions;
  resolvedPath: string;
  outDir: string;
  jsonToStdout: boolean;
  out: (msg?: string) => void;
}

export interface PackageMetric {
  name: string;
  sizeBytes: number;
}

export interface UnnecessaryItem {
  reason: string;
  relativePath: string;
  sizeBytes: number;
}

export interface InspectionReport {
  rootPath: string;
  totalBytes: number;
  baselineBytes: number;
  fileCount: number;
  directoryCount: number;
  productionPackagesCount: number;
  unnecessaryFiles: UnnecessaryItem[];
  unnecessaryBytes: number;
  usedPackages: PackageMetric[];
  unusedPackages: PackageMetric[];
  undeclaredImports: string[];
  devOnlyImports: string[];
  heavyDependencies: PackageMetric[];
  warnings: string[];
}

export interface OptimizedPackageResult {
  finalZip: string;
  archiveSize: number;
  unzippedBytes: number;
  savedBytes: number;
  savedVsBaselineBytes: number | null;
  reductionVsBaselinePercent: number | null;
  reductionVsFolderPercent: number;
  prunedFilesCount: number;
  baselineComparable: boolean;
}

export interface S3UploadResult {
  uploaded: boolean;
  bucket: string | null;
  key: string | null;
  uri: string | null;
}

export interface FinalCliReport {
  timestamp: string;
  projectPath: string;
  mode: OptimizerMode;
  entryPoints: string[];
  originalBytes: number;
  optimizedBytes: number;
  unzippedBytes: number;
  baselineBytes: number;
  productionPackagesCount: number;
  savedBytes: number;
  savedVsBaselineBytes: number | null;
  reductionVsBaselinePercent: number | null;
  reductionVsFolderPercent: number;
  candidatesCount: number;
  candidatesBytes: number;
  prunedFilesCount: number;
  usedDependencies: string[];
  unusedDependencies: Array<{ name: string; status: "review" }>;
  undeclaredImports: string[];
  devOnlyImports: string[];
  topDependencies: Array<{ name: string; bytes: number }>;
  warnings: string[];
  artifactPath: string;
  s3: S3UploadResult;
}

const MB = 1024 * 1024;
const LAMBDA_ZIP_LIMIT = 50 * MB;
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

function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(2)} MB`;
}

function printSection(
  out: (msg?: string) => void,
  title: string,
  items: string[],
  emptyText?: string,
): void {
  if (items.length === 0) {
    if (emptyText) out(`\n${emptyText}`);
    return;
  }
  out(`\n${title}`);
  for (const item of items) out(`- ${item}`);
}

export function resolveRuntimeContext(
  targetPath: string,
  options: CliOptions,
  program: Command,
): RuntimeContext {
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
  } else if (!options.upload && options.bucket) {
    console.warn(
      "Advertencia: se indicó un bucket de S3 pero también --no-upload, el paquete no se subirá.",
    );
  }

  if (options.bucket !== undefined && options.bucket.trim() === "") {
    program.error("El nombre del bucket de S3 no puede estar vacío.");
  }

  const outDir = path.resolve(
    process.cwd(),
    options.out ?? path.join(resolvedPath, ".leanpack"),
  );
  const jsonToStdout = options.json === "-";
  const out = (msg = "") =>
    jsonToStdout ? console.error(msg) : console.log(msg);

  return {
    options,
    resolvedPath,
    outDir,
    jsonToStdout,
    out,
  };
}

export async function runInspection(
  ctx: RuntimeContext,
  entryPoints: string[],
  entryWarnings: string[],
): Promise<InspectionReport> {
  const { options, resolvedPath, jsonToStdout } = ctx;
  const progressBar =
    !options.verbose && !jsonToStdout && process.stdout.isTTY
      ? createProgressBar()
      : undefined;

  const inspector = new ProjectInspector(options.verbose ? 20 : 10);

  let report: InspectionReport;
  try {
    progressBar?.update(5, "Iniciando inspección...");
    report = (await inspector.inspect(resolvedPath, {
      entryPoints,
      onProgress(progress) {
        if (!progressBar) return;

        if (progress.phase === "scanning") {
          const scanPercent = 5 + Math.min(60, (progress.fileCount / 500) * 60);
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
    })) as unknown as InspectionReport;
    progressBar?.update(100, "Listo");
  } finally {
    progressBar?.stop();
  }

  report.warnings.push(...entryWarnings);
  return report;
}

export function printSummary(
  ctx: RuntimeContext,
  report: InspectionReport,
  entryPoints: string[],
  entrySource: string,
  mode: OptimizerMode,
): void {
  const { out, options } = ctx;

  out(`Proyecto: ${report.rootPath}`);
  out(
    `Peso total: ${formatMb(report.totalBytes)} (${report.fileCount} archivos, ${report.directoryCount} carpetas)`,
  );
  out(
    `Archivos/carpetas prescindibles: ${report.unnecessaryFiles.length} (${formatMb(report.unnecessaryBytes)})`,
  );
  out(
    `Entry points (${entrySource}): ${entryPoints.length || "ninguno"} -> modo ${mode}`,
  );

  printSection(
    out,
    `Dependencias de producción usadas (${report.usedPackages.length}):`,
    report.usedPackages.map((pkg) => pkg.name),
    "Dependencias de producción usadas: ninguna detectada.",
  );
  printSection(
    out,
    "Dependencias de producción no usadas (candidatas a revisar):",
    report.unusedPackages.map((pkg) => pkg.name),
    "Dependencias de producción no usadas: ninguna detectada.",
  );
  printSection(
    out,
    "Imports sin declarar en package.json (fallarán tras `npm ci`):",
    report.undeclaredImports,
  );
  printSection(
    out,
    mode === "copy"
      ? "Imports que solo están en devDependencies (NO viajan en el paquete):"
      : "Imports que solo están en devDependencies (ok en bundle, pero no en copy):",
    report.devOnlyImports,
  );

  if (options.verbose && report.unnecessaryFiles.length > 0) {
    printSection(
      out,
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
    printSection(
      out,
      "Dependencias de producción más pesadas (peso propio):",
      depsToShow.map((dep) => `${dep.name}: ${formatMb(dep.sizeBytes)}`),
    );
  }

  if (report.warnings.length > 0) {
    out("\nAvisos:");
    for (const warning of report.warnings) out(`  ! ${warning}`);
  }
}

export async function optimizeProject(
  ctx: RuntimeContext,
  entryPoints: string[],
  mode: OptimizerMode,
  report: InspectionReport,
): Promise<OptimizedPackageResult> {
  const { options, resolvedPath, outDir, out } = ctx;
  const archiveTempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "leanpack-zip-"),
  );
  let bundlePath: string | undefined;

  try {
    const bundleResult = await buildBundle(entryPoints, {
      mode,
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

    if (mode === "copy" && options.installProd) {
      out("\nInstalando dependencias de producción en el paquete...");
      try {
        installProductionDeps(bundlePath);
        files = collectFiles(bundlePath);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        out(`  ! No se pudieron instalar las dependencias: ${reason}`);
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
    const reductionVsFolderPercent =
      report.totalBytes > 0
        ? Number(((savedBytes / report.totalBytes) * 100).toFixed(2))
        : 0;

    const baselineComparable = mode === "bundle" || options.installProd;
    const savedVsBaselineBytes = Math.max(
      0,
      report.baselineBytes - unzippedBytes,
    );
    const reductionVsBaselinePercent =
      baselineComparable && report.baselineBytes > 0
        ? Number(
            ((savedVsBaselineBytes / report.baselineBytes) * 100).toFixed(2),
          )
        : null;

    fs.mkdirSync(outDir, { recursive: true });
    const finalZip = path.join(outDir, path.basename(archive.archivePath));
    fs.copyFileSync(archive.archivePath, finalZip);

    out(`\nOptimización (${mode}):`);
    out(`  - Archivos podados: ${pruned.removedCount}`);
    out(`  - Peso optimizado (.zip): ${formatMb(archive.size)}`);
    out(`  - Tamaño descomprimido: ${formatMb(unzippedBytes)}`);
    out(
      `  - Base de comparación: ${formatMb(report.baselineBytes)} (código + ${report.productionPackagesCount} paquetes de producción)`,
    );
    if (reductionVsBaselinePercent !== null) {
      out(
        `  - Ahorro vs base: ${formatMb(savedVsBaselineBytes)} (${reductionVsBaselinePercent}%)`,
      );
    } else {
      out(
        "  ! Modo copy sin --install-prod: el paquete no incluye dependencias, no se compara con la base.",
      );
    }
    out(
      `  - Ahorro vs carpeta completa: ${formatMb(savedBytes)} (${reductionVsFolderPercent}%)`,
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

    return {
      finalZip,
      archiveSize: archive.size,
      unzippedBytes,
      savedBytes,
      savedVsBaselineBytes: baselineComparable ? savedVsBaselineBytes : null,
      reductionVsBaselinePercent,
      reductionVsFolderPercent,
      prunedFilesCount: pruned.removedCount ?? 0,
      baselineComparable,
    };
  } finally {
    cleanupTempDir(bundlePath);
    cleanupTempDir(archiveTempDir);
  }
}

export async function handleUpload(
  ctx: RuntimeContext,
  finalZip: string,
): Promise<S3UploadResult> {
  const { options, out } = ctx;

  if (!options.upload) {
    out("  - Subida a S3 omitida (--no-upload).");
    return {
      uploaded: false,
      bucket: options.bucket ?? null,
      key: null,
      uri: null,
    };
  }

  if (!options.bucket) {
    return {
      uploaded: false,
      bucket: null,
      key: null,
      uri: null,
    };
  }

  const bucket = options.bucket.trim();
  const cleanPrefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
  const zipName = path.basename(finalZip);
  const key = cleanPrefix ? `${cleanPrefix}/${zipName}` : zipName;

  out(`\nSubiendo paquete a s3://${bucket}/${key}...`);
  await uploadToS3({
    filePath: finalZip,
    bucket,
    key,
  });

  const uri = `s3://${bucket}/${key}`;
  out(`  - Subido correctamente a: ${uri}`);

  return {
    uploaded: true,
    bucket,
    key,
    uri,
  };
}

export function buildReport(
  ctx: RuntimeContext,
  mode: OptimizerMode,
  entryPoints: string[],
  report: InspectionReport,
  optimized: OptimizedPackageResult,
  s3: S3UploadResult,
): FinalCliReport {
  return {
    timestamp: new Date().toISOString(),
    projectPath: ctx.resolvedPath,
    mode,
    entryPoints: entryPoints.map((entry) =>
      path.relative(ctx.resolvedPath, entry),
    ),
    originalBytes: report.totalBytes,
    optimizedBytes: optimized.archiveSize,
    unzippedBytes: optimized.unzippedBytes,
    baselineBytes: report.baselineBytes,
    productionPackagesCount: report.productionPackagesCount,
    savedBytes: optimized.savedBytes,
    savedVsBaselineBytes: optimized.savedVsBaselineBytes,
    reductionVsBaselinePercent: optimized.reductionVsBaselinePercent,
    reductionVsFolderPercent: optimized.reductionVsFolderPercent,
    candidatesCount: report.unnecessaryFiles.length,
    candidatesBytes: report.unnecessaryBytes,
    prunedFilesCount: optimized.prunedFilesCount,
    usedDependencies: report.usedPackages.map((pkg) => pkg.name),
    unusedDependencies: report.unusedPackages.map((pkg) => ({
      name: pkg.name,
      status: "review",
    })),
    undeclaredImports: report.undeclaredImports,
    devOnlyImports: report.devOnlyImports,
    topDependencies: report.heavyDependencies.slice(0, 5).map((dep) => ({
      name: dep.name,
      bytes: dep.sizeBytes,
    })),
    warnings: report.warnings,
    artifactPath: optimized.finalZip,
    s3,
  };
}

export function writeJsonReport(
  ctx: RuntimeContext,
  finalReport: FinalCliReport,
): void {
  const { options, resolvedPath, out } = ctx;
  if (options.json === undefined) return;

  const serialized = JSON.stringify(finalReport, null, 2) + "\n";

  if (options.json === "-") {
    process.stdout.write(serialized);
    return;
  }

  const outputPath =
    typeof options.json === "string"
      ? path.resolve(process.cwd(), options.json)
      : path.join(resolvedPath, "leanpack-report.json");

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, serialized);
  out(`  - Reporte JSON guardado en: ${outputPath}`);
}
