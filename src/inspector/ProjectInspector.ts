import fs from "node:fs/promises";
import path from "node:path";
import type {
  DependencyWeight,
  InspectOptions,
  InspectionReport,
  UnnecessaryItem,
  UnnecessaryReason,
} from "./types.js";

const IGNORED_DIRS_FOR_UNNECESSARY_SCAN = new Set(["node_modules"]);

const UNNECESSARY_DIR_RULES: Record<string, UnnecessaryReason> = {
  ".git": "version-control",
  ".github": "version-control",
  ".gitlab": "version-control",
  ".vscode": "editor-os-cache",
  ".idea": "editor-os-cache",
  ".nyc_output": "tests-coverage",
  coverage: "tests-coverage",
  __tests__: "tests-coverage",
  test: "tests-coverage",
  tests: "tests-coverage",
  docs: "documentation",
};

const UNNECESSARY_FILE_RULES: Array<{
  match: (fileName: string) => boolean;
  reason: UnnecessaryReason;
}> = [
  {
    match: (name) => name.endsWith(".map"),
    reason: "source-maps",
  },
  {
    match: (name) => /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name),
    reason: "tests-coverage",
  },
  {
    match: (name) =>
      name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".log"),
    reason: "editor-os-cache",
  },
  {
    match: (name) => name === ".env" || name.startsWith(".env."),
    reason: "env-secrets",
  },
  {
    match: (name) =>
      /^(README|CHANGELOG|CONTRIBUTING|LICENSE)(\..+)?$/i.test(name),
    reason: "documentation",
  },
];

interface WalkSummary {
  totalBytes: number;
  fileCount: number;
  directoryCount: number;
}

export class ProjectInspector {
  constructor(private readonly topDependenciesLimit = 10) {}

  async inspect(
    targetPath: string,
    options: InspectOptions = {},
  ): Promise<InspectionReport> {
    const rootPath = path.resolve(targetPath);
    const warnings: string[] = [];
    const unnecessaryFiles: UnnecessaryItem[] = [];

    const hasPackageJson = await this.exists(
      path.join(rootPath, "package.json"),
    );
    const nodeModulesPath = path.join(rootPath, "node_modules");
    const hasNodeModules = await this.exists(nodeModulesPath);

    if (!hasPackageJson) {
      warnings.push("No se encontró package.json en la raíz del proyecto.");
    }
    if (!hasNodeModules) {
      warnings.push(
        "No se encontró node_modules; el peso medido solo refleja código fuente.",
      );
    }

    const summary = await this.walk(
      rootPath,
      rootPath,
      unnecessaryFiles,
      false,
      options.onProgress,
    );

    const heavyDependencies = hasNodeModules
      ? await this.measureNodeModules(
          nodeModulesPath,
          summary.fileCount,
          summary.directoryCount,
          options.onProgress,
        )
      : [];

    const unnecessaryBytes = unnecessaryFiles.reduce(
      (acc, item) => acc + item.sizeBytes,
      0,
    );

    unnecessaryFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);

    return {
      rootPath,
      totalBytes: summary.totalBytes,
      fileCount: summary.fileCount,
      directoryCount: summary.directoryCount,
      hasPackageJson,
      hasNodeModules,
      unnecessaryFiles,
      unnecessaryBytes,
      heavyDependencies,
      warnings,
    };
  }

  private async walk(
    currentPath: string,
    rootPath: string,
    unnecessaryFiles: UnnecessaryItem[],
    insideIgnoredTree: boolean,
    onProgress?: InspectOptions["onProgress"],
  ): Promise<WalkSummary> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    let totalBytes = 0;
    let fileCount = 0;
    let directoryCount = 0;

    const currentRel = path.relative(rootPath, currentPath) || ".";
    onProgress?.({
      phase: "scanning",
      currentLabel: currentRel,
      fileCount,
      directoryCount,
    });

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(rootPath, fullPath);

      if (entry.isDirectory()) {
        directoryCount += 1;

        const isNodeModules =
          currentPath === rootPath &&
          IGNORED_DIRS_FOR_UNNECESSARY_SCAN.has(entry.name);

        const dirReason =
          !insideIgnoredTree && !isNodeModules
            ? UNNECESSARY_DIR_RULES[entry.name]
            : undefined;

        const childSummary = await this.walk(
          fullPath,
          rootPath,
          unnecessaryFiles,
          insideIgnoredTree || isNodeModules || Boolean(dirReason),
          onProgress,
        );

        totalBytes += childSummary.totalBytes;
        fileCount += childSummary.fileCount;
        directoryCount += childSummary.directoryCount;

        if (dirReason) {
          unnecessaryFiles.push({
            relativePath,
            sizeBytes: childSummary.totalBytes,
            isDirectory: true,
            reason: dirReason,
          });
        }
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        totalBytes += stat.size;
        fileCount += 1;

        if (fileCount % 50 === 0) {
          onProgress?.({
            phase: "scanning",
            currentLabel: relativePath,
            fileCount,
            directoryCount,
          });
        }

        if (!insideIgnoredTree) {
          const fileReason = this.matchUnnecessaryFile(entry.name);
          if (fileReason) {
            unnecessaryFiles.push({
              relativePath,
              sizeBytes: stat.size,
              isDirectory: false,
              reason: fileReason,
            });
          }
        }
      }
    }

    return { totalBytes, fileCount, directoryCount };
  }

  private matchUnnecessaryFile(
    fileName: string,
  ): UnnecessaryReason | undefined {
    for (const rule of UNNECESSARY_FILE_RULES) {
      if (rule.match(fileName)) {
        return rule.reason;
      }
    }
    return undefined;
  }

  private async measureNodeModules(
    nodeModulesPath: string,
    fileCount: number,
    directoryCount: number,
    onProgress?: InspectOptions["onProgress"],
  ): Promise<DependencyWeight[]> {
    const entries = await fs.readdir(nodeModulesPath, { withFileTypes: true });
    const weights: DependencyWeight[] = [];
    let dependenciesMeasured = 0;

    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        !entry.isDirectory() ||
        entry.name.startsWith(".")
      ) {
        continue;
      }

      const entryPath = path.join(nodeModulesPath, entry.name);

      if (entry.name.startsWith("@")) {
        const scopedEntries = await fs.readdir(entryPath, {
          withFileTypes: true,
        });
        for (const scoped of scopedEntries) {
          if (scoped.isSymbolicLink() || !scoped.isDirectory()) {
            continue;
          }
          const depName = `${entry.name}/${scoped.name}`;
          const scopedPath = path.join(entryPath, scoped.name);
          const sizeBytes = await this.measureDirectorySize(scopedPath);
          weights.push({ name: depName, sizeBytes });
          dependenciesMeasured += 1;

          onProgress?.({
            phase: "dependencies",
            currentLabel: depName,
            fileCount,
            directoryCount,
            dependenciesMeasured,
          });
        }
      } else {
        const sizeBytes = await this.measureDirectorySize(entryPath);
        weights.push({ name: entry.name, sizeBytes });
        dependenciesMeasured += 1;

        onProgress?.({
          phase: "dependencies",
          currentLabel: entry.name,
          fileCount,
          directoryCount,
          dependenciesMeasured,
        });
      }
    }

    weights.sort((a, b) => b.sizeBytes - a.sizeBytes);
    return weights.slice(0, this.topDependenciesLimit);
  }

  private async measureDirectorySize(dirPath: string): Promise<number> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    let size = 0;

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        size += await this.measureDirectorySize(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        size += stat.size;
      }
    }

    return size;
  }

  private async exists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}
