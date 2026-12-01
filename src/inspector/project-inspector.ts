import fs from "node:fs/promises";
import path from "node:path";
import type {
  DependencyWeight,
  InspectOptions,
  InspectionReport,
  PackageUsage,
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

const IGNORED_SOURCE_DIRS = new Set([
  "node_modules",
  ".git",
  ".github",
  ".gitlab",
  ".vscode",
  ".idea",
  ".nyc_output",
  "coverage",
  "dist",
  "build",
  "out",
  ".next",
]);

const SOURCE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

export class ProjectInspector {
  constructor(private readonly topDependenciesLimit = 10) {}

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private normalizePackageName(specifier: string): string | undefined {
    if (
      !specifier ||
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.startsWith("node:")
    ) {
      return undefined;
    }

    const parts = specifier.split("/");

    if (specifier.startsWith("@")) {
      if (parts.length < 2) {
        return undefined;
      }
      return `${parts[0]}/${parts[1]}`;
    }

    return parts[0];
  }

  private extractSpecifiersFromCode(content: string): string[] {
    const specifiers: string[] = [];
    const patterns = [
      /\bimport\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
      /\bimport\s+["']([^"']+)["']/g,
      /\bexport\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
      /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    ];

    for (const regex of patterns) {
      for (const match of content.matchAll(regex)) {
        if (match[1]) {
          specifiers.push(match[1].trim());
        }
      }
    }
    return specifiers;
  }

  private async collectSourceFiles(currentPath: string): Promise<string[]> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    const sourceFiles: string[] = [];

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_SOURCE_DIRS.has(entry.name)) {
          continue;
        }
        const nestedFiles = await this.collectSourceFiles(fullPath);
        sourceFiles.push(...nestedFiles);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (SOURCE_FILE_EXTENSIONS.has(ext)) {
          sourceFiles.push(fullPath);
        }
      }
    }

    return sourceFiles;
  }

  async inspect(
    targetPath: string,
    options: InspectOptions = {},
  ): Promise<InspectionReport> {
    const rootPath = path.resolve(targetPath);
    const warnings: string[] = [];
    const unnecessaryFiles: UnnecessaryItem[] = [];
    const usedPackages: PackageUsage[] = [];
    const unusedPackages: PackageUsage[] = [];

    const nodeModulesPath = path.join(rootPath, "node_modules");
    const hasNodeModules = await this.exists(nodeModulesPath);
    const packageJsonPath = path.join(rootPath, "package.json");
    const hasPackageJson = await this.exists(packageJsonPath);

    const sourceFiles = await this.collectSourceFiles(rootPath);

    const detectedPackages = new Set<string>();

    for (const filePath of sourceFiles) {
      const content = await fs.readFile(filePath, "utf-8");
      const specifiers = this.extractSpecifiersFromCode(content);

      for (const specifier of specifiers) {
        const pkgName = this.normalizePackageName(specifier);
        if (pkgName) {
          detectedPackages.add(pkgName);
        }
      }
    }

    if (!hasPackageJson) {
      warnings.push("No se encontró package.json en la raíz del proyecto.");
    } else {
      try {
        const rawContent = await fs.readFile(packageJsonPath, "utf-8");
        const packageJson = JSON.parse(rawContent) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        };

        const declaredEntries: PackageUsage[] = [
          ...Object.keys(packageJson.dependencies ?? {}).map((name) => ({
            name,
            section: "dependencies" as const,
          })),
          ...Object.keys(packageJson.devDependencies ?? {}).map((name) => ({
            name,
            section: "devDependencies" as const,
          })),
        ];

        const scriptsText = JSON.stringify(packageJson.scripts ?? {});
        const hasTsConfig = await this.exists(
          path.join(rootPath, "tsconfig.json"),
        );
        const hasTsSourceFiles = sourceFiles.some((filePath) =>
          /\.(ts|tsx|mts|cts)$/i.test(filePath),
        );
        const ignoredAsTooling = new Set<string>();

        for (const pkg of declaredEntries) {
          const isTypesPackage = pkg.name.startsWith("@types/");
          const isImplicitTypescript =
            pkg.name === "typescript" && (hasTsConfig || hasTsSourceFiles);
          const mentionedInScripts =
            scriptsText.includes(pkg.name) ||
            (!pkg.name.startsWith("@") &&
              new RegExp(`\\b${this.escapeRegExp(pkg.name)}\\b`).test(
                scriptsText,
              ));

          if (isTypesPackage || isImplicitTypescript || mentionedInScripts) {
            ignoredAsTooling.add(pkg.name);
          }
        }

        for (const pkg of declaredEntries) {
          if (
            detectedPackages.has(pkg.name) ||
            ignoredAsTooling.has(pkg.name)
          ) {
            usedPackages.push(pkg);
          } else {
            unusedPackages.push(pkg);
          }
        }
      } catch {
        warnings.push("No se pudo leer o parsear package.json.");
      }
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
      usedPackages,
      unusedPackages,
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
