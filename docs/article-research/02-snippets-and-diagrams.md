# leanpack-cli: snippets and diagrams

Code blocks below are extracted from the working tree by line range (HEAD `321673c`), not retyped. Line ranges were checked with `nl -ba` and `grep -n`. Comments and strings in the code are Spanish; translations are given in the prose.

Build and tests were not run (`node` and `npm` are not installed in the research environment), so behavior statements come from reading the code.

| # | File | Lines | Topic |
| --- | --- | --- | --- |
| 1 | `src/cli.ts` | 134-137, 156-159 | stdout/stderr routing and progress-bar gating |
| 2 | `src/cli.ts` | 426-450 | JSON report first, `--max-mb` check second |
| 3 | `src/modules/inspector/project-inspector.ts` | 511-544 (+ 249-261) | esbuild as a static import analyzer |
| 4 | `src/modules/inspector/project-inspector.ts` | 546-553, 603-619, 634-659 | production closure with realpath dedupe |
| 5 | `src/modules/bundle-optimizer/helpers/optimizer-utils.ts` | 8-32 | three-mode glob matcher |
| 6 | `src/modules/bundle-optimizer/bundle-optimizer.ts` | 137-207 | `createArchive` Promise/stream wrapper |
| 7 | `src/cli.ts` | 302-308 | `baselineComparable` and `null` percentage |

## Snippets

### 1. Clean stdout: `out()` helper and progress-bar gating

`src/cli.ts:134-137`

```ts
    // --- Salida -----------------------------------------------------------
    const jsonToStdout = options.json === "-";
    const out = (msg = "") =>
      jsonToStdout ? console.error(msg) : console.log(msg);
```

`src/cli.ts:156-159`

```ts
    const progressBar =
      !options.verbose && !jsonToStdout && process.stdout.isTTY
        ? createProgressBar()
        : undefined;
```

**Why it matters.** When the user passes `--json -`, the JSON report is the only thing written to stdout (`src/cli.ts:427-429`). Every human-readable line goes through `out()`, which switches from `console.log` to `console.error`. The progress bar is created only for an interactive terminal outside verbose and stdout-JSON modes. A bar writing escape sequences to stdout would corrupt the JSON.

Two details worth stating accurately in an article:

- `out` is used for all summary text, but `console.warn` at `src/cli.ts:122` (the bucket plus `--no-upload` warning) already writes to stderr, and `program.error(...)` writes to stderr too.
- `progress-bar.ts` has a non-TTY branch that prints a line only when it changes (`src/lib/utils/progress-bar.ts:27-30`), but `cli.ts` never creates the bar when `process.stdout.isTTY` is falsy, so that branch is not reachable from the CLI today. It uses `console.log`, so it would write to stdout if it were reached.

**Article use.** Angle 4 ("stdout is an API"). Show the three lines, then a CI command such as `leanpack . --no-upload --json - | jq .reductionVsBaselinePercent`.

### 2. Report first, fail later

`src/cli.ts:426-450`

```ts
      if (options.json !== undefined) {
        if (options.json === "-") {
          process.stdout.write(JSON.stringify(finalReport, null, 2) + "\n");
        } else {
          const outputPath =
            typeof options.json === "string"
              ? path.resolve(process.cwd(), options.json)
              : path.join(resolvedPath, "leanpack-report.json");

          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          fs.writeFileSync(
            outputPath,
            JSON.stringify(finalReport, null, 2) + "\n",
          );
          out(`  - Reporte JSON guardado en: ${outputPath}`);
        }
      }

      // El umbral se valida al final para que el reporte exista aunque falle
      const archiveMb = archive.size / MB;
      if (options.maxMb !== undefined && archiveMb > options.maxMb) {
        throw new Error(
          `El paquete (${archiveMb.toFixed(2)} MB) excede el límite --max-mb de ${options.maxMb} MB.`,
        );
      }
```

**Why it matters.** The comment at line 444 reads: `El umbral se valida al final para que el reporte exista aunque falle` ("The threshold is validated last so the report exists even if it fails"). A CI job that exceeds the budget still leaves `leanpack-report.json` (or the stdout JSON) behind, which explains why it failed. The thrown error reaches `program.parseAsync(...).catch`, which prints `Error al ejecutar el comando: <message>` and exits with code 1 (`src/cli.ts:457-461`). The `finally` block still cleans both temp directories (`src/cli.ts:451-454`).

