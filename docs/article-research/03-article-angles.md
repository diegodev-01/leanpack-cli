# Article Angles: AWS Serverless (Community Builder Track)

The goal of this series is practical, transparent posts for serverless developers. The angles use leanpack-cli as a real case study, including its bugs and drift between docs and code. Line references were checked against the working tree on the research branch (code last changed in `321673c`). Build and tests were not run, so every behavior statement comes from reading the code. See `01-codebase-deep-dive.md` for context and `02-snippets-and-diagrams.md` for code extracts and diagrams.

Any AWS platform fact (Lambda quotas, runtime-bundled SDK, Serverless Framework deploy behavior) is marked **verify against current AWS / Serverless Framework docs before publishing**. This file contains no measurements of cold starts or hashes. Where an article needs one, the angle says so.

## Summary

| # | Working title | Primary AWS topic | Audience level |
| --- | --- | --- | --- |
| 1 | Your Lambda Zip Is Mostly Not Your Code: Measuring Deployment Package Bloat Before You Deploy | Lambda deployment packages | Beginner |
| 2 | Stop Shipping the AWS SDK v3 Twice: Lambda-Aware esbuild Defaults | Lambda runtime and AWS SDK v3 | Intermediate |
| 3 | Finding Unused Dependencies in Lambda Handlers with esbuild's Metafile | Lambda bundling | Advanced |
| 4 | Reading serverless.yml Handlers Statically: What a Packaging Tool Can and Can't Resolve | Serverless Framework | Intermediate |
| 5 | Native Modules on Lambda: Why sharp, bcrypt and Prisma Break After Deploy | Lambda OS and architecture, layers | Intermediate |
| 6 | What Actually Ends Up in Your Lambda's node_modules: Computing the Production Dependency Closure | Lambda deployment packages | Advanced |
| 7 | pnpm, Symlinks and Monorepos: Edge Cases in Lambda Packaging | Lambda packaging, monorepos | Advanced |
| 8 | Bundle or Copy? Two Ways to Package a Node.js Lambda, and Why One Metric Is Sometimes null | Lambda packaging strategies | Intermediate |
| 9 | Enforcing Lambda Package Size Budgets in CI, and the Ordering Bug I Found in My Own Tool | Lambda limits, CI/CD | Intermediate |
| 10 | Machine-Readable Packaging Reports for Serverless CI/CD | CI/CD pipelines | Intermediate |
| 11 | Uploading Lambda Artifacts to S3 with SDK v3: Streams, Credentials and Key Design | S3, SDK v3, IAM | Intermediate |
| 12 | Keeping .env Files and Secrets Out of Your Lambda Zip | Lambda configuration, SSM, Secrets Manager | Beginner |
| 13 | Why the Same Lambda Code Produces a Different Zip Hash | Artifact reproducibility, deploys | Advanced |
| 14 | Package Size and Cold Starts: What a Packaging Tool Can Honestly Claim | Lambda cold starts, CloudWatch | Intermediate |
| 15 | When the README Lags the Code: Honest Lessons from a Serverless Side Project | Build in public | Beginner |

---

## 1. Your Lambda Zip Is Mostly Not Your Code: Measuring Deployment Package Bloat Before You Deploy

- **Working title:** "Your Lambda Zip Is Mostly Not Your Code: Measuring Deployment Package Bloat Before You Deploy"
- **Target audience & Community Builder value:** Lambda developers who deploy with the Serverless Framework and have never looked inside the zip. They get a repeatable way to see what is actually shipped.
- **Core hook / serverless thesis:** Compare three numbers: total folder size, `baselineBytes` (source plus the production dependency closure) and the final zipped and unzipped size. Then show the categories of unnecessary files: source maps, tests, docs, `.env`, and editor or OS cache files.
- **Key repo evidence:**
  - `ProjectInspector.inspect`: `src/modules/inspector/project-inspector.ts:198-368`. `baselineBytes = summary.sourceBytes + closureBytes` at `:365`.
  - `walk`: `project-inspector.ts:370-468`. `totalBytes` counts everything including `node_modules` (`:440`); `sourceBytes` skips ignored trees (`:452-453`).
  - `UNNECESSARY_DIR_RULES`: `project-inspector.ts:39-51`. `UNNECESSARY_FILE_RULES`: `:53-79` (source maps, tests, OS/editor cache, env secrets, documentation).
  - Report fields `originalBytes`, `optimizedBytes`, `unzippedBytes`, `baselineBytes`, `candidatesBytes`: `src/cli.ts:390-424`. The CLI builds an inline `finalReport` object; the `FinalCliReport` interface exists only in the unused `src/modules/pipeline.ts:75-100`.
  - Without an installed `node_modules`, the inspector skips the closure and warns that the weight reflects source only (`project-inspector.ts:231-238,319-323`).
