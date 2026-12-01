import * as esbuild from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ArchiveInfo,
  BundleConfig,
  BundleResult,
  FileInfo,
  PruneRules,
} from "./bundle-optimizer.types.js";
import { collectFiles, copyProjectFiles } from "./helpers/files-collecter.js";

export class BundleOptimizer {
  buildBundle(entryPoints: string[], config: BundleConfig): BundleResult {
    const mode = config.mode ?? "bundle";
    const workingDir = config.workingDir || process.cwd();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanpack-bundle-"));

    try {
      if (mode === "copy") {
        copyProjectFiles(workingDir, tempDir);
        const files = collectFiles(tempDir);
        const totalBytes = files.reduce((total, file) => total + file.size, 0);

        return {
          success: true,
          message: `Project files copied successfully. \nTotal size: ${totalBytes} bytes. \nTotal files: ${files.length}.`,
          bundlePath: tempDir,
          files,
          warnings: [],
        };
      }

      if (!entryPoints || entryPoints.length === 0) {
        return {
          success: false,
          message: "Do not provide any entry points to build the bundle.",
          files: [],
        };
      }

      const result = esbuild.buildSync({
        entryPoints,
        bundle: true,
        platform: "node",
        target: config.target || "node18",
        format: config.format || "cjs",
        outdir: tempDir,
        minify: config.minify ?? true,
        sourcemap: config.sourcemap ?? false,
        external: config.external ?? [],
        metafile: true,
        absWorkingDir: workingDir,
      });

      const files = collectFiles(tempDir);
      const totalBytes = files.reduce((total, file) => total + file.size, 0);

      return {
        success: true,
        message: `Bundle built successfully. \nTotal size: ${totalBytes} bytes. \nTotal files: ${files.length}.`,
        bundlePath: tempDir,
        files,
        warnings: result.warnings.map((warning) => warning.text),
      };
    } catch (error) {
      this.cleanupTempDir(tempDir);
      const message =
        error instanceof Error
          ? error.message
          : "Unknown error occurred during bundle building.";
      return {
        success: false,
        message,
        files: [],
        warnings: [],
      };
    }
  }

  pruneUnwantedFiles(files: FileInfo[], rules: PruneRules): FileInfo[] {
    // TODO: Implement bundle building logic
    return files.filter((file) => {
      if (rules.excludePatterns) {
        return !rules.excludePatterns.some((pattern) =>
          file.path.includes(pattern),
        );
      }
      return true;
    });
  }

  createArchive(files: FileInfo[], outputDir: string): ArchiveInfo {
    // TODO: Implement logic to create an archive of the bundle
    return {
      archivePath: `${outputDir}/bundle.zip`,
      size: files.reduce((total, file) => total + file.size, 0),
      created: new Date(),
    };
  }

  cleanupTempDir(tempDir?: string): void {
    if (!tempDir) return;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
