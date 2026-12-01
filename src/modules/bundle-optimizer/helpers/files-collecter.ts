import fs from "node:fs";
import path from "node:path";

import type { FileInfo } from "../bundle-optimizer.types.js";

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".serverless",
  "coverage",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".vercel",
  ".parcel-cache",
  ".cache",
  "public",
  "tmp",
  "temp",
  "logs",
  "log",
  "test-results",
  "__tests__",
  "__mocks__",
  "__snapshots__",
]);

export function collectFiles(dirPath: string): FileInfo[] {
  const results: FileInfo[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath));
    } else if (entry.isFile()) {
      const stats = fs.statSync(fullPath);
      results.push({
        path: fullPath,
        size: stats.size,
        modified: stats.mtime,
      });
    }
  }

  return results;
}

export function copyProjectFiles(sourceDir: string, destDir: string): void {
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    if (DEFAULT_SKIP_DIRS.has(entry.name)) {
      continue;
    }

    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      fs.mkdirSync(dstPath, { recursive: true });
      copyProjectFiles(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}
