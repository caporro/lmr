import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { server } from "./server.js";
import { id, type Harness } from "./contract.js";
import { z } from "zod";
function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error("Missing " + key);
  return value;
}
function concurrency() {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .parse(process.env.MAX_CONCURRENT_RUNS ?? 1);
}
export async function startRunner(harness: Harness) {
  const cert = process.env.TLS_CERT_FILE,
    key = process.env.TLS_KEY_FILE;
  if (Boolean(cert) !== Boolean(key))
    throw new Error("Set both TLS certificate and key");
  const host = process.env.HOST ?? "127.0.0.1";
  if (
    !cert &&
    !["127.0.0.1", "::1", "localhost"].includes(host) &&
    process.env.TLS_PROXY !== "1"
  )
    throw new Error("Configure HTTPS or TLS_PROXY=1 behind a TLS proxy");
  const root = resolve(process.env.DATA_DIR ?? "./data");
  // Existing volumes keep the same SQLite database, its WAL and its ownership lock.
  const dataDir = existsSync(join(root, "runner.sqlite"))
    ? root
    : join(root, "runner");
  const app = server({
    environment: {
      key: process.env.LRP_SECRETS_KEY,
      container: Object.fromEntries((process.env.LRP_ENV_ALLOW ?? "").split(",")
        .map(n => n.trim()).filter(n => n && Object.hasOwn(process.env, n))
        .map(n => [n, process.env[n]!])),
    },
    runnerId: id.parse(required("RUNNER_ID")),
    name: process.env.RUNNER_NAME ?? required("RUNNER_ID"),
    dataDir,
    projectDir: join(root, "missions"),
    token: required("LRP_TOKEN"),
    max: concurrency(),
    http:
      cert && key
        ? { https: { cert: readFileSync(cert), key: readFileSync(key) } }
        : {},
    harness,
  });
  await app.listen({
    host: process.env.HOST ?? "127.0.0.1",
    port: z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(process.env.PORT ?? 4100),
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void app.close();
    });
}