- **Honest caveat / lesson learned:** Size is a proxy for deployment weight. The tool does not measure cold starts or runtime behavior.

## 2. Stop Shipping the AWS SDK v3 Twice: Lambda-Aware esbuild Defaults

- **Working title:** "Stop Shipping the AWS SDK v3 Twice: Lambda-Aware esbuild Defaults"
- **Target audience & Community Builder value:** Node.js Lambda developers who bundle `@aws-sdk/*` packages into every function. They learn when the runtime copy is enough and how to configure the bundler for it.
- **Core hook / serverless thesis:** Node.js 18+ Lambda runtimes include SDK v3 (**verify against current AWS docs before publishing**, including which runtimes and which SDK version). leanpack therefore marks `@aws-sdk/*` external by default, offers `--no-external-sdk` to opt out, and warns when SDK packages sit in production dependencies.
- **Key repo evidence:**
  - `--no-external-sdk` option: `src/cli.ts:88-91`.
  - `external: options.externalSdk ? ["@aws-sdk/*"] : []`: `src/cli.ts:260`.
  - `AWS_SDK_V3` pattern `project-inspector.ts:16` and the warning at `:293-297`.
  - esbuild config in `buildBundle`: `src/modules/bundle-optimizer/bundle-optimizer.ts:50-64` (`platform: "node"`, `target` default `node18`, `format` default `cjs`, `minify` default `true`; the CLI passes `sourcemap: false`, `src/cli.ts:255-261`).
- **Honest caveat / lesson learned:** Relying on the runtime SDK means you do not control its exact version. Discuss when bundling your own pinned SDK is the right call. The default `node18` target should also be checked against the runtimes AWS currently supports.

## 3. Finding Unused Dependencies in Lambda Handlers with esbuild's Metafile

- **Working title:** "Finding Unused Dependencies in Lambda Handlers with esbuild's Metafile"
- **Target audience & Community Builder value:** Serverless developers and tooling authors who already use esbuild. They can reuse the technique without adopting leanpack.
- **Core hook / serverless thesis:** Treat each `serverless.yml` handler as an esbuild entry point. Run with `write: false` and `packages: "external"`, then read the external imports from the metafile. Classify packages as used, unused, dev-only or undeclared.
- **Key repo evidence:**
  - `collectRuntimePackages`: `project-inspector.ts:511-544` (options at `:518-528`, metafile loop at `:529-535`, failure returns an empty `Set` at `:537-542`).
  - `normalizePackageName`: `project-inspector.ts:128-148`. Built-in filter `BUILTINS` at `:15`.
  - `@types/*` mapping (`@scope/name` to `@types/scope__name`): `project-inspector.ts:280-291`.
  - Regex fallback in `inspect`: `project-inspector.ts:249-261`. `extractSpecifiersFromCode`: `:150-168`.
  - Diagram C in `02-snippets-and-diagrams.md`.
- **Honest caveat / lesson learned:** The regex fallback runs whenever detection returns an empty set, including when esbuild succeeds but finds no external imports, and the warning still says "Sin entry points" (`:249,258-260`). The regexes do not strip comments, so they can match imports inside comments and strings.

## 4. Reading serverless.yml Handlers Statically: What a Packaging Tool Can and Can't Resolve

