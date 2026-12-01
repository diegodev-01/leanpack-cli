# Leanpack CLI

A CLI tool to inspect, optimize, package, and measure deployment size savings for AWS Serverless (Node.js / TypeScript) projects.

## Overview

`leanpack` audits your Serverless project before deployment, identifies unused or heavy production dependencies and unnecessary files, creates an optimized `.zip` deployment artifact (via `esbuild` bundling or filtered file copying), and produces a console and/or JSON savings report.

## Installation

### Run without installing

```bash
npx leanpack --no-upload
```

### Install globally

```bash
npm install -g leanpack
leanpack --help
```

### Install as a dev dependency

```bash
npm install -D leanpack
npx leanpack --no-upload
```

## Quick Start

Analyze the current project, generate an optimized `.zip` in `.leanpack/`, and skip S3 upload:

```bash
leanpack . --no-upload
```

Analyze a project, export the JSON report to `leanpack-report.json`, and fail if the resulting `.zip` exceeds 10 MB:

```bash
leanpack ./my-lambda --no-upload --json --max-mb 10
```

Print only the JSON report to `stdout` (ideal for CI/CD pipelines):

```bash
leanpack ./my-lambda --no-upload --json -
```

## CLI Usage

```bash
leanpack [targetPath] [options]
```

### Arguments

| Argument | Description | Default |
| :--- | :--- | :--- |
| `targetPath` | Path to the Serverless project directory to analyze | `.` |

### Options

| Option | Description | Default |
| :--- | :--- | :--- |
| `--bucket <bucket>` | Target Amazon S3 bucket (required unless `--no-upload` is used) | — |
| `--prefix <prefix>` | Prefix/folder inside the S3 bucket | `""` |
| `--no-upload` | Skip uploading the optimized package to S3 | `false` |
| `--json [outputPath]` | Export report as JSON (omit path for `<project>/leanpack-report.json`; pass `-` for `stdout`) | Disabled |
| `--max-mb <maxMb>` | Maximum allowed `.zip` size in MB (exits with code `1` if exceeded) | No limit |
| `--out <dir>` | Directory where the `.zip` archive will be saved | `<project>/.leanpack` |
| `--no-external-sdk` | Bundle `@aws-sdk/*` instead of marking it external | Excluded (`external`) |
| `--install-prod` | In `copy` mode, run `npm ci/install --omit=dev` inside the package before zipping | `false` |
| `--verbose` | Show detailed output (up to 20 heavy dependencies and full unnecessary-file breakdown) | `false` |
| `-V, --version` | Output the CLI version (`1.0.0`) | — |
| `-h, --help` | Display help information | — |

## How It Works

### 1. Entry Point Discovery & Mode Selection

`leanpack` automatically selects between **`bundle`** mode and **`copy`** mode:

