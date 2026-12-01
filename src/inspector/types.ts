export type UnnecessaryReason =
  | "version-control"
  | "tests-coverage"
  | "source-maps"
  | "documentation"
  | "env-secrets"
  | "editor-os-cache";

export interface UnnecessaryItem {
  relativePath: string;
  sizeBytes: number;
  isDirectory: boolean;
  reason: UnnecessaryReason;
}

export interface DependencyWeight {
  name: string;
  sizeBytes: number;
}

export interface PackageUsage {
  name: string;
  section: "dependencies" | "devDependencies";
}

export interface InspectionProgress {
  phase: "scanning" | "dependencies";
  currentLabel: string;
  fileCount: number;
  directoryCount: number;
  dependenciesMeasured?: number;
}

export interface InspectOptions {
  onProgress?: (progress: InspectionProgress) => void;
  entryPoints?: string[];
}

export interface InspectionReport {
  rootPath: string;
  totalBytes: number;
  fileCount: number;
  directoryCount: number;
  hasPackageJson: boolean;
  hasNodeModules: boolean;
  devOnlyImports: string[];
  undeclaredImports: string[];
  unnecessaryFiles: UnnecessaryItem[];
  unnecessaryBytes: number;
  heavyDependencies: DependencyWeight[];
  usedPackages: PackageUsage[];
  unusedPackages: PackageUsage[];
  warnings: string[];
  baselineBytes: number;
  productionPackagesCount: number;
}