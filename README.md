# leanpack: Measure and Shrink AWS Lambda Deployment Packages for Node.js and TypeScript

`leanpack` is a CLI that audits a Serverless Framework project, measures its real AWS Lambda deployment package size against a production baseline, builds a minimal `.zip` with esbuild, and optionally uploads it to Amazon S3. It reports unused and undeclared dependencies, unnecessary files, and how many bytes you saved, in the console or as a JSON report you can enforce in CI/CD.

- **Measure, don't guess:** compares the package against your source code plus the production dependency closure, not against a `node_modules` folder full of dev tooling.
- **Smaller bundles:** esbuild bundling and minification for Node.js and TypeScript handlers, with `@aws-sdk/*` kept external by default.
- **Dependency analysis:** finds unused production dependencies, imports missing from `package.json`, and imports that only exist in `devDependencies`.
- **CI/CD size budgets:** `--max-mb` fails the build (exit code `1`) before anything is uploaded to S3.

## Table of contents

- [Why Lambda deployment packages bloat](#why-lambda-deployment-packages-bloat)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [CLI options](#cli-options)
- [How it works](#how-it-works)
- [How size savings are measured](#how-size-savings-are-measured)
- [JSON report](#json-report)
- [Package size budgets in CI/CD](#package-size-budgets-in-cicd)
- [Uploading the package to Amazon S3](#uploading-the-package-to-amazon-s3)
- [Exit codes](#exit-codes)
- [Known limitations](#known-limitations)
- [Development](#development)
- [License](#license)

## Why Lambda deployment packages bloat

A Lambda project folder grows with everyday work that has nothing to do with production:

- `devDependencies` (TypeScript, test runners, linters, `@types/*`) living in the same `node_modules` as production dependencies;
- build and test artifacts such as `dist/`, `coverage/`, source maps and `.serverless/`;
- production dependencies the code no longer imports but `package.json` still declares;
- local files like `.env` that should never be deployed.

`du -sh` counts all of it, so the number is misleading. Removing a dependency that "looks unused" can end in `Cannot find module` at runtime. `leanpack` measures what the handlers actually import, builds the package from that, and reports the difference.

## Requirements

- Node.js `>=22.12.0` (see `engines` in `package.json`).
- A Node.js or TypeScript project. Handlers are discovered from `serverless.yml` / `serverless.yaml` or by convention (see [How it works](#how-it-works)).
- For S3 uploads: AWS credentials and region available through the standard AWS SDK chain (environment variables, shared config/profile, SSO or an IAM role).

## Installation

Run without installing:

```bash
npx leanpack --no-upload
```

Install globally:

```bash
npm install -g leanpack
leanpack --help
```

Install as a dev dependency:

```bash
npm install -D leanpack
npx leanpack --no-upload
```

## Quick start

Analyze the current project, write the optimized `.zip` to `.leanpack/`, and skip the S3 upload:

```bash
leanpack . --no-upload
```

Export the report to `leanpack-report.json` and fail if the `.zip` is larger than 10 MB:

```bash
leanpack ./my-lambda --no-upload --json --max-mb 10
```

Print only the JSON report to `stdout` and filter it with `jq`:

```bash
leanpack ./my-lambda --no-upload --json - \
  | jq '{originalBytes, baselineBytes, optimizedBytes, unzippedBytes, reductionVsBaselinePercent}'
```

Upload the package to S3 under a prefix:

```bash
leanpack ./my-lambda --bucket my-artifacts-bucket --prefix lambdas/my-service
```

## CLI options

```bash
leanpack [targetPath] [options]
```

| Argument | Description | Default |
| :--- | :--- | :--- |
| `targetPath` | Serverless project directory to analyze | `.` |

| Option | Description | Default |
| :--- | :--- | :--- |
| `--bucket <bucket>` | Target Amazon S3 bucket. Required unless you pass `--no-upload`. | none |
| `--prefix <prefix>` | Prefix (folder) inside the S3 bucket. Leading and trailing `/` are removed. | `""` |
| `--no-upload` | Do not upload the optimized package to S3. | uploads |
| `--json [outputPath]` | Export the JSON report. Without a path it writes `<project>/leanpack-report.json`; with `-` it prints to `stdout`. | disabled |
| `--max-mb <maxMb>` | Maximum allowed `.zip` size in MB. Must be a positive number. If exceeded, the upload is skipped and the exit code is `1`. | no limit |
| `--out <dir>` | Directory where the `.zip` is saved. | `<project>/.leanpack` |
| `--no-external-sdk` | Include `@aws-sdk/*` in the bundle instead of marking it external. | `@aws-sdk/*` external |
| `--install-prod` | In copy mode, install production dependencies into the package before zipping. | `false` |
| `--verbose` | Show detailed output: the full unnecessary-files breakdown and up to 20 heavy dependencies instead of 5. | `false` |
| `-V, --version` | Print the CLI version. | |
| `-h, --help` | Show help and usage. | |

### Output streams: stdout vs stderr

By default, progress and results are printed to `stdout`. With `--json -`, all progress output moves to `stderr` and `stdout` contains only the JSON report, so pipes to `jq` or other tools always receive valid JSON. The interactive progress bar is shown only when `stdout` is a TTY, `--verbose` is off, and `--json -` is not used.

## How it works

The CLI runs these stages in order:

1. **Entry points and mode:** resolve handlers and choose `bundle` or `copy` mode.
2. **Inspection:** scan files, dependencies and imports; compute the baseline.
3. **Bundle or copy:** build with esbuild, or copy the project files.
4. **Pruning:** remove files that should never ship.
5. **Zip:** create `<folder-name>-bundle.zip` with zlib level 9.
6. **Copy to `--out`:** keep the artifact after temporary directories are deleted.
7. **`--max-mb` check:** runs before any S3 work.
8. **S3 upload:** only if enabled and the zip is within the budget.
9. **JSON report:** written even if the budget or the upload failed.

Temporary directories (`leanpack-bundle-*`, `leanpack-zip-*` in the OS temp folder) are always removed in a `finally` block, including on errors.

```mermaid
flowchart LR
    A["Entry points and mode"] --> B["Inspection"]
    B --> C["Bundle or copy"]
    C --> D["Pruning"]
    D --> E["Zip"]
    E --> F["Copy to --out"]
    F --> I["--max-mb check"]
    I --> G["S3 upload"]
    G --> H["JSON report"]
```

### Entry point discovery: bundle vs copy mode

- **Serverless Framework config:** reads `serverless.yml` or `serverless.yaml` and resolves each `functions.*.handler` to a file with one of `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`. Handlers containing `${...}` and `functions` that reference another file are skipped with a warning.
- **Convention fallback:** `src/handler.ts`, `src/handler.js`, `src/index.ts`, `src/index.js`.
- **`bundle` mode** (at least one entry point): esbuild bundles and minifies with `platform: "node"`, `target: "node18"`, `format: "cjs"`, no source maps, and `@aws-sdk/*` external unless you pass `--no-external-sdk`.
- **`copy` mode** (no entry points): copies the project while skipping folders such as `.git`, `node_modules`, `.serverless`, `coverage`, `dist`, `build`, `out`, `.next`, `tmp`, `logs` and `__tests__`. Dependencies are not included unless you pass `--install-prod`, which runs `npm ci --omit=dev` (or `npm install --omit=dev` without a lockfile) inside the copied package and needs network access.

### Dependency analysis and warnings

- **Import detection:** uses the esbuild metafile when entry points exist, with a regex fallback otherwise. `peerDependencies` of used packages are taken into account.
- **Classification:** used production dependencies, unused production dependencies (candidates for review), imports found only in `devDependencies`, and imports not declared in `package.json` (these fail after `npm ci`).
- **Heaviest dependencies:** the largest direct production dependencies in `node_modules`.
- **Unnecessary files:** version control (`.git`, `.github`, `.gitlab`), editor and OS caches (`.vscode`, `.idea`, `.DS_Store`, `Thumbs.db`, `*.log`), tests and coverage, documentation, source maps (`*.map`) and env files (`.env`, `.env.*`).
- **Lambda-specific warnings:** `@aws-sdk/*` usage (already provided by the Lambda Node.js 18+ runtime), native binaries that must be compiled for Lambda's Linux architecture (`sharp`, `bcrypt`, `argon2`, `sqlite3`, `better-sqlite3`, `canvas`, `prisma`, `@prisma/client`, `node-sass`), and frontend frameworks.
- **Lambda size limits:** the console warns when the zip exceeds 50 MB (too large for a direct upload to Lambda) or the unzipped size exceeds 250 MB. These are warnings only: they don't change the exit code, the upload decision or the JSON report.

### Pruning rules

Before zipping, files matching these patterns are removed from the package:

`*.map`, `*.d.ts`, `*.test.*`, `*.spec.*`, `readme*`, `changelog*`, `.env`, `.env.*`, `leanpack-report.json`, `.git/`, `.leanpack/`, `.serverless/`

## How size savings are measured

Comparing a bundle with the raw project folder, including all of `node_modules`, overstates the savings, because `devDependencies` and build tooling are never deployed. `leanpack` reports both numbers and names them clearly:

| Metric | Meaning |
| :--- | :--- |
| `originalBytes` | Size of the whole project folder. |
| `baselineBytes` | Source files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts` outside `node_modules` and build/cache folders) plus the transitive closure of `dependencies` and `optionalDependencies` present in `node_modules`. `devDependencies` are excluded. |
| `optimizedBytes` | Size of the final `.zip`. |
| `unzippedBytes` | Uncompressed size of the files in the package. |
| `savedVsBaselineBytes`, `reductionVsBaselinePercent` | `baselineBytes - unzippedBytes` and its percentage. `null` in copy mode without `--install-prod`, because that package has no dependencies to compare. |
| `savedBytes`, `reductionVsFolderPercent` | `originalBytes - optimizedBytes` and its percentage, for reference. |

Sizes use binary megabytes (1 MB = 1024 × 1024 bytes), the same unit as `--max-mb`.

## JSON report

Example output from `--json` (values are illustrative):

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

The `s3` field depends on the upload result:

- **Uploaded:** `{ "uploaded": true, "bucket": "...", "key": "...", "uri": "s3://..." }`
- **Skipped** (`--no-upload` or `--max-mb` exceeded): `uploaded` is `false` and `uri` is `null`.
- **Upload failed:** `uploaded` is `false`, `uri` is `null`, and an extra `error` object is added:

```json
"s3": {
  "uploaded": false,
  "bucket": "my-artifacts-bucket",
  "key": "lambdas/my-service/my-lambda-bundle.zip",
  "uri": null,
  "error": { "message": "Failed to upload s3://...: Access Denied", "code": "AccessDenied", "statusCode": 403 }
}
```

The Lambda size warnings are printed to the console only; they are not part of the JSON report.

## Package size budgets in CI/CD

`--max-mb` turns package size into a build gate. The check compares the `.zip` size (strictly greater than the limit fails) and runs before any S3 work, so an over-budget package is never uploaded. The JSON report is still written, and the command exits with code `1`.

Example GitHub Actions step that audits the package and enforces a 10 MB budget without uploading:

```yaml
- name: Check Lambda package size
  run: npx leanpack . --no-upload --json leanpack-report.json --max-mb 10
```

To publish the report or a summary from it, read `leanpack-report.json` in a later step (for example with `jq`), using `if: always()` so it also runs when the budget fails.

## Uploading the package to Amazon S3

When `--no-upload` is not set, `--bucket` is required. The object key is `<prefix>/<folder-name>-bundle.zip` (or just `<folder-name>-bundle.zip` without a prefix). The upload uses a single `PutObject` request with a file stream, `Content-Type: application/zip` and `Content-Length` from the file size.

- **Credentials and region:** come from the AWS SDK default chain. There is no `--region` option; set `AWS_REGION` or use a profile.
- **Fixed file name:** each upload overwrites the previous object unless the bucket has versioning enabled.
- **Failures:** an upload failure is printed as `S3 upload failed: ...`, recorded in `s3.error` in the JSON report, and the command exits with code `1`.

## Exit codes

| Code | When |
| :--- | :--- |
| `0` | The package was built (and uploaded, if enabled) within the budget. |
| `1` | `--max-mb` was exceeded, the S3 upload failed, the build failed, or the arguments were invalid (for example, a missing `--bucket` without `--no-upload`, a non-positive `--max-mb`, or a `targetPath` that is not a directory). |

## Known limitations

- **Bytes, not cold starts:** `leanpack` measures package size, not cold start latency. To measure that impact, compare Init Duration in CloudWatch before and after.
- **`--max-mb` uses the zipped size only.** The unzipped size is reported (`unzippedBytes`) and warned about above 250 MB, but it doesn't fail the build.
- **S3 upload:** single-request `PutObject`, with no multipart upload, custom retries, timeouts or object metadata. SDK defaults apply.
- **`archiver` dependency:** zip creation relies on `archiver` (`^8.0.0`), which brings inherited transitive dependency vulnerabilities. Replacing it is planned.

## Recommended `.gitignore` entries

```gitignore
leanpack-report.json
.leanpack/
*.zip
```

## Development

```bash
# Install dependencies
npm ci

# Run from source in watch mode
npm run dev -- ./path/to/project --no-upload

# Build TypeScript to ./dist
npm run build

# Run the test suite (Vitest: unit and CLI integration tests)
npm test

# Run the built CLI
npm start -- ./path/to/project --no-upload
```

The integration tests run the CLI against temporary fixture projects and a local fake S3 server, so they need no AWS account or network access. CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm run build` and `npm test` on Node.js 22.x and 24.x for pushes to `main`/`master` and for pull requests.

## License

MIT © diegodev-01
