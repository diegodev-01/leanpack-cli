#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import fs from "node:fs";
import path from "node:path";

export interface CliOptions {
  bucket?: string;
  prefix?: string;
  upload: boolean;
  json?: string | boolean;
  maxMb?: number;
}

function parseMaxMb(value: string): number {
  const parsedValue = Number(value.trim());
  if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
    throw new InvalidArgumentError("Debe ser un número positivo.");
  }
  return parsedValue;
}
const program = new Command();

program
  .name("leanpack")
  .description(
    "A cli tool to inspect, optimize, upload & make a savings report",
  )
  .version("1.0.0")
  .argument("[targetPath]", "Carpeta del proyecto Serverless a analizar", ".")
  .option("--bucket <bucket>", "Bucket de Amazon S3 destino")
  .option("--prefix <prefix>", "Prefijo o carpeta dentro del bucket S3", "")
  .option("--no-upload", "No subir el paquete optimizado a S3")
  .option(
    "--json [outputPath]",
    "Exportar reporte en formato JSON (opcionalmente a una ruta)",
  )
  .option(
    "--max-mb <maxMb>",
    "Umbral máximo permitido en MB (código de salida 1 si excede)",
    parseMaxMb,
  )
  .action((targetPath: string, options: CliOptions) => {
    const resolvedPath = path.resolve(process.cwd(), targetPath);

    if (
      !fs.existsSync(resolvedPath) ||
      !fs.statSync(resolvedPath).isDirectory()
    ) {
      program.error(`La ruta no existe o no es un directorio: ${resolvedPath}`);
    }

    if (options.upload && !options.bucket) {
      program.error("El bucket de S3 es requerido, debes indicar --bucket <bucket> o usar --no-upload.");
    }

    console.log("LeanPack inicializado correctamente");
    console.log({
      targetPath: resolvedPath,
      bucket: options.bucket ?? null,
      prefix: options.prefix ?? "",
      upload: options.upload,
      json: options.json ?? false,
      maxMb: options.maxMb ?? null,
    });
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error al ejecutar el comando: ${message}`);
  process.exit(1);
});
