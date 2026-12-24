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

// Lambda limits in bytes, using the binary MB (1024 * 1024) from size-limit.ts,
// the same unit as --max-mb. They only print warnings: they do not change the
// exit code, the S3 upload decision, or the JSON report.
// The user's budget is --max-mb: that one blocks the upload and exits with 1.

// 50 MB: zip limit for direct upload to Lambda (does not apply via S3).
const LAMBDA_ZIP_LIMIT = 50 * MB;
// 250 MB: unzipped limit, including layers.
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
    throw new InvalidArgumentError("Must be a positive number.");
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
    "CLI that audits, slims down, and packages serverless projects for AWS, and reports how much weight was saved",
  )
  .version("1.0.0")
  .argument("[targetPath]", "Serverless project directory to analyze", ".")
  .option("--bucket <bucket>", "Target Amazon S3 bucket")
  .option("--prefix <prefix>", "Prefix (folder) inside the S3 bucket", "")
  .option("--no-upload", "Do not upload the optimized package to S3")
  .option(
    "--json [outputPath]",
    "Export a JSON report (no path: <project>/leanpack-report.json; '-' for stdout)",
  )
  .option(
    "--max-mb <maxMb>",
    "Maximum allowed package size in MB (exit code 1 if exceeded)",
    parseMaxMb,
  )
  .option(
    "--out <dir>",
    "Directory to save the .zip in (default: <project>/.leanpack)",
  )
  .option(
    "--no-external-sdk",
    "Include @aws-sdk/* in the bundle (excluded by default)",
  )
  .option(
    "--install-prod",
    "In copy mode, install production dependencies into the package",
    false,
  )
  .option(
    "--verbose",
    "Show detailed output while running",
    false,
  )
  .option("--help", "Show help and usage examples", false)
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
      program.error(`Path does not exist or is not a directory: ${resolvedPath}`);
    }

    if (options.upload && !options.bucket) {
      program.error(
        "An S3 bucket is required: pass --bucket <bucket> or use --no-upload.",
      );
    } else if (!options.upload && options.bucket) {
      console.warn(
        "Warning: an S3 bucket was given together with --no-upload; the package will not be uploaded.",
      );
    }

    if (options.bucket) {
      const bucketName = options.bucket.trim();
      if (!bucketName) {
        program.error("S3 bucket name cannot be empty.");
      }
    }

    // --- Output -----------------------------------------------------------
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

    // --- Entry points and mode (before inspection) -------------------------
    const {
      entries: entryPoints,
      source: entrySource,
      warnings: entryWarnings,
    } = resolveEntryPoints(resolvedPath);
    const optimizerMode = entryPoints.length > 0 ? "bundle" : "copy";

    // --- Inspection ---------------------------------------------------------
    const progressBar =
      !options.verbose && !jsonToStdout && process.stdout.isTTY
        ? createProgressBar()
        : undefined;
    const inspector = new ProjectInspector(options.verbose ? 20 : 10);

    let report;
    try {
      progressBar?.update(5, "Starting inspection...");
      report = await inspector.inspect(resolvedPath, {
        entryPoints,
        onProgress(progress) {
          if (!progressBar) return;

          if (progress.phase === "scanning") {
            const scanPercent =
              5 + Math.min(60, (progress.fileCount / 500) * 60);
            progressBar.update(
              scanPercent,
              `Scanning (${progress.fileCount} files)`,
            );
          } else {
            const measured = progress.dependenciesMeasured ?? 0;
            const depPercent = 65 + Math.min(33, (measured / 150) * 33);
            progressBar.update(depPercent, `Dependencies (${measured})`);
          }
        },
      });
      progressBar?.update(100, "Done");
    } finally {
      progressBar?.stop();
    }
    report.warnings.push(...entryWarnings);

    // --- Inspection summary -------------------------------------------------
    out(`Project: ${report.rootPath}`);
    out(
      `Total size: ${formatMb(report.totalBytes)} (${report.fileCount} files, ${report.directoryCount} directories)`,
    );
    out(
      `Unnecessary files/directories: ${report.unnecessaryFiles.length} (${formatMb(report.unnecessaryBytes)})`,
    );
    out(
      `Entry points (${entrySource}): ${entryPoints.length || "none"} -> mode ${optimizerMode}`,
    );

    section(
      `Used production dependencies (${report.usedPackages.length}):`,
      report.usedPackages.map((pkg) => pkg.name),
      "Used production dependencies: none detected.",
    );
    section(
      "Unused production dependencies (candidates for review):",
      report.unusedPackages.map((pkg) => pkg.name),
      "Unused production dependencies: none detected.",
    );
    section(
      "Imports not declared in package.json (will fail after `npm ci`):",
      report.undeclaredImports,
    );
    section(
      optimizerMode === "copy"
        ? "Imports found only in devDependencies (NOT shipped in the package):"
        : "Imports found only in devDependencies (fine in bundle mode, not in copy mode):",
      report.devOnlyImports,
    );

    if (options.verbose && report.unnecessaryFiles.length > 0) {
      section(
        `Unnecessary items detail (total size: ${formatMb(report.unnecessaryBytes)}):`,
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
        "Heaviest production dependencies (own size):",
        depsToShow.map((dep) => `${dep.name}: ${formatMb(dep.sizeBytes)}`),
      );
    }

    if (report.warnings.length > 0) {
      out("\nWarnings:");
      for (const warning of report.warnings) out(`  ! ${warning}`);
    }

    // --- Optimization -------------------------------------------------------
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
        out("\nInstalling production dependencies into the package...");
        try {
          installProductionDeps(bundlePath);
          files = collectFiles(bundlePath); // collect again after installing
        } catch (error) {
          out(
            `  ! Could not install dependencies: ${error instanceof Error ? error.message : String(error)}`,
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

      // Keep the zip before the finally block deletes the temp directory
      const outDir = path.resolve(
        process.cwd(),
        options.out ?? path.join(resolvedPath, ".leanpack"),
      );
      fs.mkdirSync(outDir, { recursive: true });
      const finalZip = path.join(outDir, path.basename(archive.archivePath));
      fs.copyFileSync(archive.archivePath, finalZip);

      out(`\nOptimization (${optimizerMode}):`);
      out(`  - Pruned files: ${pruned.removedCount}`);
      out(`  - Optimized size (.zip): ${formatMb(archive.size)}`);
      out(`  - Unzipped size: ${formatMb(unzippedBytes)}`);
      out(
        `  - Baseline: ${formatMb(report.baselineBytes)} (code + ${report.productionPackagesCount} production packages)`,
      );
      if (reductionVsBaselinePercent !== null) {
        out(
          `  - Savings vs baseline: ${formatMb(savedVsBaseline)} (${reductionVsBaselinePercent}%)`,
        );
      } else {
        out(
          "  ! Copy mode without --install-prod: the package has no dependencies, so it is not compared against the baseline.",
        );
      }
      out(
        `  - Savings vs full directory: ${formatMb(savedBytes)} (${reductionPercent}%)`,
      );
      out(`  - Package saved to: ${finalZip}`);

      for (const warning of bundleResult.warnings ?? []) {
        out(`  ! esbuild: ${warning}`);
      }
      if (archive.size > LAMBDA_ZIP_LIMIT) {
        out(
          "  ! The zip exceeds 50 MB: it cannot be uploaded directly to Lambda (use S3 or layers).",
        );
      }
      if (unzippedBytes > LAMBDA_UNZIPPED_LIMIT) {
        out("  ! Unzipped size exceeds 250 MB: it exceeds the Lambda limit.");
      }

      // The --max-mb limit is checked before any S3 work.
      // Errors (limit or upload) are thrown at the end so the report exists even on failure.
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

        out(`\nUploading package to s3://${bucket}/${key}...`);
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
          out(`  - Uploaded successfully to: ${s3Result.uri}`);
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
          out(`  ! S3 upload failed: ${message}`);
        }
      } else if (uploadDecision === "skip-limit-exceeded") {
        out("  ! S3 upload skipped: the package exceeds --max-mb.");
      } else if (uploadDecision === "skip-no-upload") {
        out("  - S3 upload skipped (--no-upload).");
      }

      // --- JSON report --------------------------------------------------------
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
          out(`  - JSON report saved to: ${outputPath}`);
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
  console.error(`Command failed: ${message}`);
  process.exit(1);
});
