import Fastify, { type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { id, ZIP_LIMIT } from "../../src/contract.js";
import { Accounts } from "./auth.js";
import { Storage, Problem, fail } from "./db.js";
import { Operations, lanes } from "./operations.js";

export function consoleApp(options: {
  data: string;
  publicDir: string;
  origin: string;
  localNoLogin?: boolean;
}) {
  const origin = new URL(options.origin);
  const localNoLogin = options.localNoLogin === true;
  if (localNoLogin && (
    !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) ||
    !["http:", "https:"].includes(origin.protocol)
  ))
    throw new Error("LOCAL_NO_LOGIN requires a loopback PUBLIC_ORIGIN.");
  const app = Fastify({
    bodyLimit: 46 * 1024 * 1024,
    logger: false,
    requestTimeout: 120000,
  });
  const db = new Storage(options.data),
    accounts = new Accounts(db),
    ops = new Operations(db);
  const origins = new Set([origin.origin]);
  if (["localhost", "127.0.0.1"].includes(origin.hostname)) {
    const other = new URL(origin);
    other.hostname =
      origin.hostname === "localhost" ? "127.0.0.1" : "localhost";
    origins.add(other.origin);
  }
  const hosts = new Set([...origins].map((o) => new URL(o).host));
  const cookie = (value: string, ttl: number) =>
    "lmc_session=" +
    value +
    "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
    ttl +
    (origin.protocol === "https:" ? "; Secure" : "");
  const user = (r: FastifyRequest) =>
    localNoLogin ? accounts.localOwner() : accounts.session(r.headers.cookie).user;
  const admin = (r: FastifyRequest) => {
    const u = user(r);
    if (!u.admin) fail(403, "Administrator access required.");
    return u;
  };
  const rate = new Map<string, { until: number; n: number }>();
  function checkRate(req: FastifyRequest) {
    const k = req.ip,
      stamp = Date.now();
    if (rate.size > 500)
      for (const [key, entry] of rate)
        if (entry.until < stamp) rate.delete(key);
    const e = rate.get(k);
    if (!e || e.until < stamp) {
      rate.set(k, { until: stamp + 60000, n: 1 });
      return;
    }
    if (++e.n > 30) fail(429, "Too many attempts. Try again in a minute.");
  }
  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
    if (!hosts.has(req.headers.host ?? "")) fail(403, "Host not allowed.");
    if (req.headers.origin && !origins.has(req.headers.origin))
      fail(403, "Origin not allowed.");
    const route = req.routeOptions.url;
    if (localNoLogin && route?.startsWith("/api/")) {
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin")
        fail(403, "Same-origin requests only.");
      if (
        (req.headers.origin !== undefined || req.method === "POST") &&
        req.headers.origin !== origin.protocol + "//" + req.headers.host
      )
        fail(403, "Same-origin requests only.");
      if (["/api/setup", "/api/login", "/api/logout", "/api/users"].includes(route))
        fail(403, "Account management is disabled in local mode.");
    }
    if (req.headers["sec-fetch-site"] === "cross-site" && req.method !== "GET")
      fail(403, "Cross-site request rejected.");
    if (
      req.url.startsWith("/api/") &&
      !["GET", "HEAD"].includes(req.method) &&
      !req.headers["content-type"]?.startsWith("application/json") &&
      !(
        req.url.startsWith("/api/import") &&
        req.headers["content-type"] === "application/zip"
      )
    )
      fail(415, "Unsupported content type.");
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status =
      err instanceof Problem
        ? err.status
        : err instanceof z.ZodError
          ? 422
          : (err.statusCode ?? 500);
    if (status === 401 && req.url === "/mcp")
      reply.header("WWW-Authenticate", "Bearer");
    const message =
      err instanceof z.ZodError
        ? err.issues
            .map((i) => i.path.join(".") + " " + i.message)
            .join(" · ")
            .slice(0, 450)
        : status >= 500 && !(err instanceof Problem)
          ? "Internal console error."
          : err.message.slice(0, 450);
    if (status === 500)
      app.log.error({ name: err.name }, "Console operation failed");
    reply
      .code(status)
      .send({
        error: message,
        ...(err instanceof Problem ? { code: err.code } : {}),
      });
  });
  app.addHook("onClose", async () => db.sql.close());
  for (const [url, file, type] of [
    ["/", "index.html", "text/html"],
    ["/console.js", "console.js", "text/javascript"],
    ["/console.css", "console.css", "text/css"],
    ["/brand.svg", "brand.svg", "image/svg+xml"],
  ]) {
    app.get(url, async (_, reply) =>
      reply.type(type).send(readFileSync(join(options.publicDir, file))),
    );
  }
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/api/session", async (r) => {
    if (localNoLogin)
      return { setup: false, localNoLogin, user: user(r), lanes };
    const setup = !db.one("SELECT id FROM users LIMIT 1");
    try {
      return { setup, user: user(r), lanes };
    } catch {
      return { setup, user: null, lanes };
    }
  });
  app.post("/api/setup", async (req, reply) => {
    checkRate(req);
    const value = z
      .object({
        name: z.string(),
        password: z.string(),
        code: z.string().min(1),
      })
      .parse(req.body);
    await accounts.create(value, value.code);
    const session = await accounts.login(value.name, value.password);
    return reply
      .header("Set-Cookie", cookie(session, 7 * 86400))
      .send({ ok: true });
  });
  app.post("/api/login", async (req, reply) => {
    checkRate(req);
    const { name, password } = z
      .object({
        name: z.string().trim().max(80),
        password: z.string().max(256),
      })
      .parse(req.body);
    return reply
      .header(
        "Set-Cookie",
        cookie(await accounts.login(name, password), 7 * 86400),
      )
      .send({ ok: true });
  });
  app.post("/api/logout", async (req, reply) => {
    db.run(
      "DELETE FROM sessions WHERE hash=?",
      accounts.session(req.headers.cookie).hash,
    );
    return reply.header("Set-Cookie", cookie("", 0)).send({ ok: true });
  });
  app.get("/api/settings", async (r) => {
    const u = user(r);
    return {
      tokens: db.all(
        "SELECT id,name,scope,created FROM tokens WHERE owner=? ORDER BY created DESC",
        u.id,
      ),
      users: u.admin
        ? db.all("SELECT id,name,admin FROM users ORDER BY name")
        : [],
      origins: u.admin
        ? db.all("SELECT origin FROM origins ORDER BY origin")
        : [],
    };
  });
  app.post("/api/users", async (r) => {
    admin(r);
    return accounts.create(r.body);
  });
  app.post("/api/origins", async (r) => {
    admin(r);
    return ops.fleet.allowOrigin(z.object({ url: z.url() }).parse(r.body).url);
  });
  app.post("/api/tokens", async (r) => {
    const u = user(r),
      a = z
        .object({
          name: z.string().trim().min(1).max(128),
          scope: z.enum(["read", "write"]),
        })
        .parse(r.body);
    return accounts.issue(u, a.name, a.scope);
  });
  app.post("/api/tokens/:id/revoke", async (r) => {
    const u = user(r);
    db.run(
      "DELETE FROM tokens WHERE owner=? AND id=?",
      u.id,
      id.parse((r.params as { id: string }).id),
    );
    return { ok: true };
  });
  // Local account observations belong to the web UI, outside the MCP tool responses.
  app.get("/api/runner-accounts", async (r) =>
    db.all(
      `SELECT a.runner,a.email,a.plan,a.verified_at FROM runner_accounts a
       JOIN runners r ON r.id=a.runner AND r.url=a.url WHERE r.owner=?`,
      user(r).id,
    ),
  );
  app.post("/api/runners", async (r) => {
    const u = user(r),
      a = z
        .strictObject({
          url: z.url(),
          token: z.string().min(1).max(4096),
          name: z.string().max(120),
          id: id.optional(),
        })
        .parse(r.body);
    return ops.fleet.register(u, a.url, a.token, a.name, a.id);
  });
  app.post("/api/triggers", async (r) => {
    const u = user(r),
      a = z
        .object({ runner_id: id, mission_id: id, enabled: z.boolean() })
        .parse(r.body);
    return ops.fleet.triggerToken(u.id, a.runner_id, a.mission_id, a.enabled);
  });
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer", bodyLimit: ZIP_LIMIT },
    (_r, b, done) => done(null, b),
  );
  app.post("/api/import", async (r) => {
    const u = user(r);
    if (!Buffer.isBuffer(r.body))
      return fail(415, "Upload an LRP ZIP package.");
    return ops.missions.importZip(
      u.id,
      r.body,
      z.object({ description: z.string().max(2000).default("") }).parse(r.query)
        .description,
    );
  });
  app.get("/api/archive/:mission/:version", async (r, reply) => {
    const u = user(r),
      a = z
        .object({ mission: id, version: z.coerce.number().int().positive() })
        .parse(r.params);
    const v = ops.missions.version(u.id, a.mission, a.version);
    return reply
      .type("application/zip")
      .header(
        "Content-Disposition",
        'attachment; filename="' + a.mission + "-v" + a.version + '.zip"',
      )
      .send(readFileSync(ops.missions.archive(u.id, v.ziphash)));
  });
  app.get("/api/attachments/:runner/:run/:key", async (r, reply) => {
    const u = user(r),
      a = z.object({ runner: id, run: id, key: id }).parse(r.params),
      f = ops.fleet.attachment(u.id, a.runner, a.run, a.key);
    return reply
      .type("application/octet-stream")
      .header(
        "Content-Disposition",
        "attachment; filename*=UTF-8''" +
          encodeURIComponent(f.name).replace(/'/g, "%27"),
      )
      .send(f.bytes);
  });
  app.post("/api/actions/:tool", async (r) => {
    const u = user(r),
      name = (r.params as { tool: string }).tool;
    if (!Object.hasOwn(ops.tools, name)) return fail(404, "Unknown operation.");
    return ops.tools[name].invoke(u, r.body);
  });
  app.post("/mcp", async (req, reply) => {
    const { user: u, write } = accounts.bearer(req.headers.authorization);
    const server = new Server(
      { name: "load-mission-console", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Object.entries(ops.tools)
        .filter(([, o]) => write || !o.write)
        .map(([name, op]) => ({
          name,
          description: op.doc,
          inputSchema: z.toJSONSchema(op.schema, {
            target: "draft-7",
            unrepresentable: "any",
          }) as Tool["inputSchema"],
          annotations: { readOnlyHint: !op.write },
        })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const op = Object.hasOwn(ops.tools, params.name)
          ? ops.tools[params.name]
          : undefined;
        if (!op || (op.write && !write))
          return fail(403, "Tool access denied.");
        const result = await op.invoke(u, params.arguments ?? {});
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (e) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                e instanceof Problem || e instanceof z.ZodError
                  ? e.message.slice(0, 600)
                  : "The operation could not be completed.",
            },
          ],
        };
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    reply.hijack();
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      await server.close();
    }
  });
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (req, reply) => {
      accounts.bearer(req.headers.authorization);
      return reply.code(405).header("Allow", "POST").send();
    },
  });
  return app;
}