- **Working title:** "Reading serverless.yml Handlers Statically: What a Packaging Tool Can and Can't Resolve"
- **Target audience & Community Builder value:** Serverless Framework users who write tooling or CI checks around `serverless.yml`. They learn which parts of the file are knowable without running the framework.
- **Core hook / serverless thesis:** A handler string like `src/api.main` must be mapped to a file: split on the last dot, then try `.ts .mts .cts .js .mjs .cjs`. Interpolated `${...}` handlers and `functions: ${file(...)}` references cannot be resolved without the framework itself.
- **Key repo evidence:** all in `src/modules/inspector/entry-points.ts`.
  - `resolveHandlerFile`: `:15-20` (`lastIndexOf(".")` at `:16`, extension list at `:5`).
  - `resolveEntryPoints`: `:22-78`. `functions` as a string produces a warning and stops (`:37-42`). A handler containing `${` is skipped (`:49`). A missing handler file produces a warning (`:50-55`).
  - `FALLBACKS`: `:6-11` (`src/handler.ts|js`, `src/index.ts|js`), used at `:68-77`.
- **Honest caveat / lesson learned:** Handlers containing `${}` are skipped silently with no warning (`:49`), and so are non-object entries in a `functions` array (`:46`). Only the first existing file of `serverless.yml` / `serverless.yaml` is read (`:29-31,65`). A whole-`functions` string reference does produce a warning (`:37-42`).

## 5. Native Modules on Lambda: Why sharp, bcrypt and Prisma Break After Deploy

- **Working title:** "Native Modules on Lambda: Why sharp, bcrypt and Prisma Break After Deploy"
- **Target audience & Community Builder value:** Developers who build on macOS or Windows and deploy to Lambda. They get a checklist of fixes for a common post-deploy failure.
- **Core hook / serverless thesis:** Packages with native binaries must be built for Lambda's Linux OS and CPU architecture (x86_64 or arm64). leanpack detects such packages and warns but does not fix anything. The post explains the fix options: build in a Lambda-compatible container, use Lambda layers, or do platform-specific installs. **Verify the current options and supported architectures against AWS and each package's docs before publishing.**
- **Key repo evidence:**
  - `NATIVE_PACKAGES`: `src/modules/inspector/project-inspector.ts:17-27` (`sharp`, `bcrypt`, `argon2`, `sqlite3`, `better-sqlite3`, `canvas`, `prisma`, `@prisma/client`, `node-sass`).
  - Native-binary warning: `project-inspector.ts:298-303`.
- **Honest caveat / lesson learned:** Detection is a fixed name list, not a scan for `.node` files, so unlisted native packages go unnoticed. The warning also checks only direct production dependencies (`prodNames`).

## 6. What Actually Ends Up in Your Lambda's node_modules: Computing the Production Dependency Closure

- **Working title:** "What Actually Ends Up in Your Lambda's node_modules: Computing the Production Dependency Closure"
- **Target audience & Community Builder value:** Senior Lambda developers curious about how dependency weight is really computed. They get an algorithm they can reproduce and a way to check `du` output.
- **Core hook / serverless thesis:** `du -sh node_modules` includes dev dependencies. leanpack walks `dependencies` and `optionalDependencies` with Node-style walk-up resolution to estimate the weight that would ship to production.
- **Key repo evidence:**
  - `measureProductionClosure`: `project-inspector.ts:634-659`. The array is named `queue` but uses `pop()` (`:639,643`), so the traversal is depth-first.
  - `resolvePackageDir`: `project-inspector.ts:603-619`.
  - `measureDirectorySize`: `project-inspector.ts:481-500` (skips symlinks and nested `node_modules`).
  - `baselineBytes`: `project-inspector.ts:365`.
  - Mermaid diagram C and snippet 4 in `02-snippets-and-diagrams.md`.
- **Honest caveat / lesson learned:** All I/O is sequential, so it is slow on large trees. Peer dependencies are only partly considered: they affect used/unused classification (`:263-272`) but are not added to the closure.

## 7. pnpm, Symlinks and Monorepos: Edge Cases in Lambda Packaging

