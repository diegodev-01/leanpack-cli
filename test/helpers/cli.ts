import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cliPath = path.join(repoRoot, "src", "cli.ts");

const CLI_TIMEOUT_MS = 30_000;

export interface RunCliOptions {
  env?: Record<string, string>;
  cwd?: string;
}

export interface RunCliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Ejecuta el CLI real (tsx src/cli.ts) en un proceso hijo asíncrono, para que
 * un servidor HTTP en el proceso de test pueda responder mientras corre.
 * Credenciales falsas y sin perfil de AWS real; `status` es null si se agotó el tiempo.
 */
export function runCli(
  args: string[],
  opts: RunCliOptions = {},
): Promise<RunCliResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    AWS_REGION: "us-east-1",
    AWS_MAX_ATTEMPTS: "1",
    AWS_EC2_METADATA_DISABLED: "true",
  };
  // Que ninguna configuración real del entorno altere la prueba.
  delete env.AWS_PROFILE;
  delete env.AWS_SESSION_TOKEN;
  delete env.AWS_ENDPOINT_URL;
  delete env.AWS_ENDPOINT_URL_S3;
  Object.assign(env, opts.env);

  return new Promise((resolve, reject) => {
    const child = spawn(tsxBin, [cliPath, ...args], {
      cwd: opts.cwd ?? repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => child.kill("SIGKILL"), CLI_TIMEOUT_MS);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

// --- Fixtures ---------------------------------------------------------------

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** Proyecto con src/handler.js: el inspector detecta un entry point (modo bundle). */
export function createBundleFixture(dir: string): void {
  writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", main: "src/handler.js" }),
  );
  writeFile(
    path.join(dir, "src", "handler.js"),
    "exports.handler = async () => ({ statusCode: 200 });\n",
  );
}

/** Proyecto sin serverless.yml ni src/handler|index: modo copy. */
export function createCopyFixture(dir: string): void {
  writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture-copy", version: "1.0.0" }),
  );
  writeFile(
    path.join(dir, "lib", "app.js"),
    "exports.run = () => 'hola leanpack';\n",
  );
}

/** Como el de bundle, pero con un error de sintaxis para que esbuild falle. */
export function createBrokenBundleFixture(dir: string): void {
  createBundleFixture(dir);
  writeFile(
    path.join(dir, "src", "handler.js"),
    "exports.handler = async () => {\n",
  );
}

// --- S3 falso ---------------------------------------------------------------

export interface FakeS3Request {
  method: string;
  url: string;
  host: string;
}

export interface FakeS3 {
  endpoint: string;
  requests: FakeS3Request[];
  close: () => Promise<void>;
}

/**
 * Servidor HTTP local en un puerto libre. Registra cada petición y delega la
 * respuesta en `handler`, que se invoca tras recibir el cuerpo completo.
 */
export async function startFakeS3(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<FakeS3> {
  const requests: FakeS3Request[] = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      host: req.headers.host ?? "",
    });
    req.on("end", () => handler(req, res));
    req.resume();
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Respuesta 403 AccessDenied con cuerpo XML de error de S3. */
export function respondAccessDenied(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.writeHead(403, { "content-type": "application/xml" });
  res.end(
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" +
      "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
  );
}
