import path from "node:path";

export function normalizeRelPath(filePath: string, baseDir?: string): string {
  const rel = baseDir ? path.relative(baseDir, filePath) : filePath;
  return rel.split(path.sep).join("/").toLowerCase();
}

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