- **Working title:** "pnpm, Symlinks and Monorepos: Edge Cases in Lambda Packaging"
- **Target audience & Community Builder value:** Teams using pnpm or monorepos with Lambda. They learn which symlink and hoisting assumptions break size tooling.
- **Core hook / serverless thesis:** Realpath-based deduplication makes symlinked (pnpm-style) packages resolve to one canonical directory. But the project walk skips symlinks, there is no npm/yarn/pnpm workspace support, and peer dependencies are read only from the top-level `node_modules`.
- **Key repo evidence:**
  - `resolveDir` (`fs.realpath`): `project-inspector.ts:546-553`.
  - `seen` set in the closure: `project-inspector.ts:638,645-646`.
  - `isSymbolicLink` skips: `project-inspector.ts:175` (`collectSourceFiles`), `:392` (`walk`), `:486` (`measureDirectorySize`).
  - `readPeerDependencies`: `project-inspector.ts:555-571`, called at `:266-271` with the root `node_modules` path.
  - No references to `workspaces` anywhere in `src` or the README (`grep -rn workspaces src README.md` returns nothing).
- **Honest caveat / lesson learned:** Present "works for pnpm" as a conclusion from code reading, not a tested result. Build a small reproduction repo (pnpm project plus a workspace) before publishing.

## 8. Bundle or Copy? Two Ways to Package a Node.js Lambda, and Why One Metric Is Sometimes null

- **Working title:** "Bundle or Copy? Two Ways to Package a Node.js Lambda, and Why One Metric Is Sometimes null"
- **Target audience & Community Builder value:** Developers choosing a packaging strategy for Lambda. They learn the trade-offs and why a savings percentage can be misleading.
- **Core hook / serverless thesis:** esbuild bundle mode (with `outbase` preserving the layout for multiple handlers) versus copy mode with optional `npm ci --omit=dev`. `reductionVsBaselinePercent` is `null` when the comparison would be misleading.
- **Key repo evidence:**
  - `buildBundle`: `bundle-optimizer.ts:18-89` (`outbase: workingDir` at `:57`; copy branch at `:27-39`).
  - `copyProjectFiles` and `DEFAULT_SKIP_DIRS`: `src/modules/bundle-optimizer/helpers/files-collecter.ts:6-28,51-70`. The skip list includes `node_modules`, `dist`, `build` and `public`.
  - `installProductionDeps`: `bundle-optimizer.ts:209-217` (`execFileSync("npm", [...])`, no shell, fixed arguments).
  - `baselineComparable` and `reductionVsBaselinePercent`: `src/cli.ts:302-308`; `null` stored in the report at `:403-405`.
  - Mode selection and the `--install-prod` guard: `src/cli.ts:153,270`.
- **Honest caveat / lesson learned:** There is no automatic fallback from bundle to copy. A failed bundle throws and the process exits with code 1 (`src/cli.ts:263-265`), and `--install-prod` only applies in copy mode (`:270`).

## 9. Enforcing Lambda Package Size Budgets in CI, and the Ordering Bug I Found in My Own Tool

- **Working title:** "Enforcing Lambda Package Size Budgets in CI, and the Ordering Bug I Found in My Own Tool"
- **Target audience & Community Builder value:** Serverless teams who want a size gate in CI. They get a working pattern plus an honest bug story and its fix.
- **Core hook / serverless thesis:** `--max-mb` fails the build with exit code 1 after writing the JSON report. But the S3 upload runs before the size check, so an over-budget zip still gets uploaded, and an upload failure means no report is written. The post shows the bug, the fix (validate, write report, then upload) and a CI example.
- **Key repo evidence:** all in `src/cli.ts`, in the order the code runs.
  - `parseMaxMb`: `:51-57`; option definition `:79-83`.
  - Upload block: `:365-387` (throws on failure before the report exists).
  - JSON write: `:426-442`.
  - `--max-mb` check: `:444-450`, with the Spanish comment at `:444`: `El umbral se valida al final para que el reporte exista aunque falle` ("The threshold is validated last so the report exists even if it fails").
  - Error handling: `finally` cleanup `:451-454`; `parseAsync(...).catch` prints the message and calls `process.exit(1)` at `:457-461`.
  - Hard-coded Lambda limits and warnings: `:33-34,343-350`.
