import { type Metafile } from "esbuild";

export type BundleConfig = {
  mode: "bundle" | "copy";
  target?: string;
  format?: "cjs" | "esm";
  minify?: boolean;
  sourcemap?: boolean;
  external?: string[];
  workingDir?: string;
  excludePatterns?: string[];
};

export type BundleResult = {
  success: boolean;
  message: string;
  bundlePath?: string;
  files?: FileInfo[];
  warnings?: string[];
  metafile?: Metafile;
};

export type PruneResult = {
  success: boolean;
  message: string;
  keptFiles?: FileInfo[];
  removedFiles?: FileInfo[];
  removedCount?: number;
};

export type PruneRules = {
  excludePatterns?: string[];
};

export type FileInfo = {
  path: string;
  size: number;
  modified: Date;
};

export type ArchiveInfo = {
  archivePath: string;
  size: number;
  created: Date;
};
