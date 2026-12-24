import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const EXTENSIONS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const FALLBACKS = [
  "src/handler.ts",
  "src/handler.js",
  "src/index.ts",
  "src/index.js",
];

type FnDef = { handler?: string };

function resolveHandlerFile(root: string, handler: string): string | undefined {
  const dot = handler.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const base = path.join(root, handler.slice(0, dot)); // "src/a.main" -> "src/a"
  return EXTENSIONS.map((ext) => base + ext).find((f) => fs.existsSync(f));
}

export function resolveEntryPoints(root: string): {
  entries: string[];
  source: string;
  warnings: string[];
} {
  const warnings: string[] = [];

  for (const name of ["serverless.yml", "serverless.yaml"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    try {
      const doc = parse(fs.readFileSync(file, "utf-8")) as {
        functions?: unknown;
      };
      const raw = doc?.functions;
      if (typeof raw === "string") {
        warnings.push(
          `functions in ${name} points to another file (${raw}); not resolved.`,
        );
        break;
      }
      const blocks = Array.isArray(raw) ? raw : [raw];
      const entries = new Set<string>();
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        for (const fn of Object.values(block as Record<string, FnDef>)) {
          const handler = fn?.handler;
          if (!handler || handler.includes("${")) continue;
          const resolved = resolveHandlerFile(root, handler);
          if (resolved) entries.add(resolved);
          else
            warnings.push(
              `Handler file not found for "${handler}".`,
            );
        }
      }
      if (entries.size > 0)
        return { entries: [...entries], source: name, warnings };
    } catch (error) {
      warnings.push(
        `Could not read ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    break;
  }

  const entries = FALLBACKS.map((r) => path.join(root, r)).filter((f) =>
    fs.existsSync(f),
  );
  if (entries.length === 0)
    warnings.push("No entry points found; copy mode will be used.");
  return {
    entries,
    source: entries.length ? "convention (src/handler|index)" : "none",
    warnings,
  };
}
