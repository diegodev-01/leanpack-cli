import path from "node:path";

export function normalizeRelPath(filePath: string, baseDir?: string): string {
  const rel = baseDir ? path.relative(baseDir, filePath) : filePath;
  return rel.split(path.sep).join("/").toLowerCase();
}

function globToRegExpSource(glob: string): string {
  return glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape everything except "*"
    .replace(/\*/g, "[^/]*"); // "*" does not cross directories
}

export function matchesPattern(relPath: string, pattern: string): boolean {
  const p = pattern.split(path.sep).join("/").toLowerCase();
  const segments = relPath.split("/");
  const fileName = segments[segments.length - 1] ?? "";

  // Directory ("test/", ".git/", "__*/"): any segment other than the file name
  if (p.endsWith("/")) {
    const re = new RegExp(`^${globToRegExpSource(p.slice(0, -1))}$`);
    return segments.slice(0, -1).some((segment) => re.test(segment));
  }

  // Path with directories ("src/mock.ts"): full match or as a suffix
  if (p.includes("/")) {
    return new RegExp(`(^|/)${globToRegExpSource(p)}$`).test(relPath);
  }

  // File name ("*.map", ".env.*", "readme*")
  return new RegExp(`^${globToRegExpSource(p)}$`).test(fileName);
}
