# leanpack-cli: article angles

Fourteen pitches with repo evidence, then a top-3 recommendation. Evidence lines were verified against the working tree (HEAD `321673c`). Build and tests were not run (`node` and `npm` are not installed in the research environment), so claims about behavior come from reading the code. See `01-codebase-deep-dive.md` for context and `02-snippets-and-diagrams.md` for the code extracts and diagrams.

Where a pitch from the brief did not match the code, the pitch is kept and an **Accuracy note** states what the code does.

---

## 1. "esbuild as a Static Analyzer: Finding Unused Lambda Dependencies Without Writing a Single Byte"

- **Audience and tone:** Tooling authors and senior JS/TS engineers. Deep technical.
- **Hook / thesis:** Most people treat esbuild as a bundler. leanpack runs it with `write: false` and `packages: "external"` only to read the metafile import graph, then falls back to regex when esbuild cannot analyze the project. The post shows how to get dependency analysis from a tool you already have.
- **Key repo evidence:**
  - `src/modules/inspector/project-inspector.ts:511-544` (`collectRuntimePackages`): build options at `:518-528`, metafile loop at `:529-535`, failure returns an empty `Set` at `:537-542`.
  - `project-inspector.ts:128-148` (`normalizePackageName`) and `:15` (`builtinModules` filter).
  - `project-inspector.ts:150-168` (`extractSpecifiersFromCode`, five regexes).
  - Fallback in `inspect()`: `project-inspector.ts:242-261`.
  - Accuracy note: the fallback triggers on an empty result (`detected.size === 0`, `:249`), not only on an esbuild failure. It also prints "Sin entry points..." ("No entry points...") even when entry points existed. Good material for a "limits of this approach" section.

## 2. "What Does Lambda Actually Ship? Computing a Production Dependency Closure by Walking node_modules"

- **Audience and tone:** Senior engineers. Systems-minded, algorithmic.
- **Hook / thesis:** `du -sh node_modules` lies because it counts dev dependencies. leanpack re-implements Node's walk-up resolution, follows `dependencies` and `optionalDependencies`, and dedupes by `realpath`, so symlinked layouts and cycles do not double count.
- **Key repo evidence:**
  - `project-inspector.ts:634-659` (`measureProductionClosure`; `queue` array consumed with `pop()` at `:639,643`, so it is a depth-first stack).
  - `project-inspector.ts:603-619` (`resolvePackageDir`, walk-up with a `node_modules` basename check at `:610-612`).
  - `project-inspector.ts:546-553` (`resolveDir`, `fs.realpath`).
  - `project-inspector.ts:481-500` (`measureDirectorySize`, skips symlinks at `:486` and nested `node_modules` at `:491`).
  - `project-inspector.ts:365` (`baselineBytes = summary.sourceBytes + closureBytes`).
  - Peer dependencies are not followed in the closure; they only influence the used/unused classification (`:263-272`, `:555-571`).
  - Diagram C in `02-snippets-and-diagrams.md`.

## 3. "Honest Metrics: Why a CLI Should Print null Instead of a Flattering Percentage"

- **Audience and tone:** Product-minded developers and tool authors. Reflective.
- **Hook / thesis:** Comparing a zip to a baseline only makes sense when both contain the same dependencies. leanpack reports `reductionVsBaselinePercent: null` in copy mode without `--install-prod` instead of inventing a win.
- **Key repo evidence:**
  - `src/cli.ts:302-308` (`baselineComparable`, `reductionVsBaselinePercent`).
  - `src/cli.ts:326-334` (console message for the `null` case, Spanish: "Modo copy sin --install-prod: el paquete no incluye dependencias, no se compara con la base.").
  - `src/cli.ts:403-406` (`savedVsBaselineBytes` and `reductionVsBaselinePercent` set to `null`).
  - `src/modules/pipeline.ts:75-100` (`FinalCliReport` types the fields as `number | null`; the file is unused, see angle 12).
  - Copy-mode skip list that omits `node_modules`: `src/modules/bundle-optimizer/helpers/files-collecter.ts:6-28`.
  - Git history: `d715307` "Fix: compare all data without node modules" shows the metric was corrected during development.
  - The README documents the metric (`README.md` section "How Size Savings Are Measured"). The committed `leanpack-report.json` shows `"mode": "copy"` and `savedVsBaselineBytes: null`.

