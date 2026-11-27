import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  channelId,
  chatId,
  displayName,
  envReference,
  Problem,
  telegramToken,
  type Manifest,
  type SendTool,
} from "./contract.js";
import { EnvironmentStore, runEnvironment } from "./environment.js";

const destinationFields = z.strictObject({
  name: displayName.optional(),
  enabled: z.boolean().optional(),
});
const createDestination = destinationFields.extend({
  id: channelId,
  channel_id: channelId,
  chat_id: chatId,
});
const nonempty = (v: object) => Object.keys(v).length > 0;
const patchDestination = destinationFields.refine(nonempty);

type Target = { chat: string; token: string };
export type TelegramSender = (
  target: Target,
  text: string,
  signal: AbortSignal,
) => Promise<void>;
export const sendTelegram: TelegramSender = async (
  { token, chat },
  text,
  signal,
) => {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token))
    throw new Problem(422, "invalid_bot_token", "Invalid Telegram bot token");
  try {
    const response = await fetch(
      "https://api.telegram.org/bot" + token + "/sendMessage",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text }),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    if (((await response.json()) as { ok?: boolean }).ok !== true)
      throw new Error();
  } catch {
    // Fetch errors and Telegram response bodies can contain the token or message.
    throw new Problem(
      502,
      "telegram_delivery_failed",
      "Telegram delivery was not confirmed",
    );
  }
};

