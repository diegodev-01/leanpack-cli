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

import * as esbuild from "esbuild";
import { builtinModules } from "node:module";

const BUILTINS = new Set(builtinModules);
const AWS_SDK_V3 = /^@aws-sdk\//;
const NATIVE_PACKAGES = new Set([
  "sharp",
  "bcrypt",
  "argon2",
  "sqlite3",
  "better-sqlite3",
  "canvas",
  "prisma",
  "@prisma/client",
  "node-sass",
]);
const FRONTEND_PACKAGES = [
  "next",
  "nuxt",
  "react-scripts",
  "vite",
  "gatsby",
  "@angular/core",
];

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
  sourceBytes: number;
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
  ".serverless",
  ".esbuild",
  ".webpack",
  ".aws-sam",
  "cdk.out",
  ".leanpack",
  ".kiro",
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
    const devOnlyImports: string[] = [];
    const undeclaredImports: string[] = [];
    const unusedPackages: PackageUsage[] = [];

    const nodeModulesPath = path.join(rootPath, "node_modules");
    const hasNodeModules = await this.exists(nodeModulesPath);
    const packageJsonPath = path.join(rootPath, "package.json");
    const hasPackageJson = await this.exists(packageJsonPath);

    const entryPoints = options.entryPoints ?? [];
    const sourceFiles = await this.collectSourceFiles(rootPath); // solo respaldo
    let detected = new Set<string>();
    let prodNames: string[] = [];
    let closureBytes = 0;
    let closureCount = 0;

    if (!hasPackageJson) {
      warnings.push("No se encontró package.json en la raíz del proyecto.");
    } else {
      try {
        const pkg = JSON.parse(await fs.readFile(packageJsonPath, "utf-8")) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        prodNames = Object.keys(pkg.dependencies ?? {});
        if (hasNodeModules) {
          const closure = await this.measureProductionClosure(
            rootPath,
            prodNames,
          );
          closureBytes = closure.bytes;
          closureCount = closure.packages;
        }
        const prod = new Set(prodNames);
        const dev = new Set(Object.keys(pkg.devDependencies ?? {}));

        if (entryPoints.length > 0) {
          detected = await this.collectRuntimePackages(
            entryPoints,
            rootPath,
            warnings,
          );
        }
        if (detected.size === 0) {
          // Respaldo: regex sobre todo el código (menos fiable)
          for (const file of sourceFiles) {
            const content = await fs.readFile(file, "utf-8");
            for (const spec of this.extractSpecifiersFromCode(content)) {
              const name = this.normalizePackageName(spec);
              if (name && !BUILTINS.has(name)) detected.add(name);
            }
          }
          warnings.push(
            "Sin entry points: el análisis de dependencias es aproximado.",
          );
        }

        const used = new Set(detected);
        for (const name of detected) {
          if (!prod.has(name)) continue;
          for (const peer of await this.readPeerDependencies(
            nodeModulesPath,
            name,
          )) {
            if (prod.has(peer)) used.add(peer);
          }
        }

        for (const name of prodNames) {
          (used.has(name) ? usedPackages : unusedPackages).push({
            name,
            section: "dependencies",
          });
        }
        const typesOnly = (n: string) => {
          const typesName = n.startsWith("@")
            ? `@types/${n.slice(1).replace("/", "__")}`
            : `@types/${n}`;
          return dev.has(typesName) || prod.has(typesName);
        };

        const notInProd = [...detected].filter(
          (n) => !prod.has(n) && !typesOnly(n),
        );
        devOnlyImports.push(...notInProd.filter((n) => dev.has(n)));
        undeclaredImports.push(...notInProd.filter((n) => !dev.has(n)));

        if (prodNames.some((n) => AWS_SDK_V3.test(n))) {
          warnings.push(
            "Usas @aws-sdk/*: el runtime Node 18+ de Lambda ya lo incluye; márcalo como external para ahorrar peso.",
          );
        }
        const natives = prodNames.filter((n) => NATIVE_PACKAGES.has(n));
        if (natives.length > 0) {
          warnings.push(
            `Binarios nativos (${natives.join(", ")}): deben compilarse para Linux/arquitectura de Lambda.`,
          );
        }
        const front = [...prod, ...dev].filter((n) =>
          FRONTEND_PACKAGES.includes(n),
        );
        if (front.length > 0) {
          warnings.push(
            `Proyecto frontend detectado (${front.join(", ")}); esta herramienta está pensada para serverless y el análisis puede no ser fiable.`,
          );
        }
      } catch (error) {
        warnings.push(
          `No se pudo analizar package.json: ${error instanceof Error ? error.message : String(error)}`,
        );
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
      ? await this.measureProdDependencies(
          nodeModulesPath,
          prodNames,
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
      devOnlyImports,
      undeclaredImports,
      warnings,
      baselineBytes: summary.sourceBytes + closureBytes,
      productionPackagesCount: closureCount,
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
    let sourceBytes = 0;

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
      if (
        currentPath === rootPath &&
        (entry.name === ".leanpack" || entry.name === "leanpack-report.json")
      ) {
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
        sourceBytes += childSummary.sourceBytes;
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
          sourceBytes += stat.size;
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

    return { totalBytes, sourceBytes, fileCount, directoryCount };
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

  private async measureDirectorySize(dirPath: string): Promise<number> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    let size = 0;

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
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

  private async collectRuntimePackages(
    entries: string[],
    rootPath: string,
    warnings: string[],
  ): Promise<Set<string>> {
    const pkgs = new Set<string>();
    try {
      const result = await esbuild.build({
        entryPoints: entries,
        bundle: true,
        packages: "external",
        platform: "node",
        write: false,
        outdir: "out", // requerido con varios entry points; con write:false no se escribe nada
        metafile: true,
        logLevel: "silent",
        absWorkingDir: rootPath,
      });
      for (const input of Object.values(result.metafile.inputs)) {
        for (const imp of input.imports) {
          if (!imp.external) continue;
          const name = this.normalizePackageName(imp.path);
          if (name && !BUILTINS.has(name)) pkgs.add(name);
        }
      }
      for (const w of result.warnings) warnings.push(`esbuild: ${w.text}`);
    } catch (error) {
      warnings.push(
        `No se pudo analizar los imports con esbuild (${error instanceof Error ? error.message : String(error)}); se usó el análisis aproximado.`,
      );
      return new Set(); // el llamador usa el respaldo con regex
    }
    return pkgs;
  }

  private async resolveDir(p: string): Promise<string | undefined> {
    try {
      const real = await fs.realpath(p);
      return (await fs.stat(real)).isDirectory() ? real : undefined;
    } catch {
      return undefined;
    }
  }

  private async readPeerDependencies(
    nodeModulesPath: string,
    name: string,
  ): Promise<string[]> {
    try {
      const raw = await fs.readFile(
        path.join(nodeModulesPath, name, "package.json"),
        "utf-8",
      );
      return Object.keys(
        (JSON.parse(raw) as { peerDependencies?: Record<string, string> })
          .peerDependencies ?? {},
      );
    } catch {
      return [];
    }
  }

  private async measureProdDependencies(
    nodeModulesPath: string,
    names: string[],
    fileCount: number,
    directoryCount: number,
    onProgress?: InspectOptions["onProgress"],
  ): Promise<DependencyWeight[]> {
    const weights: DependencyWeight[] = [];
    const seen = new Set<string>();
    let dependenciesMeasured = 0;

    for (const name of names) {
      const real = await this.resolveDir(path.join(nodeModulesPath, name));
      if (!real || seen.has(real)) continue;
      seen.add(real);
      weights.push({ name, sizeBytes: await this.measureDirectorySize(real) });
      dependenciesMeasured += 1;
      onProgress?.({
        phase: "dependencies",
        currentLabel: name,
        fileCount,
        directoryCount,
        dependenciesMeasured,
      });
    }

    weights.sort((a, b) => b.sizeBytes - a.sizeBytes);
    return weights.slice(0, this.topDependenciesLimit);
  }

  private async resolvePackageDir(
    fromDir: string,
    name: string,
  ): Promise<string | undefined> {
    let dir = fromDir;
    while (true) {
      const candidate =
        path.basename(dir) === "node_modules"
          ? path.join(dir, name)
          : path.join(dir, "node_modules", name);
      const real = await this.resolveDir(candidate);
      if (real) return real;
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  }

  private async readManifest(dir: string): Promise<{
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  }> {
    try {
      return JSON.parse(
        await fs.readFile(path.join(dir, "package.json"), "utf-8"),
      );
    } catch {
      return {};
    }
  }

  private async measureProductionClosure(
    rootPath: string,
    names: string[],
  ): Promise<{ bytes: number; packages: number }> {
    const seen = new Set<string>();
    const queue = names.map((name) => ({ name, from: rootPath }));
    let bytes = 0;

    while (queue.length > 0) {
      const { name, from } = queue.pop()!;
      const dir = await this.resolvePackageDir(from, name);
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);

      bytes += await this.measureDirectorySize(dir);

      const manifest = await this.readManifest(dir);
      const deps = {
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
      };
      for (const dep of Object.keys(deps)) queue.push({ name: dep, from: dir });
    }

    return { bytes, packages: seen.size };
  }
}
