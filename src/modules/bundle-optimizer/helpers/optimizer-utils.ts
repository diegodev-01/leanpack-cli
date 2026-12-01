import path from "node:path";

export function normalizeRelPath(filePath: string, baseDir?: string): string {
  const rel = baseDir ? path.relative(baseDir, filePath) : filePath;
  return rel.split(path.sep).join("/").toLowerCase();
}

export function matchesPattern(relPath: string, pattern: string): boolean {
  const normalized = pattern.split(path.sep).join("/").toLowerCase();

  // Si empieza con "*." (ej. "*.map", "*.test.ts"), compara por sufijo
  if (normalized.startsWith("*.")) {
    return relPath.endsWith(normalized.slice(1));
  }

  // Si termina con "/" (ej. "test/", "__tests__/"), busca el segmento de carpeta
  if (normalized.endsWith("/")) {
    const folder = normalized.slice(0, -1);
    return relPath.startsWith(`${folder}/`) || relPath.includes(`/${folder}/`);
  }

  // Coincidencia por segmento exacto o nombre de archivo
  const segments = relPath.split("/");
  return segments.includes(normalized) || relPath.endsWith(`/${normalized}`);
}