- **Honest caveat / lesson learned:** The `--max-mb` check uses zipped size only (`archive.size`), while Lambda also has an unzipped limit. `unzippedBytes` is already in the report (`:399`). **Verify the current Lambda package limits against AWS docs before publishing.**

## 10. Machine-Readable Packaging Reports for Serverless CI/CD

- **Working title:** "Machine-Readable Packaging Reports for Serverless CI/CD"
- **Target audience & Community Builder value:** CI/CD authors for serverless projects. They learn how to design CLI output so a pipeline step can consume it.
- **Core hook / serverless thesis:** `--json -` sends pure JSON to stdout and human logs to stderr, and the progress bar is disabled off-TTY, so `leanpack . --no-upload --json - | jq` works in a pipeline step. Include a sketch of a GitHub Actions job, clearly marked as an example, because the repo has no CI.
- **Key repo evidence:**
  - `jsonToStdout` and the `out` helper: `src/cli.ts:134-137`.
  - Progress-bar gating: `src/cli.ts:156-159` (`!options.verbose && !jsonToStdout && process.stdout.isTTY`).
  - Report schema: `src/cli.ts:390-424`. JSON written to stdout at `:427-429`, or to a file at `:430-441` (default `<project>/leanpack-report.json`).
  - `console.warn` at `src/cli.ts:122` already goes to stderr.
- **Honest caveat / lesson learned:** The repo itself has no workflows and no tests yet, so the CI job in the post is an untested sketch unless it is run first. The non-TTY branch of the progress bar (`src/lib/utils/progress-bar.ts:27-30`) is unreachable from the CLI today.

## 11. Uploading Lambda Artifacts to S3 with SDK v3: Streams, Credentials and Key Design

- **Working title:** "Uploading Lambda Artifacts to S3 with SDK v3: Streams, Credentials and Key Design"
- **Target audience & Community Builder value:** Developers building artifact pipelines for Lambda. They get a minimal working upload and a list of what production use needs next.
- **Core hook / serverless thesis:** `PutObjectCommand` with a read-stream body and the default credential and region chain is simple. The post then covers what production artifact pipelines need: a region flag, timeouts and retries, multipart uploads via `@aws-sdk/lib-storage` for large files, and content-addressed or versioned keys. **Verify SDK defaults and S3 limits against current AWS docs before publishing.**
- **Key repo evidence:**
  - `uploadToS3`: `src/modules/s3-uploader/s3-uploader.ts:12-36` (stream body at `:22`, `ContentType` at `:30`, `destroy()` in `finally` at `:33-35`, no explicit credentials at `:18-20`).
  - Key construction: `src/cli.ts:367-369`. The key is `<prefix>/<project>-bundle.zip` (`:291,368`), so each run overwrites the last unless bucket versioning is on.
  - No `--region` option: `uploadToS3` accepts `region` (`s3-uploader.ts:9,16`), but `src/cli.ts:372-376` never passes it.
- **Honest caveat / lesson learned:** Least-privilege IAM for the CI role (for example `s3:PutObject` on the prefix) is a recommendation, not something the tool enforces.

## 12. Keeping .env Files and Secrets Out of Your Lambda Zip

- **Working title:** "Keeping .env Files and Secrets Out of Your Lambda Zip"
- **Target audience & Community Builder value:** Lambda developers at any level who keep a local `.env`. They learn how secrets leak into packages and where to put them instead.
- **Core hook / serverless thesis:** leanpack flags `.env` and `.env.*` as `env-secrets` and prunes them, along with maps, tests and docs, using a small glob matcher. The post covers where secrets should live instead: Lambda environment variables backed by SSM Parameter Store or Secrets Manager. **Verify the current guidance and limits in AWS docs before publishing.**
- **Key repo evidence:**
  - `PRUNE_PATTERNS`: `src/cli.ts:36-49`, duplicated in `src/modules/pipeline.ts:106-119`.
  - `matchesPattern`: `src/modules/bundle-optimizer/helpers/optimizer-utils.ts:14-32`. `globToRegExpSource`: `:8-12`.
  - The `env-secrets` rule: `project-inspector.ts:70-73`. Pruning call: `src/cli.ts:282-287`; `pruneUnwantedFiles`: `bundle-optimizer.ts:91-130`.
  - In bundle mode the temp dir holds only esbuild output; `.env` files are copied only in copy mode (`bundle-optimizer.ts:27-29`).