## 4. "stdout Is an API: Building a CLI That Pipes Clean JSON into jq"

- **Audience and tone:** CLI builders. Practical.
- **Hook / thesis:** A short helper routes human output to stderr whenever `--json -` is used, and the progress bar is not created in that mode, so `leanpack . --no-upload --json - | jq` works in CI.
- **Key repo evidence:**
  - `src/cli.ts:134-137` (`jsonToStdout`, `out`).
  - `src/cli.ts:156-159` (progress bar only when `!options.verbose && !jsonToStdout && process.stdout.isTTY`).
  - `src/cli.ts:426-429` (JSON written with `process.stdout.write`).
  - `src/lib/utils/progress-bar.ts:23-30` (TTY path with `readline.cursorTo`/`clearLine`; non-TTY path prints only when the line changes).
  - Accuracy note: the non-TTY branch is not reachable from `cli.ts` because the bar is only created when `isTTY` is truthy, and it would print to stdout via `console.log` (`progress-bar.ts:29`). Present the stdout/stderr split and the TTY gating as the working mechanism.
  - `console.warn` (`src/cli.ts:122`) and `program.error` already write to stderr.

## 5. "Report First, Fail Later: Enforcing Lambda Package Size Budgets in CI"

- **Audience and tone:** DevOps and platform engineers. How-to.
- **Hook / thesis:** A size gate that fails before writing its report leaves you blind. leanpack writes the JSON first, then fails with exit code 1 on `--max-mb`, so the artifact that explains the failure exists.
- **Key repo evidence:**
  - `src/cli.ts:426-450` (JSON write, then the budget check; comment at `:444`).
  - `src/cli.ts:51-57` (`parseMaxMb`, rejects non-finite and non-positive values with `InvalidArgumentError`).
  - `src/cli.ts:79-83` (option definition).
  - `src/cli.ts:451-454` (`finally` cleanup) and `:457-461` (`parseAsync(...).catch` prints the error and calls `process.exit(1)`).
  - Accuracy note: the upload (`src/cli.ts:365-387`) happens before the budget check, so an over-budget zip is still uploaded. An upload failure throws before any report is written. Cover both as "gotchas" in the post, or fix them first and write about the fix.

## 6. "A 20-Line Glob Engine: When Not to Add a Dependency"

- **Audience and tone:** Senior engineers. Opinionated.
- **Hook / thesis:** Instead of minimatch, leanpack has a small three-mode matcher (directory segment, path suffix, basename) that covers its prune rules and normalizes Windows separators. The post covers what you gain, what you give up (`**`, `?`, brackets) and how to test it.
- **Key repo evidence:**
  - `src/modules/bundle-optimizer/helpers/optimizer-utils.ts:3-6` (`normalizeRelPath`), `:8-12` (`globToRegExpSource`), `:14-32` (`matchesPattern`).
  - `src/cli.ts:36-49` (`PRUNE_PATTERNS`) and `src/cli.ts:282-287` (use in `pruneUnwantedFiles`); `src/modules/bundle-optimizer/bundle-optimizer.ts:91-130`.
  - Accuracy note: the file is 32 lines and the matcher takes about 25 of them, so "20-line" is rounded down; consider "A 30-Line Glob Engine". The escape step at `optimizer-utils.ts:10` does not escape `?`, so `?` is passed to `RegExp` as a quantifier instead of being rejected or treated as a wildcard. No current pattern uses it.
  - There are no tests for the matcher, so the "how to test it" section would be new work.

## 7. "Reading serverless.yml Without Running Serverless"

- **Audience and tone:** Serverless Framework users. Practical.
- **Hook / thesis:** Handler strings like `src/api.main` hide file paths, extensions and `${}` interpolation. The post walks through a small static resolver and the edge cases it deliberately refuses to guess.
- **Key repo evidence:** all in `src/modules/inspector/entry-points.ts`.
  - `:5-11` (extension list and convention fallbacks), `:15-20` (`resolveHandlerFile`, split on the last dot at `:16`).
  - `:36-42` (`functions` as a string: warn and stop), `:43-47` (object or array of objects), `:49` (skip handlers containing `${`).
  - `:50-56` (missing handler file produces a warning), `:60-64` (parse error produces a warning), `:68-77` (convention fallback and "no entry points" warning).
  - Accuracy note: only the first existing file of `serverless.yml` / `serverless.yaml` is read; the `break` at `:65` (and `:41`) stops the loop even when that file yields no entries. The `${` skip is silent (no warning).
  - README description of the same rules: `README.md` section "Entry Point Discovery & Mode Selection".

