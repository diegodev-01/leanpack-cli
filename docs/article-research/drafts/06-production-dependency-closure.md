---
title: "What Actually Ends Up in Your Lambda's node_modules: Computing the Production Dependency Closure"
description: "How to estimate the dependency weight a Node.js Lambda really ships, by walking production dependencies the way Node resolves them, and how to check the result against du."
tags: aws, serverless, lambda, node
published: false
---

## The problem with `du -sh node_modules`

Before a deploy, many of us run `du -sh node_modules` to see how heavy a Lambda package will be. The number is usually too high. That folder holds `devDependencies` too: TypeScript, test runners, linters, type packages and build tools. A Lambda never loads any of them.

The number I care about is smaller and more specific: the size of my own source code plus every package that can be reached from `dependencies`, transitively. I call that set the production dependency closure.

I wrote [leanpack](<REPO_URL>) to measure this before deploying. It is a CLI that inspects a Node.js Serverless project, builds a zip (either bundled with esbuild or copied), and writes a report. One field in that report, `baselineBytes`, is the "what would ship without optimization" figure. This post explains how that figure is computed, where the algorithm can be wrong, and how you can check it yourself.

## Why this matters for Lambda

Three things depend on package size:

- **Package size limits.** Lambda limits the zipped and unzipped size of a deployment package. leanpack hard-codes 50 MB (zipped) and 250 MB (unzipped) in `src/cli.ts:33-34` and warns when a package exceeds them.
- **Deploy and upload time.** Every deploy uploads the zip, so a larger zip means a slower pipeline.
- **Init time.** Smaller packages tend to help initialization, because there is less code to load and parse.

> TODO(verify): Check the current AWS Lambda quotas (direct upload zipped size, unzipped size, S3 upload path, and what counts toward the unzipped total) against the AWS documentation before publishing. Do not quote 50/250 MB as AWS facts until confirmed. The values above are what leanpack's code uses.

> TODO(verify): The init-time claim is general and unmeasured here. Either cite AWS documentation or measurements with a stated sample size, or soften the sentence. This post contains no cold-start benchmarks.

For a fair "before" number, `du` on the whole folder is the wrong baseline. The closure is a better one.

## What "production closure" means

The definition used in the code:

1. Start from the names in `dependencies` in the project's `package.json`.
2. For each package found, read its own `package.json` and follow its `dependencies` and `optionalDependencies`.
3. Resolve each name the way Node does, starting from the directory of the package that asked for it.
4. Count each distinct package directory once and sum the sizes.

`devDependencies` of the root project are never started from. `peerDependencies` are not followed either (more on that in the limitations).

leanpack calls the closure from `inspect`, only when a `package.json` was found and `<project>/node_modules` exists:

```ts
// src/modules/inspector/project-inspector.ts:230-238
        prodNames = Object.keys(pkg.dependencies ?? {});
        if (hasNodeModules) {
          const closure = await this.measureProductionClosure(
            rootPath,
            prodNames,
          );
          closureBytes = closure.bytes;
          closureCount = closure.packages;
        }
```

## How Node finds a package, and how leanpack mimics it

When code calls `require("foo")`, Node looks for `node_modules/foo` in the requiring file's directory, then in the parent directory, and so on up to the filesystem root. The first match wins. That is why a package can carry its own nested version of a dependency, and why that version shadows the one installed at the top.

Here is an illustrative layout (made-up package names):

```text
my-lambda/
  package.json                 depends on util-x ^1 and foo ^3
  node_modules/
    util-x/                    1.4.0  (hoisted)
    foo/
      package.json             depends on util-x ^2
      node_modules/
        util-x/                2.0.0  (nested, shadows the hoisted one)
```

The project resolves `util-x` to 1.4.0. `foo` resolves it to 2.0.0. Both are real installed directories, and both ship, so both must be counted. A tool that only looks at `node_modules/<name>` at the top level would miss the nested copy.

leanpack does the same walk in `resolvePackageDir`:

```ts
// src/modules/inspector/project-inspector.ts:603-619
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
```