- **Serverless config**: Reads `serverless.yml` or `serverless.yaml` and resolves `functions.*.handler` paths across `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and `.cjs` extensions (skipping external file references and `${...}` interpolated handlers).
- **Convention fallback**: Checks for `src/handler.ts`, `src/handler.js`, `src/index.ts`, or `src/index.js`.
- **`bundle` mode**: Used when at least one entry point is found. Bundles and minifies code with `esbuild` (`platform: "node"`, `target: "node18"`, `format: "cjs"`, `sourcemap: false`, `@aws-sdk/*` external by default).
- **`copy` mode**: Used when no entry points are found. Copies project files while skipping common non-deployment folders (`.git`, `node_modules`, `.serverless`, `coverage`, `dist`, `build`, `out`, `.next`, `tmp`, `__tests__`, etc.). Use `--install-prod` if you want production dependencies installed into the copied package.

### 2. Project & Dependency Inspection

During inspection, `leanpack` scans the workspace and checks:

- **Unnecessary files & directories**: Flags version control (`.git`, `.github`, `.gitlab`), editor/OS caches (`.vscode`, `.idea`, `.DS_Store`, `Thumbs.db`, `*.log`), tests & coverage (`test`, `tests`, `__tests__`, `coverage`, `.nyc_output`, `*.test.*`, `*.spec.*`), documentation (`docs`, `README*`, `CHANGELOG*`, `CONTRIBUTING*`, `LICENSE*`), source maps (`*.map`), and env files (`.env`, `.env.*`).
- **Dependency usage**: Traces runtime imports (via `esbuild` metafile when entry points exist, or regex fallback otherwise) and `peerDependencies` to report:
  - Used production dependencies
  - Unused production dependencies (candidates for removal)
  - Dev-only imports (present in `devDependencies` but missing from `dependencies`)
  - Undeclared imports (missing from `package.json`)
  - Heaviest direct production dependencies in `node_modules`
- **Serverless & compatibility warnings**: Warns about `@aws-sdk/*` (already included in AWS Lambda Node.js 18+ runtimes), native binary packages (e.g., `sharp`, `bcrypt`, `argon2`, `sqlite3`, `better-sqlite3`, `canvas`, `prisma`, `@prisma/client`, `node-sass`), frontend frameworks, and AWS Lambda size limits (50 MB zipped / 250 MB unzipped).

### 3. Pruning & Packaging

Before creating `<project-name>-bundle.zip` (zlib level 9), `leanpack` prunes unwanted artifacts matching:

`*.map`, `*.d.ts`, `*.test.*`, `*.spec.*`, `readme*`, `changelog*`, `.env`, `.env.*`, `leanpack-report.json`, `.git/`, `.leanpack/`, `.serverless/`

## How Size Savings Are Measured

Comparing a deployment bundle against the raw project folder (including the entire `node_modules` directory) can be misleading because `node_modules` contains `devDependencies` and build tooling that are **never included in a real production deployment**.

To give an accurate metric:

- **Deployment baseline (`baselineBytes`)**: Calculated from your source code bytes plus the transitive closure of production `dependencies` and `optionalDependencies` actually present in `node_modules` (excluding `devDependencies`).
- **Savings vs. baseline (`savedVsBaselineBytes` / `reductionVsBaselinePercent`)**: Compares the uncompressed package size (`unzippedBytes`) against `baselineBytes`. In `copy` mode without `--install-prod`, dependencies are not packaged, so baseline comparison is omitted (`null`).
- **Savings vs. full folder (`savedBytes` / `reductionVsFolderPercent`)**: Also reported for reference (`originalBytes - optimizedBytes`).

## JSON Report Format

Example output generated by `--json`:

```json
{
  "timestamp": "2026-12-01T23:39:39.702Z",
  "projectPath": "/path/to/my-lambda",
  "mode": "bundle",
  "entryPoints": ["src/handler.ts"],
  "originalBytes": 73115690,
  "optimizedBytes": 37065,
  "unzippedBytes": 116626,
  "baselineBytes": 13215932,
  "productionPackagesCount": 51,
  "savedBytes": 73078625,
  "savedVsBaselineBytes": 13099306,
  "reductionVsBaselinePercent": 99.12,
  "reductionVsFolderPercent": 99.95,
  "candidatesCount": 25,
  "candidatesBytes": 17518763,
  "prunedFilesCount": 1,
  "usedDependencies": ["yaml"],
  "unusedDependencies": [{ "name": "unused-pkg", "status": "review" }],
  "undeclaredImports": [],
  "devOnlyImports": [],
  "topDependencies": [{ "name": "yaml", "bytes": 686297 }],
  "warnings": [],
  "artifactPath": "/path/to/my-lambda/.leanpack/my-lambda-bundle.zip",
  "s3": {
    "uploaded": false,
    "bucket": null,
    "key": null,
    "uri": null
  }
}
```

## Recommended `.gitignore` Entries

When using `leanpack` in a project, add generated reports and archive artifacts to your `.gitignore`:

```gitignore
leanpack-report.json
.leanpack/
*.zip
```

## Known Limitations & Notices

- **`archiver` inherited vulnerabilities**: `leanpack` currently relies on `archiver` (`^8.0.0`) to generate `.zip` archives, which brings inherited transitive dependency vulnerabilities. Replacing or refactoring the archiving mechanism is planned for a future issue.
- **S3 upload status**: Although `--bucket`, `--prefix`, and `--no-upload` CLI options are validated, the `S3Uploader` integration is not yet implemented in `src/cli.ts` (`s3.uploaded` currently remains `false`). Use `--no-upload` for local runs and CI artifact checks until S3 upload support is completed.

## Development

```bash
# Install dependencies
npm install

# Run in watch mode during development
npm run dev -- ./path/to/project --no-upload

# Build TypeScript to ./dist
npm run build

# Run the built CLI
npm start -- ./path/to/project --no-upload
```

## License

MIT © diegodev-01
