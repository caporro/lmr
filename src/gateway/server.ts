import Fastify from "fastify";
import { z } from "zod";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { GatewayAuth } from "./oauth.js";
import { GatewayBroker, type RunnerConnection } from "./broker.js";
import { GatewayStore, equal } from "./store.js";
import { Problem, id, schedule } from "../contract.js";

const runnerArgs = z.object({ runner: id });
const pageArgs = runnerArgs.extend({ limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).default(0) });
const runArgs = runnerArgs.extend({ run_id: id });
const publishArgs = runnerArgs.extend({ manifest: z.record(z.string(), z.unknown()), update: z.boolean().default(false),
  files: z.array(z.strictObject({ path: z.string().min(1).max(512), content: z.string().max(24 * 1024 * 1024), encoding: z.enum(["utf8", "base64"]).default("utf8") })).max(512) });

export function gateway(options: { dataDir: string; storageKey: string; publicOrigin: string;
  loginSecret: string; adminToken: string; runners: RunnerConnection[] }) {
  const store = new GatewayStore(options.dataDir, options.storageKey);
  const auth = new GatewayAuth(store, options.publicOrigin, options.loginSecret, options.adminToken);
  const broker = new GatewayBroker(store, options.runners, options.publicOrigin);
  const app = Fastify({ bodyLimit: 24 * 1024 * 1024, trustProxy: (_address: string, hop: number) => hop === 0 });
  app.setErrorHandler((e, _req, reply) => {
    const status = e instanceof Problem ? e.status : e instanceof z.ZodError ? 400 : 500;
    reply.code(status).send({ error: { code: e instanceof Problem ? e.code : status === 400 ? "invalid_request" : "gateway_error",
      message: e instanceof Problem ? e.message : status === 400 ? "Invalid request" : "Gateway operation failed" } });
  });
  app.addHook("onClose", async () => store.close());
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Content-Type-Options", "nosniff");
    if (req.url.split("?")[0] !== "/mcp") return;
    if (!auth.authorize(req)) return reply.code(401)
      .header("WWW-Authenticate", `Bearer resource_metadata="${options.publicOrigin}/.well-known/oauth-protected-resource/mcp"`)
      .send({ error: "unauthorized" });
    if (req.headers.origin && req.headers.origin !== options.publicOrigin) return reply.code(403).send({ error: "invalid_origin" });
  });
  auth.routes(app);
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/.well-known/oauth-protected-resource", async () => ({ resource: options.publicOrigin + "/mcp",
    authorization_servers: [options.publicOrigin], scopes_supported: ["lrp:read", "lrp:write"], bearer_methods_supported: ["header"] }));
  app.get<{ Params: { runner: string; run: string; file: string }; Querystring: { expires: string; signature: string } }>(
    "/files/:runner/:run/:file", async (req, reply) => {
      const runner = id.parse(req.params.runner), run = id.parse(req.params.run), file = id.parse(req.params.file);
      const expires = Number(req.query.expires), now = Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(expires) || expires <= now || expires > now + 3600 ||
        !equal(req.query.signature ?? "", store.signature(runner, run, file, expires)))
        return reply.code(401).send({ error: "expired_or_invalid_download" });
      const result = broker.archived(runner, run), a = result.attachments.find((v: any) => v.id === file);
      if (!a) return reply.code(404).send();
      const name = String(a.name).replace(/.*[/\\]/, "").replace(/[\x00-\x1f\x7f]/g, "_") || "download";
      const encoded = encodeURIComponent(name).replace(/['()]/g, v => "%" + v.charCodeAt(0).toString(16));
      const mime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(a.mime_type) ? a.mime_type : "application/octet-stream";
      return reply.header("Cache-Control", "private, no-store").header("Content-Disposition", "attachment; filename*=UTF-8''" + encoded)
        .type(mime).send(broker.file(runner, run, file));
    });

  const alias = { type: "string", enum: broker.aliases(), description: "Configured runner alias" };
  const identifier = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" };
  const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, additionalProperties: false, properties, required });
  const tools = [
    { name: "list_runners", description: "List configured LRP runners, capabilities and live harness readiness.", read: true, schema: object({}, []) },
    { name: "get_parameters", description: "Read supported model, effort and timeout parameters before preparing a mission.", read: true,
      schema: object({ runner: alias, model: { type: "string" } }, ["runner"]) },
    { name: "publish_mission", description: "Publish an immutable LRP version. Required manifest fields: format_version='1.0', mission_id, version (positive integer), title, enabled, parameters (from get_parameters), mission (e.g. mission.md), agent (e.g. agent.md), skills (array of SKILL.md paths), assets (array of paths). Optional workspace='temporary' or 'persistent'; schedule=null for manual, {immediate:true}, {at:ISO date with offset}, or {cron:'0 9 * * *',timezone:'Europe/Rome'}. Supply every referenced file in files; the checksum inventory is generated here. Optional env uses $VARIABLE references. Immediate and scheduled missions can perform external actions. Reuse identical inputs/version after uncertain responses.", read: false,
      schema: object({ runner: alias, manifest: { type: "object", additionalProperties: true }, update: { type: "boolean", default: false },
        files: { type: "array", maxItems: 512, items: object({ path: { type: "string" }, content: { type: "string" }, encoding: { type: "string", enum: ["utf8", "base64"] } }, ["path", "content"]) } }, ["runner", "manifest", "files"]) },
    { name: "run_mission", description: "Start a manual mission. Supply a unique stable request_id for this start intention. Reusing it reconciles an uncertain outcome without starting a delayed duplicate. A fresh intention needs a new ID.", read: false,
      schema: object({ runner: alias, mission_id: identifier, request_id: identifier }, ["runner", "mission_id", "request_id"]) },
    { name: "list_missions", description: "List installed missions, with pagination.", read: true, schema: object({ runner: alias, limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 } }, ["runner"]) },
    { name: "list_runs", description: "List execution history, with pagination.", read: true, schema: object({ runner: alias, limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 } }, ["runner"]) },
    { name: "get_run", description: "Read a run's current status or final metadata; this does not acknowledge delivery.", read: true, schema: object({ runner: alias, run_id: identifier }, ["runner", "run_id"]) },
    { name: "collect_result", description: "Durably collect a completed result and all verified attachments into the gateway inbox, then ACK the runner. Transfers delivery custody to the gateway. Returns downloadable links and can be retried safely.", read: false,
      schema: object({ runner: alias, run_id: identifier }, ["runner", "run_id"]) },
    { name: "get_result", description: "Read a previously collected gateway-inbox result and renew its one-hour attachment links. Does not contact the runner when its expected identity is configured.", read: true,
      schema: object({ runner: alias, run_id: identifier }, ["runner", "run_id"]) },
    { name: "update_mission", description: "Enable, pause or change a mission calendar. Does not change the immutable package or start an immediate run.", read: false,
      schema: object({ runner: alias, mission_id: identifier, enabled: { type: "boolean" }, schedule: { anyOf: [{ type: "null" }, { type: "object", properties: { cron: { type: "string" }, timezone: { type: "string" } }, required: ["cron", "timezone"] }, { type: "object", properties: { at: { type: "string" } }, required: ["at"] }] } }, ["runner", "mission_id"]) },
  ];
  app.post("/mcp", async (req, reply) => {
    const access = auth.authorize(req)!;
    const permitted = (read: boolean) => access.scope.split(" ").includes(read ? "lrp:read" : "lrp:write");
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = new Server({ name: "lrp-mission-gateway", version: "0.1.0" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.filter(t => permitted(t.read)).map(t => ({
      name: t.name, description: t.description, inputSchema: t.schema,
      annotations: { readOnlyHint: t.read, destructiveHint: ["run_mission", "publish_mission"].includes(t.name),
        idempotentHint: !["run_mission"].includes(t.name), openWorldHint: !t.read },
    })) }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = tools.find(t => t.name === params.name);
      if (!tool || !permitted(tool.read)) return { isError: true, content: [{ type: "text", text: "Unknown tool or insufficient scope" }] };
      try {
        let result: unknown;
        const args = params.arguments ?? {};
        if (tool.name === "list_runners") { z.strictObject({}).parse(args); result = await broker.listRunners(); }
        else if (tool.name === "publish_mission") { const a = publishArgs.strict().parse(args); result = await broker.publish(a.runner, a.manifest, a.files, a.update); }
        else if (tool.name === "run_mission") { const a = runnerArgs.extend({ mission_id: id, request_id: id }).strict().parse(args); result = await broker.start(a.runner, a.mission_id, a.request_id); }
        else if (tool.name === "collect_result") { const a = runArgs.strict().parse(args); result = await broker.collect(a.runner, a.run_id); }
        else if (tool.name === "get_result") { const a = runArgs.strict().parse(args); result = await broker.resultFor(a.runner, a.run_id); }
        else if (tool.name === "get_run") { const a = runArgs.strict().parse(args); result = await broker.runner(a.runner).request("GET", "/v1/runs/" + a.run_id); }
        else if (tool.name === "get_parameters") {
          const a = runnerArgs.extend({ model: z.string().max(200).optional() }).strict().parse(args);
          result = await broker.runner(a.runner).request("GET", "/v1/parameters" + (a.model ? "?" + new URLSearchParams({ model: a.model }) : ""));
        } else if (tool.name === "update_mission") {
          const a = runnerArgs.extend({ mission_id: id, enabled: z.boolean().optional(), schedule: schedule.nullable().optional() }).strict().parse(args);
          if (a.schedule && "immediate" in a.schedule) throw new Error("immediate_requires_publication");
          const patch = { ...(a.enabled === undefined ? {} : { enabled: a.enabled }), ...(a.schedule === undefined ? {} : { schedule: a.schedule }) };
          if (!Object.keys(patch).length) throw new Error("empty_patch");
          result = await broker.runner(a.runner).request("PATCH", "/v1/missions/" + a.mission_id, patch);
        } else {
          const a = pageArgs.strict().parse(args), path = tool.name === "list_missions" ? "/v1/missions" : "/v1/runs";
          result = await broker.runner(a.runner).request("GET", path + "?limit=" + a.limit + "&offset=" + a.offset);
        }
        const structured = { result: result ?? null };
        return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e instanceof Problem ? e.code + ": " + e.message : "Operation failed; check the request and retry with the same IDs where applicable" }] };
      }
    });
    await mcp.connect(transport);
    reply.hijack();
    try { await transport.handleRequest(req.raw, reply.raw, req.body); }
    finally { await mcp.close(); }
  });
  app.route({ method: ["GET", "DELETE"], url: "/mcp", handler: async (_req, reply) => reply.code(405).header("Allow", "POST").send() });
  return { app, store, broker };
}
