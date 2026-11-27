import { join } from "node:path";
import { z } from "zod";
import { http, type HttpOptions } from "./http.js";
import { execute } from "./execution.js";
import { unpack } from "./bundle.js";
import { Store, type Launch } from "./store.js";
import { sendTelegram, type TelegramSender } from "./telegram.js";
import {
  LRP_VERSION,
  TRIGGER_BODY_LIMIT,
  Problem,
  digest,
  defaultPolicy,
  envValue,
  id,
  schedule,
  startModes,
  workspaceModes,
  type HarnessStatus,
  type Harness,
  type Outcome,
} from "./contract.js";

const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});
export function server(options: {
  token: string;
  dataDir: string;
  projectDir?: string;
  runnerId: string;
  name: string;
  max: number;
  harness: Harness;
  http?: HttpOptions;
  tickMs?: number;
  environment?: { key?: string; container?: Record<string, string> };
  telegramSender?: TelegramSender;
}) {
  const { harness, max } = options;
  const policy = harness.policy ?? defaultPolicy;
  const app = http(options.token, options.http, (mission, auth) => db.acceptsTrigger(mission, auth));
  const db = new Store(options.dataDir, options.runnerId, options.environment, policy);
  const active = new Map<
    string,
    { abort: AbortController; done: Promise<void> }
  >();
  let closing = false;
  function drainQueue() {
    if (!closing) for (const run of db.takeQueued(max)) launch(run);
  }
  function launch(run: Launch | { run_id: string; zip?: undefined }) {
    if (!run.zip) return;
    const abort = new AbortController();
    const done = (async () => {
      let out: Outcome;
      try {
        out = await execute(
          harness,
          run.zip,
          abort.signal,
          options.projectDir ?? join(options.dataDir, "missions"),
          run.references,
          m => db.telegram.tool(m, run.references ?? {}, options.telegramSender ?? sendTelegram, abort.signal),
          run.eventJson,
        );
      } catch (error) {
        out = {
          status: abort.signal.aborted ? "interrupted" : "failed",
          error:
            error instanceof Error
              ? error.message.slice(0, 512)
              : "Mission execution failed",
          attachments: [],
        };
      }
      abort.abort();
      db.finish(run.run_id, out);
      drainQueue();
    })().finally(() => active.delete(run.run_id));
    // Persistence errors are fatal: startup recovery records the interrupted run.
    done.catch((err) => {
      app.log.error(err);
      setImmediate(() => {
        throw err;
      });
    });
    active.set(run.run_id, { abort, done });
  }
  const timer = setInterval(() => {
    if (!closing) for (const run of db.tick(Date.now(), max)) launch(run);
  }, options.tickMs ?? 1000);
  timer.unref();
  app.addHook("onReady", async () => drainQueue());
  app.addHook("preClose", async () => {
    closing = true;
    clearInterval(timer);
    for (const run of active.values()) run.abort.abort();
    await Promise.all([...active.values()].map((run) => run.done));
  });
  app.addHook("onClose", async () => db.close());
  app.get("/v1/info", async () => {
    const d = harness.describe();
    return {
      id: options.runnerId,
      name: options.name,
      version: "0.1.0",
      protocolVersion: LRP_VERSION,
      harness: d.harness,
      capabilities: {
        scheduling: true,
        startModes,
        workspaceModes,
        manualExecution: true,
        attachments: true,
        missionEnvironment: true,
        outboundChannels: ["telegram"],
        secretStorage: Boolean(options.environment?.key),
        maxConcurrentRuns: max,
        accountLimits: d.accountLimits,
        runUsage: d.runUsage,
      },
    };
  });
  app.get("/v1/health", async () => {
    const state: HarnessStatus = await harness
      .health()
      .catch(() => "unknown" as const);
    return {
      status:
        state === "ready" ? (db.activeCount() ? "busy" : "idle") : "degraded",
      harness: { type: harness.describe().harness.type, status: state },
    };
  });
  app.get("/v1/environment", async () => ({ items: db.environment.list() }));
  db.telegram.routes(app);
  app.put<{ Params: { name: string } }>("/v1/environment/:name", async (req, reply) => {
    const name = policy.envName.parse(req.params.name);
    const body = z.strictObject({ value: envValue }).safeParse(req.body);
    if (!body.success) throw new Problem(422, "invalid_input", "Expected a string value");
    db.environment.set(name, body.data.value);
    return reply.code(204).send();
  });
  app.delete<{ Params: { name: string } }>("/v1/environment/:name", async (req, reply) => {
    db.environment.delete(policy.envName.parse(req.params.name));
    return reply.code(204).send();
  });
  app.get("/v1/parameters", async (req) => ({
    parameters: (
      await harness.inspect(z.record(z.string(), z.string()).parse(req.query))
    ).parameters,
  }));
  app.get("/v1/usage/limits", async () => {
    if (!harness.limits)
      throw new Problem(
        501,
        "unsupported",
        "Account limits unavailable for this harness",
      );
    return harness.limits(options.runnerId);
  });
  for (const [method, url] of [
    ["POST", "/v1/missions"],
    ["PUT", "/v1/missions/:id"],
  ] as const) {
    app.route({
      method,
      url,
      handler: async (req, reply) => {
        if (!Buffer.isBuffer(req.body))
          throw new Problem(415, "expected_zip", "Expected application/zip");
        const bytes = req.body,
          { manifest: m } = await unpack(bytes, policy),
          initial = method === "POST";
        if (!initial && (req.params as { id: string }).id !== m.mission_id)
          throw new Problem(409, "id_mismatch", "URL and manifest disagree");
        const hash = digest(bytes),
          receipt = db.receipt(m, hash, initial);
        if (receipt) return receipt;
        await harness.validate(m.parameters);
        const publication = db.publish(m, bytes, hash, initial, max);
        if (publication.launch) launch(publication.launch);
        drainQueue();
        return reply
          .code(initial && publication.installed ? 201 : 200)
          .send(publication.receipt);
      },
    });
  }
  app.get("/v1/missions", async (req) => {
    const p = page.parse(req.query);
    return { items: db.missions(p.limit, p.offset) };
  });
  app.get<{ Params: { id: string } }>("/v1/missions/:id", async (req) =>
    db.mission(req.params.id),
  );
  app.patch<{ Params: { id: string } }>("/v1/missions/:id", async (req) => {
    const patch = z
      .strictObject({
        enabled: z.boolean().optional(),
        schedule: schedule.nullable().optional(),
      })
      .refine((p) => Object.keys(p).length > 0)
      .parse(req.body);
    const updated = db.change(req.params.id, patch);
    drainQueue();
    return updated;
  });
  app.delete<{ Params: { id: string } }>(
    "/v1/missions/:id",
    async (req, reply) => {
      db.remove(req.params.id);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/missions/:id/trigger-token",
    async (req, reply) => reply.header("Cache-Control", "no-store").send({ token: db.issueTrigger(req.params.id) }),
  );
  app.delete<{ Params: { id: string } }>(
    "/v1/missions/:id/trigger-token",
    async (req, reply) => {
      db.revokeTrigger(req.params.id);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/missions/:id/trigger",
    { config: { triggerCredential: true }, bodyLimit: TRIGGER_BODY_LIMIT },
    async (req, reply) => {
      const { event_id, payload } = z.strictObject({ event_id: id, payload: z.unknown().optional() }).parse(req.body);
      // Rotation or revocation may have happened while the HTTP body was arriving.
      if (!db.acceptsTrigger(req.params.id, req.headers.authorization ?? ""))
        throw new Problem(401, "unauthorized", "Valid trigger token required");
      const run_id = db.enqueue(req.params.id, event_id, payload);
      drainQueue();
      return reply.code(202).send({ run_id, event_id });
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/missions/:id/run",
    async (req, reply) => {
      const { request_id } = z.strictObject({ request_id: id }).parse(req.body);
      const previous = db.lookupRequest(request_id, req.params.id);
      if (previous)
        return reply
          .code(previous.disposition === "started" ? 202 : 200)
          .send(previous);
      if (!db.activeRun(req.params.id)) await harness.inspect();
      const run = db.manual(req.params.id, request_id, max);
      launch(run);
      return reply
        .code(run.disposition === "started" ? 202 : 200)
        .send({ run_id: run.run_id, disposition: run.disposition });
    },
  );
  app.get<{ Params: { id: string; request: string } }>(
    "/v1/missions/:id/requests/:request",
    async (req) => {
      const r = db.lookupRequest(req.params.request, req.params.id);
      if (!r)
        throw new Problem(404, "not_found", "No accepted request with this ID");
      return r;
    },
  );
  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (req) =>
    db.run(req.params.id),
  );
  for (const [url, outbox] of [
    ["/v1/runs", false],
    ["/v1/outbox", true],
  ] as const) {
    app.get(url, async (req) => {
      const p = page.parse(req.query);
      return { items: db.runs(outbox, p.limit, p.offset) };
    });
  }
  app.get<{ Params: { run: string; id: string } }>(
    "/v1/outbox/:run/attachments/:id",
    async (req, reply) => {
      const file = db.artifact(req.params.run, req.params.id);
      return reply
        .header("X-Content-Type-Options", "nosniff")
        .type(file.mime)
        .send(file.bytes);
    },
  );
  app.post("/v1/outbox/ack", async (req, reply) => {
    db.ack(z.strictObject({ run_id: id }).parse(req.body).run_id);
    return reply.code(204).send();
  });
  return app;
}