The error message is Spanish: `El paquete (X MB) excede el límite --max-mb de Y MB.` ("The package (X MB) exceeds the --max-mb limit of Y MB.").

Caveats found in the code, useful for an honest article:

- The S3 upload runs **before** this block (`src/cli.ts:365-387`). An over-budget zip is still uploaded.
- If the upload throws, no report is written, because the report is built after the upload.
- `--max-mb` is validated at parse time by `parseMaxMb`, which throws `InvalidArgumentError("Debe ser un número positivo.")` ("Must be a positive number.") for non-finite or non-positive values (`src/cli.ts:51-57`).

**Article use.** Angle 5. Pair with a GitHub Actions or shell example: run with `--json report.json --max-mb 10`, upload `report.json` as a build artifact in an `always()` step.

### 3. esbuild as a static import analyzer

`src/modules/inspector/project-inspector.ts:511-544`

```ts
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
```

The caller's side of the contract, `src/modules/inspector/project-inspector.ts:249-261`:

```ts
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
```

**Why it matters.** esbuild is run as a bundler but with `write: false`, so nothing touches disk. `packages: "external"` keeps every bare import out of the graph and records it in `metafile.inputs[*].imports` with `external: true`. That list is exactly the set of packages the entry points import at runtime. `normalizePackageName` drops relative, absolute and `node:` specifiers and keeps `@scope/name` for scoped packages (`project-inspector.ts:128-148`); `builtinModules` filters Node built-ins (`:15,533`). `outdir: "out"` is only there because esbuild requires it with several entry points; the inline comment says so ("requerido con varios entry points; con write:false no se escribe nada", meaning "required with several entry points; with write:false nothing is written").

Failure contract: any exception becomes a warning and an empty `Set` (`:537-542`). The caller does not distinguish "esbuild failed" from "esbuild found nothing". Both trigger the five-regex fallback over all source files (`:249-261`, patterns at `:152-158`) and add the warning `Sin entry points: el análisis de dependencias es aproximado.` ("No entry points: dependency analysis is approximate."). When esbuild itself failed, an additional warning explains the error (`:538-540`).

**Article use.** Angle 1. Frame it as "use a tool you already ship". Include the metafile shape and a before/after comparison with the regex fallback. Note the limitation: the regex fallback can match imports inside strings and comments.

### 4. Production dependency closure with realpath dedupe

`src/modules/inspector/project-inspector.ts:546-553` (`resolveDir`)

```ts
  private async resolveDir(p: string): Promise<string | undefined> {
    try {
      const real = await fs.realpath(p);
      return (await fs.stat(real)).isDirectory() ? real : undefined;
    } catch {
      return undefined;
    }
  }
```

`src/modules/inspector/project-inspector.ts:603-619` (`resolvePackageDir`)

```ts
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

`src/modules/inspector/project-inspector.ts:634-659` (`measureProductionClosure`)

```ts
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

**Why it matters.** `du -sh node_modules` includes dev dependencies. This code starts from the names in `dependencies`, then follows each package's `dependencies` and `optionalDependencies` (not peer dependencies) (`:651-654`).

- `resolvePackageDir` mimics Node resolution. It looks for `<dir>/node_modules/<name>` and walks up through parent directories until the filesystem root. When `dir` is itself a `node_modules` folder it looks directly inside it (`:610-612`), which is what makes the walk work from a real path in a pnpm-style store.
- `resolveDir` calls `fs.realpath`, so a symlinked package resolves to its canonical directory. Two links to the same package produce the same key.
- `seen` holds real paths. A package reached twice is counted once, and a dependency cycle ends when the cycle returns to a path already in `seen` (`:645-646`).
- `measureDirectorySize` skips symlinks and nested `node_modules` (`:486,491`), because nested packages are reached through the closure instead.

Naming nuance: the array is called `queue` but the code uses `pop()` (`:639,643`). That is a stack, so the traversal is depth-first, not breadth-first. The result is the same for a size total, since the order does not change which packages are visited.