## 8. "Don't Ship the AWS SDK Twice: Lambda-Aware Bundling Defaults"

- **Audience and tone:** AWS Lambda developers. Practical.
- **Hook / thesis:** Node 18+ Lambda runtimes already include SDK v3, so leanpack marks `@aws-sdk/*` external by default, warns about native binaries that must be built for Linux, and flags frontend frameworks.
- **Key repo evidence:**
  - `src/cli.ts:88-91` (`--no-external-sdk`) and `src/cli.ts:260` (`external: options.externalSdk ? ["@aws-sdk/*"] : []`).
  - `src/modules/bundle-optimizer/bundle-optimizer.ts:50-64` (esbuild options: `platform: "node"`, `target` default `node18`, `format` default `cjs`, `minify`, `metafile`).
  - `src/modules/inspector/project-inspector.ts:16-35` (`AWS_SDK_V3`, `NATIVE_PACKAGES`, `FRONTEND_PACKAGES`) and `:293-311` (the three warnings).
  - `src/cli.ts:33-34,343-351` (50 MB zipped and 250 MB unzipped Lambda limits).
  - Caveat for the article: whether a given Lambda runtime version includes SDK v3 is a statement from the tool's own warning text; verify against AWS documentation before publishing.

## 9. "Graceful Degradation in Developer Tools: Two Modes, Two Analyzers, Zero Crashes"

- **Audience and tone:** Architects. Design-focused.
- **Hook / thesis:** leanpack falls back from esbuild analysis to regex, picks copy mode when it finds no entry points, and labels these downgrades with warnings. The post is about designing tools that keep working on messy projects while staying honest about precision.
- **Key repo evidence:**
  - Analyzer fallback: `project-inspector.ts:511-544` and `:249-261`.
  - Mode selection: `src/cli.ts:153` (`bundle` if entry points exist, else `copy`); entry-point fallbacks `entry-points.ts:68-77`.
  - Result objects instead of throws: `bundle-optimizer.ts:18-89` (`BundleResult.success` and `message`; types in `bundle-optimizer.types.ts:14-21`).
  - Non-fatal failure of `--install-prod`: `src/cli.ts:272-279`.
  - Warning list surfaced in console and JSON: `src/cli.ts:243-246,421`.
  - Accuracy note: the brief mentioned a fallback from bundle mode to copy mode. The code does not do that. If `buildBundle` fails, `cli.ts` throws and the run exits with code 1 (`src/cli.ts:263-265`). The mode is chosen once, before building. Write the post around "two analyzers, two modes, chosen up front" and describe the bundle failure path as a hard failure.
  - Counter-example worth including: the regex fallback warning is reused for the "esbuild found nothing" case (`project-inspector.ts:249-260`).

## 10. "Temp Dirs, Streams and finally: Resource Hygiene in a Node.js CLI"

- **Audience and tone:** Node.js engineers. Hands-on.
- **Hook / thesis:** `mkdtemp` workspaces, `try/finally` cleanup, destroying the read stream after an S3 upload, and deleting half-written zips are small details that keep a CLI from leaving garbage on CI runners.
- **Key repo evidence:**
  - `bundle-optimizer.ts:24` (`mkdtempSync`), `:41-43` and `:76-88` (cleanup on failure), `:132-135` (`cleanupTempDir`, `rmSync` with `recursive` and `force`).
  - `bundle-optimizer.ts:137-207` (`createArchive`; partial zip removed at `:201-206`).
  - `src/modules/s3-uploader/s3-uploader.ts:22-35` (`createReadStream`, `destroy()` in `finally`).
  - `src/cli.ts:249-251` (archive temp dir), `:310-317` (zip copied out before cleanup, with the comment "Conservar el zip antes de que el finally borre el directorio temporal", meaning "Keep the zip before the finally block deletes the temp directory"), `:451-454` (`finally`).
  - Two temp directories exist per run: one made by `buildBundle` (returned as `bundlePath`) and one for the zip (`archiveTempDir`). Both are removed in the same `finally` (`src/cli.ts:452-453`); `buildBundle` removes its own directory itself when it fails and returns `bundlePath` as `undefined`, which `cleanupTempDir` ignores (`bundle-optimizer.ts:132-133`).
  - `progressBar?.stop()` also sits in a `finally` (`src/cli.ts:185-187`), which restores the terminal line if inspection throws.