export class TelegramCatalog {
  constructor(
    private db: DatabaseSync,
    private environment: EnvironmentStore,
    private tokenSchema = telegramToken,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_channels(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, token_ref TEXT, token_value BLOB,
      CHECK ((token_ref IS NULL) <> (token_value IS NULL)));
      CREATE TABLE IF NOT EXISTS telegram_destinations(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      channel_id TEXT NOT NULL REFERENCES telegram_channels(id), chat_id TEXT NOT NULL)`);
  }
  private credential(id: string, binding: string) {
    const ref = envReference(binding);
    if (ref) return [ref, null] as const;
    const { token } = runEnvironment({ token: binding }, {});
    return [
      null,
      this.environment.seal(Buffer.from(token), "telegram:" + id),
    ] as const;
  }
  private available(id: string) {
    return this.db
      .prepare(
        `SELECT d.id, d.name, d.chat_id, c.id AS channel, c.token_ref, c.token_value
      FROM telegram_destinations d JOIN telegram_channels c ON c.id=d.channel_id
      WHERE d.id=? AND d.enabled=1 AND c.enabled=1`,
      )
      .get(id);
  }
  validateSelection(ids: string[] = []) {
    for (const id of ids)
      if (!this.available(id))
        throw new Problem(
          422,
          "unavailable_destination",
          "Unknown or disabled catalog destination: " + id,
        );
  }
  captureReferences(ids: string[], refs: Record<string, string>) {
    for (const id of ids) {
      const ref = this.available(id)?.token_ref;
      if (typeof ref === "string" && !Object.hasOwn(refs, ref))
        refs[ref] = this.environment.resolve(ref);
    }
  }
  tool(
    m: Manifest,
    refs: Record<string, string>,
    send: TelegramSender,
    runSignal: AbortSignal,
  ): SendTool | undefined {
    const allowed = new Set(m.allowed_destinations);
    const local = new Map<string, Target & { name: string }>();
    for (const c of Object.values(m.channels ?? {})) {
      const { token } = runEnvironment({ token: c.token }, refs);
      for (const [id, d] of Object.entries(c.destinations))
        local.set(id, { token, chat: d.chat_id, name: d.name ?? id });
    }
    if (!allowed.size && !local.size) return;
    return {
      destinations: () => {
        if (runSignal.aborted) return [];
        const result = [...local].map(([id, d]) => ({ id, name: d.name }));
        for (const id of allowed) {
          const row = this.available(id);
          if (row) result.push({ id, name: String(row.name) });
        }
        return result;
      },
      send: async (id, text, callSignal) => {
        const signal = AbortSignal.any([runSignal, callSignal]);
        signal.throwIfAborted();
        if (!text.trim() || Array.from(text).length > 4096)
          throw new Problem(
            422,
            "invalid_message",
            "Expected 1 to 4096 characters",
          );
        const target = local.get(id);
        if (target) return send(target, text, signal);
        const row = allowed.has(id) && this.available(id);
        if (!row)
          throw new Problem(
            403,
            "unavailable_destination",
            "Destination unavailable for this run",
          );
        const ref = row.token_ref;
        if (typeof ref === "string" && !Object.hasOwn(refs, ref))
          refs[ref] = this.environment.resolve(ref); // Binding introduced by a live catalog update.
        const token =
          typeof ref === "string"
            ? refs[ref]
            : this.environment
                .open(row.token_value as Uint8Array, "telegram:" + row.channel)
                .toString();
        return send({ chat: String(row.chat_id), token }, text, signal);
      },
    };
  }
  routes(app: FastifyInstance) {
    const channelFields = z.strictObject({
      name: displayName.optional(),
      enabled: z.boolean().optional(),
      token: this.tokenSchema,
    });
    const createChannel = channelFields.extend({
      id: channelId,
      type: z.literal("telegram"),
    });
    const patchChannel = channelFields.partial().refine(nonempty);
    const page = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(25),
      offset: z.coerce.number().int().min(0).default(0),
    });
    app.get("/v1/channels", async (req) => {
      const { limit, offset } = page.parse(req.query);
      return {
        items: this.db
          .prepare(
            "SELECT id,name,enabled FROM telegram_channels ORDER BY id LIMIT ? OFFSET ?",
          )
          .all(limit, offset)
          .map((r) => ({ ...r, type: "telegram", enabled: !!r.enabled })),
      };
    });
    app.post("/v1/channels", async (req, reply) => {
      const c = createChannel.parse(req.body);
      const { changes } = this.db
        .prepare(
          "INSERT INTO telegram_channels VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        )
        .run(
          c.id,
          c.name ?? c.id,
          Number(c.enabled ?? true),
          ...this.credential(c.id, c.token),
        );
      if (!changes)
        throw new Problem(409, "already_exists", "Channel already exists");
      return reply.code(201).send({ id: c.id });
    });
    app.patch<{ Params: { id: string } }>(
      "/v1/channels/:id",
      async (req, reply) => {
        const id = channelId.parse(req.params.id),
          patch = patchChannel.parse(req.body);
        const credential =
          patch.token === undefined
            ? ([null, null] as const)
            : this.credential(id, patch.token);
        const { changes } = this.db
          .prepare(
            `UPDATE telegram_channels SET name=COALESCE(?,name),enabled=COALESCE(?,enabled),
        token_ref=CASE WHEN ? THEN ? ELSE token_ref END, token_value=CASE WHEN ? THEN ? ELSE token_value END WHERE id=?`,
          )
          .run(
            patch.name ?? null,
            patch.enabled === undefined ? null : Number(patch.enabled),
            Number(!!patch.token),
            credential[0],
            Number(!!patch.token),
            credential[1],
            id,
          );
        if (!changes) throw new Problem(404, "not_found", "Unknown channel");
        return reply.code(204).send();
      },
    );
    app.get("/v1/destinations", async (req) => {
      const { limit, offset } = page.parse(req.query);
      return {
        items: this.db
          .prepare(
            `SELECT d.id,d.name,d.channel_id,(d.enabled AND c.enabled) AS enabled
        FROM telegram_destinations d JOIN telegram_channels c ON c.id=d.channel_id ORDER BY d.id LIMIT ? OFFSET ?`,
          )
          .all(limit, offset)
          .map((r) => ({ ...r, type: "telegram", enabled: !!r.enabled })),
      };
    });
    app.post("/v1/destinations", async (req, reply) => {
      const d = createDestination.parse(req.body);
      if (
        !this.db
          .prepare("SELECT id FROM telegram_channels WHERE id=?")
          .get(d.channel_id)
      )
        throw new Problem(422, "unknown_channel", "Unknown Telegram channel");
      const { changes } = this.db
        .prepare(
          "INSERT INTO telegram_destinations VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        )
        .run(
          d.id,
          d.name ?? d.id,
          Number(d.enabled ?? true),
          d.channel_id,
          d.chat_id,
        );
      if (!changes)
        throw new Problem(409, "already_exists", "Destination already exists");
      return reply.code(201).send({ id: d.id });
    });
    app.patch<{ Params: { id: string } }>(
      "/v1/destinations/:id",
      async (req, reply) => {
        const id = channelId.parse(req.params.id),
          patch = patchDestination.parse(req.body);
        const { changes } = this.db
          .prepare(
            "UPDATE telegram_destinations SET name=COALESCE(?,name), enabled=COALESCE(?,enabled) WHERE id=?",
          )
          .run(
            patch.name ?? null,
            patch.enabled === undefined ? null : Number(patch.enabled),
            id,
          );
        if (!changes)
          throw new Problem(404, "not_found", "Unknown destination");
        return reply.code(204).send();
      },
    );
  }
}
