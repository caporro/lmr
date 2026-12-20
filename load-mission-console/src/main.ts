import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { consoleApp } from "./server.js";
const port = Number(process.env.PORT ?? 4280);
const localNoLogin = process.env.LOCAL_NO_LOGIN === "1";
const host = process.env.HOST ?? "127.0.0.1";
// With Docker, Compose binds the published port to loopback on the Mac.
if (localNoLogin && !["127.0.0.1", "::1", "localhost"].includes(host) && !existsSync("/.dockerenv"))
  throw new Error("LOCAL_NO_LOGIN requires a loopback listener.");
const app = consoleApp({
  data: resolve(process.env.DATA_DIR ?? "data"),
  publicDir: resolve(process.env.PUBLIC_DIR ?? "public"),
  origin: process.env.PUBLIC_ORIGIN ?? "http://localhost:" + port,
  localNoLogin,
});
await app.listen({ host, port });
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    void app.close();
  });
