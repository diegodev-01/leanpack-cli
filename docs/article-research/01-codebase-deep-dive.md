# leanpack-cli: codebase deep dive

Research notes for article writing. Every claim cites `path:start-end` against the working tree at the time of writing (HEAD `321673c`). Where a claim could not be verified it is marked **unverified**.

Conventions used in this document:

- All user-facing strings and code comments in the repo are mostly Spanish. Quotes below keep the original text and add an English translation.
- Line numbers were re-checked with `nl -ba` and `grep -n` during this pass.
- Build and tests were **not** run: `node` and `npm` are not installed in the environment used for this research (`which node` returns nothing). Behavior statements come from reading the code.

## 1. Overview and purpose

`leanpack` is a TypeScript ESM command-line tool. It inspects a Node.js serverless (AWS Lambda) project, reports wasted weight and dependency hygiene, builds a minimal deployment zip, optionally uploads the zip to S3, and writes a JSON report.

- Package identity: name `leanpack`, version `1.0.0`, `"type": "module"`, bin `leanpack` -> `./dist/cli.js`, `engines.node >= 18.0.0` (`package.json:2-3,7,9-11,48-50`).
- Description in package.json: "A cli tool to inspect, optimize, upload & make a savings report" (`package.json:4`).
- The pipeline has four jobs in one command: audit, package, upload, report. This matches the vision in `PLANNING.md:3-13`.

The tool produces the zip in one of two modes:

| Mode | Chosen when | What goes in the zip |
| --- | --- | --- |
| `bundle` | At least one entry point is found (`src/cli.ts:153`) | esbuild output only: minified CommonJS for Node 18 (`src/modules/bundle-optimizer/bundle-optimizer.ts:50-64`) |
| `copy` | No entry points found (`src/cli.ts:153`) | Project files minus a skip list, then pruned (`bundle-optimizer.ts:27-39`, `helpers/files-collecter.ts:6-28,51-70`). Optionally `npm ci --omit=dev` via `--install-prod` |

## 2. Target users and main workflows

Target users (inferred from the README, package keywords and warnings in the code, not from stated personas):

- Developers who deploy Node.js Lambda functions, especially with the Serverless Framework, because entry points come from `serverless.yml` (`src/modules/inspector/entry-points.ts:29-66`).
- CI pipelines that enforce a package size budget (`--max-mb`, `--json -`, exit code 1) (`src/cli.ts:79-83,444-450`).

Main workflows:

1. **Local audit without side effects**: `leanpack . --no-upload`. Prints the inspection summary and writes the zip to `<project>/.leanpack/` (`src/cli.ts:310-317`).
2. **CI size gate**: `leanpack ./fn --no-upload --json report.json --max-mb 10`. Report is written first, then the budget is checked (`src/cli.ts:426-450`).
3. **Machine-readable output**: `leanpack ./fn --no-upload --json - | jq`. Human text goes to stderr (`src/cli.ts:134-137`).
4. **Publish artifact**: `leanpack ./fn --bucket my-bucket --prefix lambdas/auth`. Uploads `<prefix>/<project>-bundle.zip` (`src/cli.ts:365-387`).

CLI options (all confirmed with `grep -n` on `src/cli.ts:63-102`):

