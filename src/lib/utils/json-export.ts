import fs from "node:fs";
import path from "node:path";

interface Report {
  [key: string]: any;
}

export function exportJson(report: Report, outPath?: string | boolean): string | undefined {
  if (!outPath) return undefined;

  const targetFile =
    typeof outPath === "string" ? outPath : "leanpack-report.json";

  const resolvedPath = path.resolve(process.cwd(), targetFile);

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, JSON.stringify(report, null, 2), "utf-8");

  return resolvedPath;
}
