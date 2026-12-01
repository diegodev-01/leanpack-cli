import { ZipArchive } from "archiver";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ArchiveInfo,
  BundleConfig,
  BundleResult,
  FileInfo,
  PruneResult,
  PruneRules,
} from "./bundle-optimizer.types.js";
import { collectFiles, copyProjectFiles } from "./helpers/files-collecter.js";
import { matchesPattern, normalizeRelPath } from "./helpers/optimizer-utils.js";

export async function buildBundle(
  entryPoints: string[],
  config: BundleConfig,
): Promise<BundleResult> {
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
        message: `Project files copied successfully.\n Total size: ${totalBytes} bytes.\n Total files: ${files.length}.`,
        bundlePath: tempDir,
        files,
        warnings: [],
      };
    }

    if (!entryPoints || entryPoints.length === 0) {
      cleanupTempDir(tempDir);
      return {
        success: false,
        message: "Do not provide any entry points to build the bundle.",
        files: [],
      };
    }

    const result = await esbuild.build({
      entryPoints,
      bundle: true,
      platform: "node",
      target: config.target || "node18",
      format: config.format || "cjs",
      outdir: tempDir,
      outbase: workingDir,
      minify: config.minify ?? true,
      sourcemap: config.sourcemap ?? false,
      external: config.external ?? [],
      metafile: true,
      absWorkingDir: workingDir,
      logLevel: "silent",
    });
    const files = collectFiles(tempDir);
    const totalBytes = files.reduce((total, file) => total + file.size, 0);

    return {
      success: true,
      message: `Bundle built successfully. \nTotal size: ${totalBytes} bytes. \nTotal files: ${files.length}.`,
      bundlePath: tempDir,
      files,
      warnings: result.warnings.map((warning) => warning.text),
      metafile: result.metafile,
    };
  } catch (error) {
    cleanupTempDir(tempDir);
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

export function pruneUnwantedFiles(
  files: FileInfo[] | undefined,
  rules: PruneRules,
  baseDir?: string,
): PruneResult {
  const patterns = rules.excludePatterns ?? [];
  const keptFiles: FileInfo[] = [];
  const removedFiles: FileInfo[] = [];

  if (!files || files.length === 0) {
    return {
      success: true,
      message: "No files to prune.",
      keptFiles: [],
      removedFiles: [],
      removedCount: 0,
    };
  }

  for (const file of files) {
    const relPath = normalizeRelPath(file.path, baseDir);
    const shouldRemove = patterns.some((pattern) =>
      matchesPattern(relPath, pattern),
    );

    if (shouldRemove) {
      removedFiles.push(file);
    } else {
      keptFiles.push(file);
    }
  }

  return {
    success: true,
    message: `Files pruned successfully. \nRemoved: ${removedFiles.length}. \nKept: ${keptFiles.length}.`,
    keptFiles,
    removedFiles,
    removedCount: removedFiles.length,
  };
}

export function cleanupTempDir(tempDir?: string): void {
  if (!tempDir) return;
  fs.rmSync(tempDir, { recursive: true, force: true });
}

export async function createArchive(
  files: FileInfo[] | undefined,
  outputDir: string,
  options?: {
    baseDir?: string;
    fileName?: string;
    compressionLevel?: number;
  },
): Promise<ArchiveInfo> {
  if (!files || files.length === 0) {
    throw new Error("No files provided for archiving.");
  }

  fs.mkdirSync(outputDir, { recursive: true });

  const fileName = options?.fileName || "bundle.zip";
  const archivePath = path.join(outputDir, fileName);
  const baseDir = options?.baseDir || undefined;
  const level = options?.compressionLevel ?? 9;

  try {
    const size = await new Promise<number>((resolve, reject) => {
      const output = fs.createWriteStream(archivePath);
      const archive = new ZipArchive({
        zlib: { level },
      });

      output.on("close", () => {
        resolve(archive.pointer());
      });

      output.on("error", (err) => {
        reject(err);
      });

      archive.on("warning", (err) => {
        if (err.code !== "ENOENT") {
          reject(err);
        }
      });

      archive.on("error", (err) => {
        reject(err);
      });

      archive.pipe(output);

      for (const file of files) {
        const relativeName = baseDir
          ? path.relative(baseDir, file.path)
          : path.basename(file.path);

        const normalizedEntryName = relativeName.split(path.sep).join("/");
        archive.file(file.path, { name: normalizedEntryName });
      }

      void archive.finalize();
    });

    return {
      archivePath,
      size,
      created: new Date(),
    };
  } catch (error) {
    fs.rmSync(archivePath, { force: true });
    throw error instanceof Error
      ? error
      : new Error("Unknown error occurred during archive creation.");
  }
}

export function installProductionDeps(dir: string): void {
  if (!fs.existsSync(path.join(dir, "package.json"))) return;
  const hasLock = fs.existsSync(path.join(dir, "package-lock.json"));
  execFileSync(
    "npm",
    [hasLock ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund"],
    { cwd: dir, stdio: "ignore" },
  );
}