## 11. "Is Your Lambda Zip Reproducible? Auditing Determinism in a Packaging Tool"

- **Audience and tone:** DevOps and supply-chain security. Investigative.
- **Hook / thesis:** Same source, different zip hash. Unsorted directory listing and real modification times make leanpack's archives non-deterministic. The post shows how to detect this and fix it with sorted entries and fixed dates.
- **Key repo evidence:**
  - `src/modules/bundle-optimizer/helpers/files-collecter.ts:30-49` (`collectFiles`, `readdirSync` order, `mtime` stored in `modified` at `:43`).
  - `bundle-optimizer.ts:184-191` (entry loop; `archive.file(file.path, { name })` with no `date`).
  - `bundle-optimizer.ts:155,160-162` (zlib level 9).
  - Status: derived from reading the code. The article should include a measured experiment (run twice, compare `sha256sum`) before claiming non-reproducibility. That experiment was not run for this research.
  - Related: `ArchiveInfo.created` (`bundle-optimizer.ts:196-200`) is metadata returned to the caller. It is not written into the zip.

## 12. "The Half-Finished Refactor: Lessons from an Unused pipeline.ts"

- **Audience and tone:** Open-source contributors and maintainers. Candid.
- **Hook / thesis:** A phase-based pipeline exists in the repo but nothing imports it, constants are duplicated, and the README says S3 upload is missing when it is not. The post uses this as a case study of how small projects drift and how to land a refactor.
- **Key repo evidence:**
  - `src/modules/pipeline.ts` (539 lines): phase functions at `:139,184,227,300,425,473,517`; types at `:18-100`; `FinalCliReport` at `:75-100`.
  - No importer: `grep -rn "pipeline\|json-export" src` returns no import of either module.
  - Broken imports in `pipeline.ts`: `./index.js` (`:16`) and `../inspector/project-inspector.js` (`:5`) do not exist as files (`src/modules/index.ts`, `src/inspector/`). Whether `tsc` reports errors was not tested.
  - Duplicates: `PRUNE_PATTERNS` at `src/cli.ts:36-49` and `pipeline.ts:106-119`; `out` helper at `src/cli.ts:136-137` and `pipeline.ts:172-173`.
  - `src/lib/utils/json-export.ts:8-20` (`exportJson`) is unused; the inline writer is at `src/cli.ts:426-442`.
  - README: `README.md:170` says the S3 uploader is not implemented; the code uploads (`src/cli.ts:365-387`). A stale code comment at `src/cli.ts:352` says "Aquí irá S3Uploader..." ("S3Uploader will go here...").
  - Timeline: `pipeline.ts` was added in the most recent commit `321673c` ("Add: s3 uploader"); `README.md` was last changed in `6e688c6`.
  - Generated artifacts are committed (`leanpack-report.json`, `.leanpack/leanpack-cli-bundle.zip`) although the README recommends ignoring them (`README.md:157-165`).

## 13. "Strict-Mode TypeScript for CLIs: noUncheckedIndexedAccess, verbatimModuleSyntax and NodeNext ESM"