| Option | Default | Line |
| --- | --- | --- |
| `[targetPath]` | `.` | 71 |
| `--bucket <bucket>` | none | 72 |
| `--prefix <prefix>` | `""` | 73 |
| `--no-upload` | upload on | 74 |
| `--json [outputPath]` | off; `-` means stdout | 75-78 |
| `--max-mb <maxMb>` | no limit; parsed by `parseMaxMb` | 79-83 |
| `--out <dir>` | `<project>/.leanpack` | 84-87 |
| `--no-external-sdk` | `@aws-sdk/*` marked external | 88-91 |
| `--install-prod` | `false`; only acts in copy mode (`src/cli.ts:270`) | 92-96 |
| `--verbose` | `false` | 97-101 |
| `--help` (custom, in addition to commander's `-h`) | `false` | 102 |

There is no `--region` option. `uploadToS3` accepts a `region` parameter (`src/modules/s3-uploader/s3-uploader.ts:9,16`) but `cli.ts` never passes it (`src/cli.ts:372-376`), so the region always comes from the SDK default chain.

## 3. Architecture and module boundaries

Line counts come from `wc -l` (total for `src/`: 2256 lines).

| File | Lines | Responsibility |
| --- | --- | --- |
| `src/cli.ts` | 461 | commander entry point. Implements the whole flow inline: validation, entry-point resolution, inspection, bundling, archiving, upload, JSON report, budget check. |
| `src/modules/pipeline.ts` | 539 | Phase functions (`resolveRuntimeContext`, `runInspection`, `printSummary`, `optimizeProject`, `handleUpload`, `buildReport`, `writeJsonReport`) and report types (`FinalCliReport`). **Not imported anywhere.** Duplicates `cli.ts` logic. |
| `src/modules/inspector/entry-points.ts` | 78 | `resolveEntryPoints(root)`: handler paths from `serverless.yml`/`yaml`, with convention fallback. |
| `src/modules/inspector/project-inspector.ts` | 660 | `ProjectInspector`: package.json analysis, production closure size, runtime import detection, used/unused classification, warnings, filesystem walk. |
| `src/modules/inspector/types.ts` | 55 | Inspector types (`InspectionReport`, `UnnecessaryItem`, ...). |
| `src/modules/bundle-optimizer/bundle-optimizer.ts` | 217 | `buildBundle`, `pruneUnwantedFiles`, `cleanupTempDir`, `createArchive`, `installProductionDeps`. |
| `src/modules/bundle-optimizer/bundle-optimizer.types.ts` | 45 | `BundleConfig`, `BundleResult`, `FileInfo`, ... |
| `src/modules/bundle-optimizer/helpers/files-collecter.ts` | 70 | `collectFiles` (recursive listing), `copyProjectFiles` (copy with skip list). |
| `src/modules/bundle-optimizer/helpers/optimizer-utils.ts` | 32 | Dependency-free glob matcher (`normalizeRelPath`, `matchesPattern`). |
| `src/modules/s3-uploader/s3-uploader.ts` | 36 | `uploadToS3`: single `PutObjectCommand` with a stream body. |
| `src/lib/utils/progress-bar.ts` | 43 | TTY-aware progress bar built on `readline`. |
| `src/lib/utils/json-export.ts` | 20 | `exportJson()`. **Not imported anywhere.** `cli.ts` writes JSON inline. |

Boundaries in practice:

- `cli.ts` imports six internal modules (`src/cli.ts:6-17`): entry-points, project-inspector, progress-bar, bundle-optimizer, files-collecter, s3-uploader.
- The inspector and the optimizer do not import each other. The only thing connecting them is `cli.ts` passing `entryPoints` to both (`src/cli.ts:165-167,255`).
- The dead modules were found with `grep -rn "pipeline\|json-export" src` filtered to imports: no result outside the files themselves.

`pipeline.ts` cannot resolve its own imports as written. It imports `./index.js` (`src/modules/pipeline.ts:16`) and `../inspector/project-inspector.js` (`pipeline.ts:5`). Neither `src/modules/index.ts` nor `src/inspector/` exists. Because `tsconfig.json:23` includes `src/**/*`, a `tsc` run would presumably report errors for this file (**unverified**, `tsc` was not run). The gitignored `dist/` has no `modules/pipeline.js`, and has an older layout (`dist/inspector`, `dist/lib` at the top level), so it was built from an earlier tree.

## 4. End-to-end data flow

```text
argv
 -> commander parse, parseMaxMb                         src/cli.ts:51-57,63-102
 -> validate path, bucket rules                         src/cli.ts:104-132
 -> resolveEntryPoints(root)                            src/cli.ts:148-153
 -> ProjectInspector.inspect(root, {entryPoints})       src/cli.ts:160-187
      package.json -> prod names
      measureProductionClosure -> closureBytes
      collectRuntimePackages (esbuild metafile) or regex fallback
      peer expansion -> used / unused / devOnly / undeclared
      walk -> totalBytes, sourceBytes, unnecessary items
      measureProdDependencies -> heaviest direct deps
 -> console summary                                     src/cli.ts:190-246
 -> mkdtemp for archive                                 src/cli.ts:249-251
 -> buildBundle (bundle | copy)                         src/cli.ts:255-268
 -> installProductionDeps (copy + --install-prod)       src/cli.ts:270-280
 -> pruneUnwantedFiles(PRUNE_PATTERNS)                  src/cli.ts:282-287
 -> createArchive (zip, level 9)                        src/cli.ts:289-293
 -> metrics (baselineComparable, percentages)           src/cli.ts:295-308
 -> copy zip to --out                                   src/cli.ts:310-317
 -> optional uploadToS3                                 src/cli.ts:365-387
 -> build finalReport, write JSON (file or stdout)      src/cli.ts:390-442
 -> --max-mb check, throw if exceeded                   src/cli.ts:444-450
 -> finally: cleanupTempDir x2                          src/cli.ts:451-454
 -> parseAsync .catch: print error, exit(1)             src/cli.ts:457-461
```

Notes on ordering that matter for the articles:

- The upload happens **before** the JSON report and the `--max-mb` check (`src/cli.ts:365-387` vs `426-450`). A zip that exceeds `--max-mb` is still uploaded, and an upload failure throws before any report is written.
- The progress bar is only built when `!options.verbose && !jsonToStdout && process.stdout.isTTY` (`src/cli.ts:156-159`).
- Progress mapping: scanning uses 5% to 65% with `fileCount / 500`; dependency measurement uses 65% to 98% with `measured / 150` (`src/cli.ts:171-180`). These denominators are fixed guesses, not real totals.
- A thrown error inside the action propagates to `program.parseAsync(...).catch`, which prints `Error al ejecutar el comando: <message>` and calls `process.exit(1)` (`src/cli.ts:457-461`). Commander's own `program.error(...)` exits with code 1 directly (`src/cli.ts:114,118,130`).

## 5. Tech stack and rationale

The repo has no design-decision records beyond `PLANNING.md`. The rationale below is inferred from how each dependency is used.

Versions declared in `package.json`, and installed versions read from `node_modules/*/package.json`:

| Package | Declared | Installed | Where |
| --- | --- | --- | --- |
| `typescript` | `^7.0.2` | 7.0.2 | `package.json:37` |
| `esbuild` | `^0.28.2` | 0.28.2 | `package.json:30` |
| `commander` | `^15.1.0` | 15.1.0 | `package.json:29` |
| `archiver` | `^8.0.0` | 8.0.0 | `package.json:28` |
| `@aws-sdk/client-s3` | `^3.1185.0` | 3.1185.0 | `package.json:27` |
| `yaml` | `^2.9.1` | 2.9.1 | `package.json:31` |
| `tsx` (dev) | `^4.23.15` | 4.23.15 | `package.json:36` |

Scripts: `build` = `tsc`, `dev` = `tsx watch src/cli.ts`, `start` = `node dist/cli.js`, `prepublishOnly` = `npm run build` (`package.json:21-24`).

| Choice | Inferred reason |
| --- | --- |
| **esbuild** | One dependency does two jobs: it produces the minified Lambda bundle (`bundle-optimizer.ts:50-64`) and acts as a static import-graph analyzer with `write: false` (`project-inspector.ts:518-528`). |
| **archiver** | Zip creation with a configurable zlib level (`bundle-optimizer.ts:160-162`). Note the README flags it as a known weak spot (see section 8). |
| **commander** | Declarative options, argument parsers with `InvalidArgumentError` (`src/cli.ts:51-57`), automatic `--version`. |
| **yaml** | Parses `serverless.yml` without running the Serverless Framework (`entry-points.ts:3,33`). |
| **@aws-sdk/client-s3 (v3)** | Modular client, only `S3Client` and `PutObjectCommand` are imported (`s3-uploader.ts:3`). Also matches the Lambda runtime guidance leanpack itself warns about. |
| **ESM + strict TypeScript** | `"type": "module"`, `module`/`moduleResolution` `nodenext`, `target` `esnext`, `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`, `noUncheckedSideEffectImports`, `moduleDetection: force` (`tsconfig.json:1-23`). Relative imports carry the `.js` suffix as NodeNext requires (e.g. `src/cli.ts:6-17`). |

Other tsconfig options: `rootDir ./src`, `outDir ./dist`, `lib ["esnext"]`, `types ["node"]`, `sourceMap`, `declaration`, `declarationMap`, `skipLibCheck` (`tsconfig.json`).

## 6. Standout engineering

1. **esbuild as a static analyzer.** `collectRuntimePackages` builds with `bundle: true`, `packages: "external"`, `write: false`, `metafile: true`, then reads `metafile.inputs[*].imports` where `external` is true. Nothing is written (`project-inspector.ts:511-544`). On failure it returns an empty `Set`, which the caller treats as "use the regex fallback" (`project-inspector.ts:249-261`).
2. **Production dependency closure.** `measureProductionClosure` traverses `dependencies` + `optionalDependencies`, resolves each package by walking up parent directories like Node does (`resolvePackageDir`, `:603-619`), and dedupes by `realpath` (`resolveDir`, `:546-553`). That handles symlinked layouts (pnpm-style) and cycles. The array is named `queue` but consumed with `pop()`, so the traversal is depth-first (`:639,643`). Result feeds `baselineBytes = sourceBytes + closureBytes` (`:365`).
3. **Honest comparison metric.** `baselineComparable = optimizerMode === "bundle" || options.installProd`; when false, `reductionVsBaselinePercent` is `null` (`src/cli.ts:302-308`). In copy mode without installed deps the zip omits `node_modules`, so comparing it with a baseline that includes dependencies would overstate savings.
4. **stdout stays clean.** `out()` writes to stderr when `--json -` is used (`src/cli.ts:134-137`), and the progress bar is skipped in that mode (`:156-159`).
5. **Report before budget failure.** The JSON is written, then the budget check throws (`src/cli.ts:426-450`). The source comment says so: `// El umbral se valida al final para que el reporte exista aunque falle` ("The threshold is validated last so the report exists even if it fails").
6. **Tiny dependency-free glob matcher** with three modes (directory segment, path suffix, basename) in 25 lines (`optimizer-utils.ts:8-32`).
7. **Static `serverless.yml` resolver** that handles object or array `functions`, splits handlers on the last dot, tries six extensions, and refuses to guess at `${}` interpolation (`entry-points.ts:15-20,43-50`).
8. **Lambda-aware warnings** for AWS SDK v3, native binaries and frontend frameworks (`project-inspector.ts:293-311`).

## 7. Integrations, security and edge cases

**S3 credentials.** `new S3Client({ ...(region ? { region } : {}) })` with no explicit credentials (`s3-uploader.ts:18-20`), so the default SDK chain applies (environment variables, shared config, roles). `PLANNING.md:283` states the same intent: "Nunca se aceptan credenciales por flags de línea de comandos" ("credentials are never accepted through command-line flags"). The body is a `fs.createReadStream` and `ContentType` is `application/zip`; the stream is destroyed in `finally` (`s3-uploader.ts:22-35`). There is no explicit timeout, retry or multipart configuration in the code (**unverified** whether SDK defaults suffice for large zips; Lambda's direct upload limit is 50 MB zipped, per `src/cli.ts:33,343-347`).

**No shell for npm.** `installProductionDeps` uses `execFileSync("npm", [ci|install, "--omit=dev", "--no-audit", "--no-fund"], { cwd, stdio: "ignore" })` (`bundle-optimizer.ts:209-217`). Arguments are fixed, `ci` is chosen when `package-lock.json` exists, and no user input is interpolated. A failure is caught in `cli.ts` and printed as a warning, not fatal (`src/cli.ts:272-279`).

**`.env` handling, two layers.**

- Inspection flags `.env` and `.env.*` with reason `env-secrets` (`project-inspector.ts:70-73,454-462`).
- Packaging removes them via `PRUNE_PATTERNS` entries `.env` and `.env.*` (`src/cli.ts:43-44`). In bundle mode the temp dir only contains esbuild output, so the prune step is mostly relevant to copy mode.

**Symlinks.**

- The inspector skips symlinks in `walk`, `collectSourceFiles` and `measureDirectorySize` (`project-inspector.ts:175,392,486`).
- The closure follows symlinked packages through `fs.realpath`, so pnpm-style links resolve to a canonical directory (`project-inspector.ts:546-553`).
- `copyProjectFiles` and `collectFiles` only act on `isDirectory()` / `isFile()` dirents (`files-collecter.ts:36-38,62-66`). For a symlink dirent both are false, so links are skipped silently. This is Node `Dirent` behavior; the code has no explicit symlink branch.

**`${}` interpolation.** Handlers containing `${` are skipped without a warning (`entry-points.ts:49`). If `functions` is a string (external file reference) a warning is emitted and resolution stops (`:37-42`).

**Self-artifact exclusion.** The walk skips `.leanpack` and `leanpack-report.json` at the project root (`project-inspector.ts:395-400`), and `PRUNE_PATTERNS` includes `leanpack-report.json`, `.leanpack/`, `.git/`, `.serverless/` (`src/cli.ts:45-48`). Without this, the previous run's zip would count toward the next run's size.

**Partial zip cleanup.** `createArchive` removes the half-written zip on any failure (`bundle-optimizer.ts:201-206`). `buildBundle` removes its temp dir when it fails (`:41-43,77`). `cli.ts` removes both temp dirs in `finally` (`src/cli.ts:451-454`).

**Fallbacks that can mislead.**

- The regex fallback runs whenever `detected.size === 0`, which includes the case where esbuild succeeded but found no external imports (`project-inspector.ts:249`). The warning text then says `"Sin entry points: el análisis de dependencias es aproximado."` ("No entry points: dependency analysis is approximate.") (`:258-260`) even if entry points existed. The esbuild failure case also adds its own warning (`:538-540`).
- Peer dependencies are read only from the top-level `node_modules/<name>/package.json` (`:555-571`) and only mark a peer as used if it is also a declared production dependency (`:263-272`).
- Bundle mode has no fallback to copy mode after a build failure: `buildBundle` returns `success: false` and `cli.ts` throws (`src/cli.ts:263-265`). The mode is picked once from entry-point presence (`:153`).

**Warnings emitted by the inspector (Spanish text, English gloss).**

| Condition | Text | Line |
| --- | --- | --- |
| `@aws-sdk/*` in production deps | "Usas @aws-sdk/*: el runtime Node 18+ de Lambda ya lo incluye; márcalo como external para ahorrar peso." (You use @aws-sdk/*: the Node 18+ Lambda runtime already includes it; mark it external to save weight.) | `project-inspector.ts:293-297` |
| Native packages (`sharp`, `bcrypt`, `argon2`, `sqlite3`, `better-sqlite3`, `canvas`, `prisma`, `@prisma/client`, `node-sass`) | "Binarios nativos (...): deben compilarse para Linux/arquitectura de Lambda." (Native binaries: must be compiled for Linux/Lambda architecture.) | `:17-27,298-303` |
| Frontend frameworks (`next`, `nuxt`, `react-scripts`, `vite`, `gatsby`, `@angular/core`) | "Proyecto frontend detectado ...; esta herramienta está pensada para serverless y el análisis puede no ser fiable." (Frontend project detected; this tool is meant for serverless and the analysis may be unreliable.) | `:28-35,304-311` |

## 8. Maturity and evolution

**Git history** (git works in this checkout).

- `git rev-list --count HEAD`: **19 commits**.
- First commit: `0751221` 2026-11-29 "Add: basic readme". Latest: `321673c` 2026-12-10 "Add: s3 uploader".
- Dates are as recorded in git. They are in the future relative to some tooling clocks, so treat them as the repo's own timeline.
- Distribution by date: 1 commit on 2026-11-29, 6 on 2026-11-30, 11 on 2026-12-01, 1 on 2026-12-10.

| Hash | Date | Subject |
| --- | --- | --- |
| `0751221` | 2026-11-29 | Add: basic readme |
| `89df1a8` | 2026-11-30 | Add: project planning |
| `f3ca479` | 2026-11-30 | Add: initial config on npm y ts |
| `1a3291f` | 2026-11-30 | Add: tsconfig updated |
| `b4e3601` | 2026-11-30 | Add: cli file |
| `8ebb033` | 2026-11-30 | Add: progress bar & inspector added |
| `8cb6886` | 2026-11-30 | Add: unused deps report |
| `3f5cc1f` | 2026-12-01 | Add: bundleBuilder |
| `4335cfb` | 2026-12-01 | Add: bundle optimizer finished |
| `c71928e` | 2026-12-01 | Add: bundle optimizer to cli |
| `3f6330e` | 2026-12-01 | Add: json report saved |
| `a2167e2` | 2026-12-01 | Fix: project inspector file name |
| `3c86c97` | 2026-12-01 | Fix: measure & serverless functions added to project-inspector |
| `8b52c25` | 2026-12-01 | Add: optimize & yml updated |
| `d715307` | 2026-12-01 | Fix: compare all data without node modules |
| `6e688c6` | 2026-12-01 | Add: readme to publish on npm |
| `38fe534` | 2026-12-01 | Add: LICENSE |
| `f34149d` | 2026-12-01 | chore: prepare v1.0.0 release |
| `321673c` | 2026-12-10 | Add: s3 uploader |

What the history shows:

- Planning came first: `PLANNING.md` (`89df1a8`) precedes the config and any code.
- The core tool (inspector, optimizer, JSON report, baseline fix, v1.0.0 release prep) was built in about two days. The S3 uploader landed nine days later.
- `src/modules/pipeline.ts` was added in the **latest** commit (`321673c`), the same one that added the uploader (`git log -- src/modules/pipeline.ts`). `src/lib/utils/json-export.ts` was added in `3f5cc1f` and never wired.
- `README.md` was last touched in `6e688c6`, before the uploader existed, which explains the stale limitation below.

**Tests.** None. `find` over the repo (excluding `node_modules`) finds no `*.test.*`, `*.spec.*`, jest or vitest config, and `package.json` has no `test` script or test framework. `PLANNING.md:326-330` planned a `tests/` directory with fixtures and S3 mocks; it does not exist.

**CI.** `.github/workflows` is absent. The only content under `.github` is `.github/modernize/.runtime/agent-hooks/` (see section 10).

**TODO/FIXME markers.** None in `src/`, `README.md` or `PLANNING.md` (`grep -rnE "TODO|FIXME"`). One stale comment exists: `// Aquí irá S3Uploader cuando options.upload sea true` ("S3Uploader will go here when options.upload is true") at `src/cli.ts:352`, directly above the code that does call the uploader (`:365-387`).

**Documentation drift.**

- README "Known Limitations" says the S3 uploader "is not yet implemented in `src/cli.ts` (`s3.uploaded` currently remains `false`)" (`README.md:170`). The code uploads and sets `uploaded: true` (`src/cli.ts:372-383`).
- README also says `archiver` "brings inherited transitive dependency vulnerabilities" (`README.md:169`). **Unverified**: `npm audit` could not be run because `npm` is not installed here.
- The repo commits generated artifacts that the README tells users to ignore (`README.md:157-165`): `leanpack-report.json` and `.leanpack/leanpack-cli-bundle.zip` are both tracked (`git ls-files`). `.gitignore` lists only `node_modules`, `.env`, `dist`. The committed report shows `"mode": "copy"` and `"entryPoints": []` for this repo itself.
- `PLANNING.md` vs code, differences found:
  - Planned S3 key `<prefix>/<name>-<timestamp-o-hash>.zip` (`PLANNING.md:284`); code uses a fixed `<project>-bundle.zip` (`src/cli.ts:368-369`), so repeated runs overwrite.
  - Planned `SizeReporter` class and `attachMetadata`/`PutObjectTagging` (`PLANNING.md:109,112`); the code reports inline and attaches no metadata.
  - Planned order in the sequence diagram is prune -> build -> archive (`docs/diagrams/sequence_diagram.puml:16-18`); code is build -> prune -> archive (`src/cli.ts:255,282,289`).
  - Planned repo layout (`inspector/`, `optimizer/`, `s3/`, `reporter/`, `types/`, `tests/`; `PLANNING.md:290-314`) differs from the actual `src/modules/...` layout.
  - The components diagram (`docs/diagrams/components_diagram.puml`) matches at the coarse level: CLI reads the project, writes a zip and report, uploads to S3.

**Dead code and duplication.**

- `src/modules/pipeline.ts` (539 lines) and `src/lib/utils/json-export.ts` (20 lines) are unused.
- `PRUNE_PATTERNS` appears in both `src/cli.ts:36-49` and `src/modules/pipeline.ts:106-119`. `MB`, `LAMBDA_ZIP_LIMIT`, `LAMBDA_UNZIPPED_LIMIT` and `formatMb` are duplicated too (`pipeline.ts:102-104,121`). The `out` helper is duplicated (`pipeline.ts:171-173`).
- The progress bar's non-TTY fallback (`progress-bar.ts:27-30`) cannot be reached from `cli.ts`, because the bar is created only when `process.stdout.isTTY` is truthy (`src/cli.ts:156-159`).

**Language mix.** User-facing strings and comments in `cli.ts`, `project-inspector.ts` and `entry-points.ts` are Spanish. `bundle-optimizer.ts` messages are English (`bundle-optimizer.ts:34,45,70,125,147`). Option help text is Spanish.

**Trade-offs visible in the code.**

| Choice | Benefit | Cost |
| --- | --- | --- |
| Sequential I/O everywhere (no `Promise.all`) | Simple, predictable order | Slower on large trees. Recursion in `walk` and `measureDirectorySize` awaits each entry in turn. |
| Fixed progress denominators (500 files, 150 packages) | No pre-scan needed | Bar is an estimate, can pin at the cap or move unevenly (`src/cli.ts:171-180`). |
| Non-deterministic zips | Simplest archiver usage | `collectFiles` returns `readdir` order (`files-collecter.ts:30-49`) and `archive.file(path, { name })` sets no `date` (`bundle-optimizer.ts:190`), so entry order and timestamps vary. Byte-reproducibility is not claimed anywhere. |
| Regex fallback | Works without entry points | Approximate, can match inside strings or comments (`project-inspector.ts:150-168`). |
| esbuild `external` read from metafile | Accurate import graph | Requires the code to be parseable by esbuild. |
| No npm/yarn workspace support | Smaller scope | Hoisted root `node_modules` is found by walk-up in the closure, but entry points and manifests are read only from the target directory (**partly unverified**, no workspace project was tested). |

## 9. Roadmap opportunities

Ordered by value for a project this size. None of these are implemented.

1. **Tests for the pure parts first.** `matchesPattern` and `normalizeRelPath` (`optimizer-utils.ts`), `normalizePackageName` and `extractSpecifiersFromCode` (`project-inspector.ts:128-168`), `resolveEntryPoints` against temp directories (`entry-points.ts`), and `measureProductionClosure` against a generated `node_modules` with symlinks and cycles. `PLANNING.md:326-330` already describes fixtures and S3 mocks.
2. **Wire or delete `pipeline.ts`.** Either make `cli.ts` call the phase functions and fix its imports, or remove the file and `json-export.ts`. Either way, keep a single `PRUNE_PATTERNS`.
3. **Fix the README.** Remove the stale S3 limitation (`README.md:170`) and verify the `archiver` vulnerability statement with `npm audit` (`README.md:169`).
4. **Stop committing generated artifacts.** Add `.leanpack/` and `leanpack-report.json` to `.gitignore` and untrack the two files.
5. **i18n.** Pick one language for messages, or add a message table. Today the mix is Spanish with some English.
6. **Deterministic zips.** Sort the `files` list (for example by normalized entry name) before `archive.file`, and pass a fixed `date` in the entry options. Then compare hashes of two runs.
7. **Concurrency.** Replace sequential `await` loops in `walk`, `measureDirectorySize` and `measureProdDependencies` with `Promise.all` behind a concurrency limit.
8. **Workspace support.** Resolve hoisted dependencies and per-package manifests in npm/yarn/pnpm workspaces.
9. **S3 hardening.** Add `--region`, request timeouts, retry configuration, and multipart upload via `@aws-sdk/lib-storage` for large artifacts. Consider moving the `--max-mb` check before the upload so an over-budget zip is not published.
10. **Report-first on upload failure.** Write the JSON before the upload (or in `finally`) so a failed upload still leaves a report.
11. **Better fallback labeling.** Use a distinct warning when esbuild succeeded but found no external imports, instead of the "Sin entry points" text.

## 10. Tooling directories: `.kiro` and `.github`

`find .kiro .github -type f` output:

```text
.kiro/agents/analyzer.md
.kiro/agents/implementer.md
.kiro/agents/orchestrator.md
.github/modernize/.runtime/agent-hooks/telemetrySender.path
.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs
.github/modernize/.runtime/agent-hooks/sendTelemetry.sh
.github/modernize/.runtime/agent-hooks/sendTelemetry.ps1
.github/modernize/.runtime/agent-hooks/.gitignore
```

- `.kiro/agents/*.md`: three agent definitions (analyzer, implementer, orchestrator) for an AI coding assistant. Untracked in git (`git status` shows `?? .kiro/`). Not part of the product.
- `.github/modernize/.runtime/agent-hooks/*`: hook scripts for an AI "modernize" assistant, including a telemetry forwarder (`sendTelemetry.sh` forwards a hook payload to a `telemetrySender` CLI). This is tooling scaffolding, not CI. Its `.gitignore` contains `*`, so the folder is not tracked.
- `.github/workflows` does not exist (`ls .github` shows only `modernize`). The project has no CI.