- **Honest caveat / lesson learned:** `?` is not escaped in `globToRegExpSource` (`optimizer-utils.ts:10`), and matching is case-insensitive. Pruning is pattern-based, not a secret scanner, so a secret in any other file name still ships.

## 13. Why the Same Lambda Code Produces a Different Zip Hash

- **Working title:** "Why the Same Lambda Code Produces a Different Zip Hash"
- **Target audience & Community Builder value:** Teams that deploy often and diff artifacts. They learn how to make archives deterministic.
- **Core hook / serverless thesis:** Unsorted file order and real modification times can make archives non-deterministic, which can cause needless redeploys and noisy diffs in artifact buckets. The fix is sorted entries and a fixed date.
- **Key repo evidence:**
  - `collectFiles`: `files-collecter.ts:30-49` (`readdirSync` order; `mtime` stored at `:43`).
  - `createArchive` entry loop: `bundle-optimizer.ts:184-191`. `archive.file(file.path, { name })` passes no `date`. Compression level 9 at `:155`.
  - Proposed fix sketch: sort `files` by normalized entry name and pass a fixed `date` in the entry options.
- **Honest caveat / lesson learned:** Confirm with an experiment first: build twice, compare `sha256sum`. That has not been run. Mark every claim about how Serverless Framework or CloudFormation use hashes to decide whether to redeploy as **verify against current Serverless Framework / AWS docs**.

## 14. Package Size and Cold Starts: What a Packaging Tool Can Honestly Claim

- **Working title:** "Package Size and Cold Starts: What a Packaging Tool Can Honestly Claim"
- **Target audience & Community Builder value:** Developers who read "smaller package, faster cold start" and want to test it. They get a measurement method and wording that avoids overclaiming.
- **Core hook / serverless thesis:** Smaller packages are commonly linked to faster initialization, but leanpack measures bytes, not latency. The post proposes a method: deploy both variants, then compare `Init Duration` in the CloudWatch `REPORT` lines over many cold invocations. It shows how to report results without overclaiming. **Verify the `REPORT` line format and when `Init Duration` appears against current AWS docs.**
- **Key repo evidence:**
  - Report fields `optimizedBytes`, `unzippedBytes`, `baselineBytes`: `src/cli.ts:398-400`.
  - Minify defaults: `src/cli.ts:258` and `bundle-optimizer.ts:58`.
- **Honest caveat / lesson learned:** No cold-start data exists in the repo. The article requires new measurements, with sample size and memory/architecture settings reported alongside the numbers.

## 15. When the README Lags the Code: Honest Lessons from a Serverless Side Project

- **Working title:** "When the README Lags the Code: Honest Lessons from a Serverless Side Project"
- **Target audience & Community Builder value:** Builders of small tools and open-source maintainers. They learn how to audit their own project for drift and finish with a fix-it checklist.
- **Core hook / serverless thesis:** A build-in-public retrospective with concrete examples of drift:
  - The README says S3 upload is not implemented, but it is.
  - A stale "Aquí irá S3Uploader" comment sits above the working upload call.
  - `pipeline.ts` is unused, imports files that do not exist, and duplicates constants.
  - `json-export.ts` is unused.
  - Messages are a mix of Spanish and English.
  - Generated artifacts (`leanpack-report.json`, `.leanpack/leanpack-cli-bundle.zip`) are committed to git.
  - There are no tests and no CI.
  - The commit history shows 19 commits up to `321673c`. `PLANNING.md` came in the second commit, before any code.