- **Audience and tone:** TypeScript developers. Reference style.
- **Hook / thesis:** Which strict flags pay off in a filesystem-heavy CLI (for example `segments[segments.length - 1] ?? ""`) and what ESM plus NodeNext requires.
- **Key repo evidence:**
  - `tsconfig.json:5-7` (`module`, `moduleResolution` `nodenext`, `target` `esnext`), `:15-20` (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`, `noUncheckedSideEffectImports`, `moduleDetection: force`), `:11-13` (source maps and declarations), `:23` (`include`).
  - `package.json:7` (`"type": "module"`), `:9-11` (`bin`), `:21-24` (scripts), `:48-50` (`engines`).
  - Index-access patterns: `optimizer-utils.ts:17` (`segments[segments.length - 1] ?? ""`), `project-inspector.ts:144,147` (`parts[0]`, `parts[1]` with a `string | undefined` return type at `:128`), `:162` (`match[1]` guarded by `if`), `:643` (`queue.pop()!`).
  - `verbatimModuleSyntax` in use: `import type { ... }` at `project-inspector.ts:3-10` and `bundle-optimizer.ts:7-14`; inline `type` modifier at `bundle-optimizer.types.ts:1`.
  - NodeNext requirement: relative imports end in `.js` (`src/cli.ts:6-17`).
  - Shebang `#!/usr/bin/env node` in the TypeScript source (`src/cli.ts:1`) works as a bin entry after `tsc` emits `dist/cli.js`; whether the executable bit is set on the emitted file was not checked.
  - Version note: package.json declares `typescript ^7.0.2` and the installed version is 7.0.2. Check the TypeScript release notes for this version before writing about flag behavior; the research did not run the compiler.

## 14. "From PlantUML to Shipped CLI: Planning-First Development on a Solo Project"

- **Audience and tone:** Product-minded and indie developers. Narrative.
- **Hook / thesis:** leanpack started from `PLANNING.md` and four UML diagrams. Comparing the plan to the code shows what survived contact with reality: S3 upload wiring, the report schema, the pipeline extraction.
- **Key repo evidence:**
  - `PLANNING.md` (330 lines, Spanish): vision `:3-13`, MVP scope `:15-32`, CLI contract `:34-49`, report schema `:51-75`, diagrams `:77-279`, S3 and security `:281-288`, planned layout `:290-314`, roadmap and test plan `:316-330`.
  - Diagram files: `docs/diagrams/class_diagram.puml` (113 lines), `sequence_diagram.puml` (33), `activities_diagram.puml` (60), `components_diagram.puml` (19).
  - Git: `89df1a8` "Add: project planning" (2026-11-30) precedes the first config commit `f3ca479` the same day.
  - What matched: CLI flags (`PLANNING.md:38-49` vs `src/cli.ts:63-102`); upload then report then budget exit order (`activities_diagram.puml` vs `src/cli.ts:365-450`); `--no-upload`; credentials from the default chain (`PLANNING.md:283` vs `s3-uploader.ts:18-20`).
  - What changed: report schema grew from 9 top-level fields (`PLANNING.md:51-75`) to 24 (`src/cli.ts:390-424`) with a baseline concept the plan never mentioned; the `SizeReporter` class (`PLANNING.md:112`) was never built as a unit; build now precedes prune (`sequence_diagram.puml:16-18` vs `src/cli.ts:255,282`); S3 key naming differs (`PLANNING.md:284` vs `src/cli.ts:368-369`); planned `tests/` directory does not exist (`PLANNING.md:307,326-330`); planned `PutObjectTagging` metadata is absent.
  - Verify before publishing: the plan's own statement that diagrams live in `docs/diagrams/classes.puml` etc. (`PLANNING.md:81`) differs from the actual file names (`*_diagram.puml`).

---

## Top 3 recommendations

1. **Angle 1, esbuild as a static analyzer.** The technique is new to most readers, needs only a short code sample (`project-inspector.ts:511-544`), and applies to any Node project that already depends on esbuild. The limits (regex fallback, the empty-result ambiguity) give the post a credible "what to watch out for" section.

2. **Angle 2, production dependency closure.** It is a real algorithm with a clear diagram (Diagram C in `02-snippets-and-diagrams.md`) and a measurable payoff: the `baselineBytes` figure compared with `du` on `node_modules`. A reproducible demo with a symlinked package and a dependency cycle would make the post concrete. The repo's own `leanpack-report.json` shows 51 production packages and a 13,215,932-byte baseline against a 73,115,690-byte folder (committed report values; produced by the author's run, not re-measured here).

3. **Angle 5 combined with angle 4, a CI story.** "Report first, fail later" plus clean `--json -` output gives copy-pasteable commands for DevOps readers, for example `leanpack . --no-upload --json report.json --max-mb 10` followed by an artifact upload that runs on failure. Before publishing, decide whether to fix the two ordering gaps found in the code (upload runs before the budget check, and an upload failure skips the report) or to describe them honestly in the post.