All of this is sequential `await` in a single loop. The result feeds `baselineBytes = sourceBytes + closureBytes` (`project-inspector.ts:365`) and `productionPackagesCount` (`:366`).

**Article use.** Angle 2. Use Diagram C. Suggest a reproducible demo: a package with a cyclic dependency and a symlinked copy, showing that the count does not double.

### 5. A small glob engine

`src/modules/bundle-optimizer/helpers/optimizer-utils.ts:8-32`

```ts
function globToRegExpSource(glob: string): string {
  return glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escapa todo menos "*"
    .replace(/\*/g, "[^/]*"); // "*" no cruza carpetas
}

export function matchesPattern(relPath: string, pattern: string): boolean {
  const p = pattern.split(path.sep).join("/").toLowerCase();
  const segments = relPath.split("/");
  const fileName = segments[segments.length - 1] ?? "";

  // Carpeta ("test/", ".git/", "__*/"): cualquier segmento que no sea el archivo
  if (p.endsWith("/")) {
    const re = new RegExp(`^${globToRegExpSource(p.slice(0, -1))}$`);
    return segments.slice(0, -1).some((segment) => re.test(segment));
  }

  // Ruta con carpetas ("src/mock.ts"): completa o como sufijo
  if (p.includes("/")) {
    return new RegExp(`(^|/)${globToRegExpSource(p)}$`).test(relPath);
  }

  // Nombre de archivo ("*.map", ".env.*", "readme*")
  return new RegExp(`^${globToRegExpSource(p)}$`).test(fileName);
}
```

**Why it matters.** The prune rules in `src/cli.ts:36-49` need only three kinds of pattern, so the file avoids a glob library.

| Pattern form | Example | Mode |
| --- | --- | --- |
| Ends with `/` | `.git/`, `.leanpack/` | Tested against every path segment except the last (the file name) |
| Contains `/` | `src/mock.ts` | Whole path or suffix: `(^|/)...$` |
| Otherwise | `*.map`, `.env.*`, `readme*` | Matched against the file name only |

`*` becomes `[^/]*`, so it never crosses a folder. `normalizeRelPath` lowercases the path and converts separators to `/` (`optimizer-utils.ts:3-6`), and the pattern is lowercased too (`:15`), so matching is case-insensitive and works with Windows separators.

Limits to state plainly:

