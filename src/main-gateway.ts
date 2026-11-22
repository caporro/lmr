import { readFileSync } from "node:fs";
import { z } from "zod";
import { gateway } from "./gateway/server.js";

function secret(name: string) {
  const path = process.env[name + "_FILE"];
  if (!path) throw new Error("Set " + name + "_FILE");
  return readFileSync(path, "utf8").trim();
}
const configs = z.array(z.strictObject({ id: z.string(), url: z.string().url(), token_file: z.string(), expectedId: z.string().optional() }))
  .min(1).max(16).parse(JSON.parse(readFileSync(process.env.MCP_RUNNERS_FILE!, "utf8")));
const { app } = gateway({ dataDir: process.env.DATA_DIR ?? "/data", publicOrigin: process.env.MCP_PUBLIC_ORIGIN!,
  storageKey: secret("MCP_STORAGE_KEY"), loginSecret: secret("MCP_LOGIN_SECRET"), adminToken: secret("MCP_ADMIN_TOKEN"),
  runners: configs.map(({ token_file, ...c }) => ({ ...c, token: readFileSync(token_file, "utf8").trim() })) });
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 4500) });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { void app.close(); });