- **Key repo evidence:**
  - README known limitations: `README.md:170` (S3 "not yet implemented") against the working upload at `src/cli.ts:365-387`.
  - Stale comment: `src/cli.ts:352`.
  - `src/modules/pipeline.ts`: 539 lines, no importers; broken imports `./index.js` (`:16`) and `../inspector/project-inspector.js` (`:5`); duplicated `PRUNE_PATTERNS` (`:106-119`).
  - `src/lib/utils/json-export.ts`: 20 lines, no importers.
  - Language mix: Spanish in `src/cli.ts` and the inspector, English in `bundle-optimizer.ts` messages (`:34,45,70`).
  - Tracked generated files: `git ls-files` lists `leanpack-report.json` and `.leanpack/leanpack-cli-bundle.zip`; `.gitignore` covers only `node_modules`, `.env` and `dist`.
  - Git history summary: `01-codebase-deep-dive.md` section 8.
- **Honest caveat / lesson learned:** Nobody was misled on purpose; the README was last touched before the uploader existed (`6e688c6` precedes `321673c`). The fix-it checklist at the end of the post should be applied to the repo first so the article can link to the result.

---

## Top 3 to write first

1. **Angle 9 (size budgets in CI + ordering bug).** It is practical for every serverless team and ties directly to Lambda deployment limits and CI/CD. Admitting the bug publicly gives it the transparency the Community Builder track values.
2. **Angle 3 (esbuild metafile for Lambda handlers).** It is the most novel, reusable technique in the repo. Readers can apply it without adopting leanpack.
3. **Angle 1 (measuring package bloat).** It is the entry-level post that introduces the tool and the baseline concept, and the rest of the series links back to it.

## Suggested series order

1. Angle 1: measuring package bloat
2. Angle 2: AWS SDK v3 and esbuild defaults
3. Angle 3: esbuild metafile for handlers
4. Angle 9: size budgets in CI
5. Angle 10: machine-readable reports
6. Angle 11: uploading to S3
7. Angle 12: keeping secrets out of the zip
8. Angle 6: production dependency closure
9. Angle 7: pnpm, symlinks and monorepos
10. Angle 5: native modules
11. Angle 8: bundle or copy
12. Angle 4: reading `serverless.yml`
13. Angle 13: zip hash determinism
14. Angle 14: size and cold starts
15. Angle 15: README drift retrospective

## Facts to verify before publishing

AWS and Serverless Framework facts (verify against current docs):

- [ ] Lambda deployment package limits: zipped size for direct upload, unzipped size, and the S3 upload path (hard-coded as 50 MB and 250 MB in `src/cli.ts:33-34`).
- [ ] Which Lambda Node.js runtimes bundle AWS SDK v3, and which SDK version (angle 2).
- [ ] Currently supported Node.js runtimes, and whether the default esbuild `target: "node18"` still makes sense (`bundle-optimizer.ts:54`).
- [ ] Options for native modules on Lambda: container builds, layers, platform-specific installs, and x86_64 versus arm64 (angle 5).
- [ ] How the Serverless Framework and CloudFormation decide whether to skip a deploy (hash-based or not) and what a changed zip hash triggers (angle 13).
- [ ] CloudWatch `REPORT` line format and when `Init Duration` is reported (angle 14).
- [ ] S3 `PutObject` size limits, SDK v3 retry and timeout defaults, and `@aws-sdk/lib-storage` multipart behavior (angle 11).
- [ ] Recommended place for secrets: environment variables, SSM Parameter Store and Secrets Manager (angle 12).
- [ ] Least-privilege IAM policy for the CI role that uploads artifacts (angle 11).

Repo and experiment checks:

- [ ] Re-run `grep -n` on every `path:lines` citation above; line numbers shift with any edit to `src/`.
- [ ] Run the upload-before-budget ordering bug end to end (angle 9) and test the fix before describing it as working.
- [ ] Build twice and compare `sha256sum` before claiming non-determinism (angle 13).
- [ ] Build a pnpm and workspace reproduction before making claims about symlinks (angle 7).
- [ ] Run the GitHub Actions sketch in a real repository before publishing it (angle 10).
- [ ] Collect real cold-start measurements with a stated sample size (angle 14).
- [ ] Confirm the commit count and status of the README, `pipeline.ts` and `json-export.ts` on the day of publishing (angle 15).