- No `**`, no bracket classes. The escape step covers `. + ^ $ { } ( ) | [ ] \` but **not** `?` (`:10`), so a `?` in a pattern is passed to `RegExp` as a quantifier rather than a literal or a single-character wildcard. The current patterns contain no `?`.
- `segments[segments.length - 1] ?? ""` (`:17`) exists because `noUncheckedIndexedAccess` types the index as `string | undefined`.
- The file is 32 lines in total; the two matcher functions take lines 8-32.

**Article use.** Angle 6. Show a table of pattern -> regex, and a test list (for example `readme*` versus `docs/README.md`, `.git/` versus `src/.gitkeep`). No tests exist in the repo today.

### 6. `createArchive`: Promise wrapper around archiver streams

`src/modules/bundle-optimizer/bundle-optimizer.ts:137-207`

```ts
export async function createArchive(
  files: FileInfo[] | undefined,
  outputDir: string,
  options?: {
    baseDir?: string;
    fileName?: string;
    compressionLevel?: number;
  },
): Promise<ArchiveInfo> {
  if (!files || files.length === 0) {
    throw new Error("No files provided for archiving.");
  }

  fs.mkdirSync(outputDir, { recursive: true });

  const fileName = options?.fileName || "bundle.zip";
  const archivePath = path.join(outputDir, fileName);
  const baseDir = options?.baseDir || undefined;
  const level = options?.compressionLevel ?? 9;

  try {
    const size = await new Promise<number>((resolve, reject) => {
      const output = fs.createWriteStream(archivePath);
      const archive = new ZipArchive({
        zlib: { level },
      });

      output.on("close", () => {
        resolve(archive.pointer());
      });

      output.on("error", (err) => {
        reject(err);
      });

      archive.on("warning", (err) => {
        if (err.code !== "ENOENT") {
          reject(err);
        }
      });

      archive.on("error", (err) => {
        reject(err);
      });

      archive.pipe(output);

      for (const file of files) {
        const relativeName = baseDir
          ? path.relative(baseDir, file.path)
          : path.basename(file.path);

        const normalizedEntryName = relativeName.split(path.sep).join("/");
        archive.file(file.path, { name: normalizedEntryName });
      }

      void archive.finalize();
    });

    return {
      archivePath,
      size,
      created: new Date(),
    };
  } catch (error) {
    fs.rmSync(archivePath, { force: true });
    throw error instanceof Error
      ? error
      : new Error("Unknown error occurred during archive creation.");
  }
}
```

**Why it matters.** archiver is event-based. The function converts it into a single awaited value:

- The Promise resolves on the **output** stream's `close` event with `archive.pointer()` (total bytes written), not on `finalize()` (`:164-166`, `:193`). `close` on the file stream means the data is flushed.
- `archive.on("warning")` ignores `ENOENT` (a file that vanished between listing and archiving) and rejects on anything else (`:172-176`).
- `output.on("error")` and `archive.on("error")` both reject (`:168-170,178-180`).
- On any failure the `catch` deletes the partial zip with `fs.rmSync(archivePath, { force: true })` and rethrows (`:201-206`).
- Entry names use `/` regardless of platform (`:189`).
- zlib level defaults to 9 (`:155`).

Determinism: the loop at `:184-191` iterates `files` in the order `collectFiles` produced (`readdir` order, not sorted; `files-collecter.ts:30-49`) and sets no `date` in the entry options, so archiver uses each file's modified time. Two runs on identical sources are not guaranteed to give identical zip bytes. This was not measured; it is derived from the code.

**Article use.** Angles 10 and 11. Show the stream-to-Promise pattern, then the determinism fix as a small diff: sort `files` by normalized entry name and pass `{ name, date: new Date(0) }` (or a fixed timestamp). Mark that the fix is a proposal.

### 7. Optional: the honest percentage

`src/cli.ts:302-308`

```ts
      const baselineComparable =
        optimizerMode === "bundle" || options.installProd;
      const savedVsBaseline = Math.max(0, report.baselineBytes - unzippedBytes);
      const reductionVsBaselinePercent =
        baselineComparable && report.baselineBytes > 0
          ? Number(((savedVsBaseline / report.baselineBytes) * 100).toFixed(2))
          : null;
```

**Why it matters.** In copy mode without `--install-prod`, `copyProjectFiles` skips `node_modules` (`files-collecter.ts:6-28`), so the zip contains no dependencies, while `baselineBytes` includes the production closure. The difference would look like savings but is not. The CLI sets the percentage to `null` and prints `Modo copy sin --install-prod: el paquete no incluye dependencias, no se compara con la base.` ("Copy mode without --install-prod: the package does not include dependencies, so it is not compared with the baseline.") (`src/cli.ts:331-333`). The JSON report also sets `savedVsBaselineBytes` to `null` (`src/cli.ts:403-405`).

Both the README and the committed `leanpack-report.json` show this: the committed report has `"mode": "copy"` with `savedVsBaselineBytes: null`.

**Article use.** Angle 3.

## Diagrams

All three diagrams use quoted labels and avoid parentheses in unquoted labels so they render on GitHub. They describe the code as it is today, including the unused modules.

### A. Architecture

```mermaid
flowchart LR
  user["User or CI job"] --> cli["src/cli.ts<br/>commander entry point"]

  cli --> entry["entry-points.ts<br/>resolveEntryPoints"]
  cli --> inspector["project-inspector.ts<br/>ProjectInspector"]
  cli --> build

  subgraph optimizer["bundle-optimizer.ts"]
    build["buildBundle<br/>bundle or copy"] --> prune["pruneUnwantedFiles"]
    prune --> archive["createArchive"]
  end

  cli --> s3up["s3-uploader.ts<br/>uploadToS3"]
  s3up --> s3["AWS S3 bucket"]

  entry --> yamllib["yaml package"]
  inspector --> esb1["esbuild<br/>metafile analysis"]
  build --> esb2["esbuild<br/>bundle"]
  archive --> archiver["archiver<br/>zip level 9"]

  cli --> progress["progress-bar.ts"]

  cli --> console["Console<br/>stdout or stderr"]
  cli --> reportfile["leanpack-report.json<br/>or JSON on stdout"]
  archive --> zipfile[".leanpack/project-bundle.zip"]

  pipeline["pipeline.ts<br/>unused"]:::unused
  jsonexport["json-export.ts<br/>unused"]:::unused
  pipeline -. "duplicates cli.ts logic" .-> cli
  jsonexport -. "cli.ts writes JSON inline" .-> reportfile

  classDef unused stroke-dasharray: 5 5,color:#666666