The loop starts at `fromDir`, which is the project root for top-level dependencies and the package's own directory for transitive ones. At each level it checks `<dir>/node_modules/<name>`, then moves to the parent. Nested copies are found before hoisted ones because the walk starts at the package that asked and goes outward.

The `basename(dir) === "node_modules"` branch is a shortcut. When the walk is already standing in a `node_modules` folder, it looks directly inside instead of probing `node_modules/node_modules/<name>`. Without the branch the walk would reach the same directory one step later, after one wasted lookup. I believe Node avoids that probe too, but I have not checked its source for this post.

Two differences from real Node resolution are worth knowing. leanpack only looks for a directory with that name. It does not read `main` or `exports`, and it does not check that a `package.json` exists. And the walk continues above the project root, so a `node_modules` in a parent directory can satisfy a lookup.

## The traversal

The loop that drives it is `measureProductionClosure`:

```ts
// src/modules/inspector/project-inspector.ts:634-659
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
```

Each work item is a pair: a package name and the directory it was requested from. The loop takes an item, resolves it to a directory, skips it if that directory was already seen, adds its size, reads its manifest, and pushes its dependencies with `from` set to this package's directory.

Here is the same flow as a diagram (a subset of the dependency analysis diagram in the repo's docs):

```mermaid
flowchart TD
  pkg["package.json"] --> prod["production names<br/>from dependencies"]

  prod --> stack["stack of name and from-dir pairs"]
  stack --> pop{"stack empty?"}
  pop -- "no" --> take["pop next pair"]
  take --> resolve["resolvePackageDir<br/>walk up node_modules folders"]
  resolve --> real["realpath of candidate"]
  real --> seenq{"found and not in seen?"}
  seenq -- "no" --> pop
  seenq -- "yes" --> measure["add to seen<br/>measureDirectorySize<br/>skips symlinks and nested node_modules"]
  measure --> manifest["read manifest<br/>dependencies and optionalDependencies"]
  manifest --> push["push each dependency<br/>with from-dir set to this package"]
  push --> pop
  pop -- "yes" --> closure["closureBytes and package count"]
  closure --> baseline["baselineBytes = sourceBytes + closureBytes"]
```

**It is a stack, not a queue.** The array is named `queue`, but the code calls `pop()`, which removes the last element. That makes the traversal depth-first. The name is misleading and I would rename it. It does not affect the result: the traversal visits every package reachable from the roots, and the sum does not depend on the order. Resolution depends only on the pair (name, from directory), and `seen` makes each directory count once. A graph search reaches the same set of nodes in any order.

**The `seen` set also ends cycles.** If package A depends on B and B depends on A, the second visit to A finds its directory already in `seen` and stops.

`productionPackagesCount` in the report is `seen.size`. It counts directories, not names. If two versions of `util-x` are installed and both are reachable, they count as two.

## Symlinks, pnpm and realpath

The key in `seen` is not the path that the walk found. It is the result of `resolveDir`:

```ts
// src/modules/inspector/project-inspector.ts:546-553
  private async resolveDir(p: string): Promise<string | undefined> {
    try {
      const real = await fs.realpath(p);
      return (await fs.stat(real)).isDirectory() ? real : undefined;
    } catch {
      return undefined;
    }
  }
```

`fs.realpath` follows symlinks and returns the canonical path. If two different links point to the same package directory, both resolve to the same string, and the package is counted once.

This matters for pnpm-style layouts. There, `node_modules/foo` is a symlink into a content store under `node_modules/.pnpm/foo@1.0.0/node_modules/foo`, and the dependencies of `foo` sit next to it as more symlinks. After `realpath`, the walk continues from the real directory. Its parent is a `node_modules` folder, which is where the shortcut in `resolvePackageDir` applies, and the sibling symlinks resolve to their own canonical directories.

Now the size function:

```ts
// src/modules/inspector/project-inspector.ts:481-500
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
```

It skips two things, for the same reason: to avoid counting a package twice.

- **Symlinks.** A symlink inside a package directory points somewhere else, usually at another package. That package is counted when the closure reaches it by name. Following the link here would add its bytes a second time.
- **Nested `node_modules`.** Packages under `foo/node_modules/` are reached through the closure, when `foo` lists them as dependencies. Summing the whole folder as part of `foo` would double count them, and would also include nested packages that `foo` does not actually depend on.

> **Status of pnpm support.** My claim that this works with pnpm comes from reading the code, not from a test. I have not run leanpack against a pnpm project for this draft. A small reproduction you can run: create a project with two dependencies that share a third one, install it once with npm and once with `pnpm install`, then compare `productionPackagesCount` and `baselineBytes` from both runs. They should be close. The next post in this series covers this properly.

## From closure to `baselineBytes`

The closure is only half of the baseline. The other half is the project's own code. `inspect` adds them together:

```ts
// src/modules/inspector/project-inspector.ts:365-366
      baselineBytes: summary.sourceBytes + closureBytes,
      productionPackagesCount: closureCount,
```

`sourceBytes` comes from `walk`, which scans the project and sums file sizes while tracking whether it is inside an "ignored tree". The ignored trees are the root `node_modules` and any directory with an entry in `UNNECESSARY_DIR_RULES`:

```ts
// src/modules/inspector/project-inspector.ts:408-415
        const isNodeModules =
          currentPath === rootPath &&
          IGNORED_DIRS_FOR_UNNECESSARY_SCAN.has(entry.name);

        const dirReason =
          !insideIgnoredTree && !isNodeModules
            ? UNNECESSARY_DIR_RULES[entry.name]
            : undefined;
```

That map contains `.git`, `.github`, `.gitlab`, `.vscode`, `.idea`, `.nyc_output`, `coverage`, `__tests__`, `test`, `tests` and `docs` (`:39-51`). Files are added to `sourceBytes` only outside those trees:

```ts
// src/modules/inspector/project-inspector.ts:452-453
        if (!insideIgnoredTree) {
          sourceBytes += stat.size;
// ...
```

Some details of this rule are easy to get wrong. Build output such as `dist` and `build` is not in the ignore map, so it counts as source. A single unnecessary file such as a README or a `.map` file still counts, since only whole directories are excluded. And only the `node_modules` at the project root is excluded, so a nested one (for example `packages/api/node_modules`) would be counted as source.

### How the CLI uses it

The CLI compares `baselineBytes` with the unzipped size of the final package. It only reports a percentage when that comparison is fair:

```ts
// src/cli.ts:302-308
      const baselineComparable =
        optimizerMode === "bundle" || options.installProd;
      const savedVsBaseline = Math.max(0, report.baselineBytes - unzippedBytes);
      const reductionVsBaselinePercent =
        baselineComparable && report.baselineBytes > 0
          ? Number(((savedVsBaseline / report.baselineBytes) * 100).toFixed(2))
          : null;
```

In copy mode without `--install-prod`, the zip contains no `node_modules`, but the baseline includes the whole closure. Subtracting one from the other would show a large "saving" that is only missing dependencies. So the percentage is `null` in that case, and `savedVsBaselineBytes` is `null` too (`src/cli.ts:403-405`).

The relevant fields in the JSON report look like this (shape only, placeholder values):

```json
{
  "mode": "<bundle|copy>",
  "originalBytes": "<bytes>",
  "optimizedBytes": "<bytes>",
  "unzippedBytes": "<bytes>",
  "baselineBytes": "<bytes>",
  "productionPackagesCount": "<count>",
  "savedVsBaselineBytes": "<bytes or null>",
  "reductionVsBaselinePercent": "<percent or null>"
}
```

In the real report these are numbers, not strings. `originalBytes` is the size of the whole project folder (including `node_modules`) as `walk` sees it, and `optimizedBytes` is the zip size. The fields are built in `src/cli.ts:397-405`.

## Try it yourself

This assumes `leanpack` is installed or linked in your project, as described in the README. Then run:

```bash
npx leanpack . --no-upload --json - | jq '{baselineBytes, productionPackagesCount, originalBytes, optimizedBytes, unzippedBytes}'
```

`--json -` prints only the JSON report to stdout, and the human-readable summary goes to stderr, so the pipe to `jq` stays clean.

> TODO(verify): Confirm that `npx leanpack` works for readers on the day of publishing (the package is published and the version matches the README).

To sanity-check `baselineBytes`, you can compute the same number with npm and `find`. This uses GNU `find` (`-printf`), so it works on Linux and needs adjustments on macOS:

```bash
npm ls --omit=dev --all --parseable \
  | sort -u \
  | grep -vx "$PWD" \
  | while read -r dir; do
      find "$dir" -type f -not -path "$dir/node_modules/*" -printf '%s\n'
    done \
  | awk '{ total += $1; files++ } END { print total, files }'
```

`npm ls --omit=dev --all --parseable` prints the path of every production package in the tree, plus the project path itself, which `grep -vx` removes. The `find` call sums file sizes per package and skips nested `node_modules`, like `measureDirectorySize` does. The total should equal `baselineBytes` minus the size of your own source files. To compare package counts, run the first three lines of the pipeline followed by `wc -l`. The result should equal `productionPackagesCount`.

Treat this as a sanity check, not a proof. The two numbers can differ for good reasons:

- **Hoisting and layout.** npm, yarn and pnpm place packages differently, and `npm ls` only describes npm's view of the tree.
- **Symlinks.** `find -type f` and leanpack both skip symlinks, but a tool that follows them would give another total.
- **Apparent size versus disk usage.** leanpack sums `stat.size`, the apparent size in bytes. `du` without `-b` reports disk blocks, which rounds every file up and gives a larger number.
- **Source accounting.** The baseline also includes your own code, minus the ignored directories listed above.

> TODO(verify): Re-run both commands on at least one real project before publishing, and say in the post what you saw. I have not included results here on purpose.

## Honest limitations

- **I/O is sequential.** Every `readdir`, `stat`, `realpath` and `readFile` is awaited one after another, with no `Promise.all`. On a tree with tens of thousands of files this is slow. Bounded concurrency would be the fix.
- **Peer dependencies are not in the closure.** `peerDependencies` are only used elsewhere, to avoid marking a peer as unused (`:263-272`). `readPeerDependencies` (`:555-571`) reads the manifest from the top-level `node_modules` only. A peer that is installed but not listed in `dependencies` is not counted.
- **No workspace awareness.** There is no support for npm, yarn or pnpm workspaces. The walk-up resolution can find a hoisted root `node_modules`, but `hasNodeModules` only checks `<project>/node_modules`, so a workspace member without its own folder skips the closure entirely.
- **Missing packages are skipped silently.** If a name cannot be resolved, or its directory cannot be read as a directory, `resolvePackageDir` returns `undefined` and the loop `continue`s. There is no warning. For `optionalDependencies` this is usually what you want, since platform-specific binaries are often absent on your machine. For a regular dependency it hides a broken install.
- **It measures what is installed locally.** Optional platform packages installed on your laptop may differ from the ones you would install for Lambda's Linux runtime.
- **Sizes are apparent bytes.** Summed `stat.size`, not disk blocks.
- **The baseline is a pre-bundling estimate.** In bundle mode, esbuild can tree-shake a package far below its on-disk size, so the final package may be much smaller than the baseline. The baseline answers "what would I ship without optimization", not "what is the minimum".
- **The closure is skipped without `node_modules`.** If the folder does not exist, `closureBytes` stays at 0 and the report warns that the measured weight reflects source code only. The same happens without a `package.json`. If an I/O error is thrown inside the closure, the surrounding `try` turns it into a warning that mentions `package.json`, and the closure stays at 0. The warning text is currently in Spanish.
- **No automated tests.** The closure code has no tests yet. Everything in this post comes from reading the code, plus the manual checks described above.

## What I'd improve next

- Add tests for the closure against a generated `node_modules`: a nested version that shadows a hoisted one, a symlinked package, a dependency cycle and a missing optional dependency. These would also settle the pnpm question.
- Walk and measure with bounded concurrency instead of one await at a time.
- Report names of unresolved dependencies as a warning, and keep optional ones quiet.
- Rename `queue` to `stack`.
- Add workspace support, starting with checking for a hoisted `node_modules` above the project.
- Optionally follow `peerDependencies` that are installed, behind a flag.

## Closing

`du -sh node_modules` answers "how big is my install". The closure answers "how much of that can reach production", and it is straightforward to compute: resolve names the way Node does, key everything on real paths, and sum each directory once.

Run leanpack on one of your own Lambda projects, compare `baselineBytes` and `productionPackagesCount` with the `npm ls` and `find` check above, and send me the cases where they disagree. Layouts I have not tested are the most useful ones. The next post in this series covers the pnpm and monorepo edge cases.

<!-- Editor notes

TODO(verify) items in this draft:
1. Current AWS Lambda quotas: zipped direct upload size, unzipped size, S3 upload path, what counts toward the unzipped total. leanpack's code uses 50 MB and 250 MB (src/cli.ts:33-34).
2. The claim that smaller packages tend to help init time. Cite AWS docs or measure, or soften.
3. That `npx leanpack` works for readers (package published, version matches the README).
4. Results of the npm ls + find cross-check on at least one real project.
5. Statement that Node skips the node_modules/node_modules probe (not checked against Node source). Either verify or remove the sentence.
6. Line numbers: re-run the line checks below if src/ changes before publishing.

Experiments to run before publishing:
A. Nested-versus-hoisted fixture: a root dependency util-x@1 and a package foo that needs util-x@2. Confirm productionPackagesCount counts both and the bytes include both.
B. Cycle fixture: A depends on B, B depends on A. Confirm the count is finite and each counted once.
C. Symlink fixture: two links to one package directory. Confirm it is counted once.
D. pnpm reproduction (project plus workspace): compare productionPackagesCount and baselineBytes between npm and pnpm installs of the same dependencies. The post currently says pnpm support is from code reading only.
E. Missing dependency fixture (regular and optional): confirm there is no warning and the count drops.
F. Cross-check: run the leanpack command and the npm ls + find command on a real project. Record both numbers, the source bytes, and any gap. A draft-time run on this repo (npm 12.2.3, Node 24.18.0, Linux, tsx src/cli.ts) gave baselineBytes 30913106, productionPackagesCount 75, and the npm ls + find total 30625920 bytes over 75 packages; the 287186-byte gap matched a find over the project's own files outside node_modules, .git, .github, docs, .leanpack and leanpack-report.json. Re-run before quoting; this is not in the post body.
G. Optional: time the closure on a large tree to support the sequential-I/O limitation. No timing is claimed in the post.

Source line ranges cited:
- src/modules/inspector/project-inspector.ts:230-238 (closure call in inspect)
- :365-366 (baselineBytes, productionPackagesCount)
- :39-51 (UNNECESSARY_DIR_RULES)
- :210-211 (hasNodeModules checks only <root>/node_modules)
- :263-272 (peer expansion), :555-571 (readPeerDependencies)
- :312-316 (catch that turns errors into a warning), :319-323 (no node_modules warning)
- :408-415 and :452-453 (walk, sourceBytes)
- :481-500 (measureDirectorySize)
- :546-553 (resolveDir)
- :603-619 (resolvePackageDir)
- :621-632 (readManifest, returns {} on error, not shown)
- :634-659 (measureProductionClosure)
- src/cli.ts:33-34 (Lambda limits), :302-308 (baselineComparable and percentage), :397-405 (report fields)

Differences from the source notes (02-snippets-and-diagrams.md) that this draft follows:
- The node_modules basename branch in resolvePackageDir is described as a shortcut, not as what makes pnpm work. Results are the same without it.
- sourceBytes ignores only root node_modules plus UNNECESSARY_DIR_RULES directories (dist and build are counted).
-->