```

### B. Sequence of a full run

```mermaid
sequenceDiagram
  autonumber
  actor U as User or CI
  participant C as cli.ts
  participant E as entry-points.ts
  participant I as ProjectInspector
  participant B as bundle-optimizer.ts
  participant S as s3-uploader.ts
  participant FS as Filesystem
  participant AWS as AWS S3

  U->>C: leanpack path with options
  C->>C: parse options, validate path and bucket rules
  C->>E: resolveEntryPoints(root)
  E-->>C: entries, source, warnings
  C->>I: inspect(root, entryPoints)
  I->>FS: read package.json, measure production closure
  I->>I: esbuild metafile with write false
  Note over I: on failure or empty result, regex fallback over source files
  I->>FS: walk project tree, flag unnecessary files
  I-->>C: InspectionReport
  C->>FS: mkdtemp for archive
  C->>B: buildBundle(entries, config)
  alt entry points found
    B->>B: esbuild bundle to temp dir
  else no entry points
    B->>FS: copyProjectFiles to temp dir
  end
  B-->>C: BundleResult with files
  opt copy mode and --install-prod
    C->>B: installProductionDeps
    B->>B: npm ci or install with --omit=dev
  end
  C->>B: pruneUnwantedFiles(PRUNE_PATTERNS)
  C->>B: createArchive(keptFiles)
  B->>FS: write zip, delete it on failure
  B-->>C: archive path and size
  C->>FS: copy zip to --out directory
  opt upload enabled
    C->>S: uploadToS3(zip, bucket, key)
    S->>AWS: PutObject
    AWS-->>S: response
  end
  opt --json
    C->>FS: write report file or stdout
  end
  alt zip larger than --max-mb
    C->>C: throw error
    C->>FS: finally, remove temp dirs
    C-->>U: stderr message and exit code 1
  else within budget or no limit
    C->>FS: finally, remove temp dirs
    C-->>U: exit code 0
  end
```

### C. Dependency analysis

```mermaid
flowchart TD
  pkg["package.json"] --> prod["production names<br/>from dependencies"]
  pkg --> dev["devDependencies names"]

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

  ep["resolveEntryPoints"] --> entries{"entry points found?"}
  entries -- "yes" --> esb["esbuild build<br/>packages external, write false, metafile"]
  esb --> okq{"build succeeded?"}
  okq -- "yes" --> ext["collect imports where external is true"]
  okq -- "no" --> warn["add warning"]
  warn --> regex
  entries -- "no" --> regex["regex fallback over source files<br/>plus approximate-analysis warning"]
  ext --> emptyq{"any package found?"}
  emptyq -- "no" --> regex
  emptyq -- "yes" --> norm
  regex --> norm["normalizePackageName<br/>drop relative, absolute and node: specifiers<br/>filter builtinModules"]

  norm --> peers["peer expansion<br/>peers of used prod packages count as used<br/>only if declared in prod"]
  peers --> classify{"classify each name"}
  prod --> classify
  dev --> classify
  classify --> used["used<br/>declared in prod and detected"]
  classify --> unused["unused<br/>declared in prod, not detected"]
  classify --> devonly["devOnly<br/>detected, only in devDependencies"]
  classify --> undeclared["undeclared<br/>detected, in neither"]
```

Notes on diagram C: the `@types/*` counterpart check (`project-inspector.ts:280-291`) leaves a detected name out of both the `devOnly` and `undeclared` lists when it is not a production dependency and its `@types/<name>` package is declared. The closure computation (`measureProductionClosure`) and the import detection are independent; they only meet in the final report.
