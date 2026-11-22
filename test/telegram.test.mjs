import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { server } from "../dist/server.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { sendTelegram } from "../dist/telegram.js";
import { openMessageTool } from "../dist/adapters/message-tool.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { archive } from "./helpers.mjs";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));
const signal = new AbortController().signal;
function clientApi(app) {
  return (method, url, payload) =>
    app().inject({
      method,
      url,
      payload,
      headers: {
        authorization: "Bearer admin",
        ...(Buffer.isBuffer(payload) && { "content-type": "application/zip" }),
      },
    });
}
test("local and catalog destinations, hot revocation, version scope and encrypted credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-telegram-"));
  const first = "101:fixture_A",
    replacement = "101:fixture_B",
    local = "202:fixture_local";
  const calls = [],
    harness = new Antigravity(fixture);
  const ready = Promise.withResolvers(),
    finish = Promise.withResolvers();
  harness.run = async (bundle, _workspace, _signal, env, tool) => {
    assert.deepEqual(env, {});
    assert.equal(bundle.manifest.channels, undefined);
    assert.ok(!bundle.files.has("manifest.json"));
    ready.resolve(tool);
    await finish.promise;
    return { status: "succeeded" };
  };
  const cfg = {
    token: "admin",
    runnerId: "fixture",
    name: "qa",
    max: 1,
    dataDir: dir,
    environment: {
      key: randomBytes(32).toString("hex"),
      container: { BOT: first },
    },
    harness,
    telegramSender: async ({ chat, token }, text) => {
      calls.push({ chat, token, text });
    },
  };
  let app = server(cfg);
  const api = clientApi(() => app);
  t.after(async () => {
    finish.resolve();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(
    (await app.inject({ method: "GET", url: "/v1/channels" })).statusCode,
    401,
  );
  assert.equal(
    (
      await api("POST", "/v1/channels", {
        id: "shared",
        type: "telegram",
        token: first,
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await api("POST", "/v1/channels", {
        id: "shared",
        type: "telegram",
        token: replacement,
      })
    ).statusCode,
    409,
  );
  for (const [id, chat] of [
    ["team", "-10001"],
    ["elsewhere", "99"],
  ])
    assert.equal(
      (
        await api("POST", "/v1/destinations", {
          id,
          name: id,
          channel_id: "shared",
          chat_id: chat,
        })
      ).statusCode,
      201,
    );
  const bot = {
    type: "telegram",
    token: local,
    destinations: { personal: { chat_id: "200" } },
  };
  const zip = archive(1, {
    channels: {
      inline: bot,
      envbot: {
        type: "telegram",
        token: "$BOT",
        destinations: { updates: { chat_id: 300 } },
      },
    },
    allowed_destinations: ["team"],
  });
  assert.equal((await api("POST", "/v1/missions", zip)).statusCode, 201);
  const installed = (await api("GET", "/v1/missions/triage")).json();
  assert.equal(installed.channels.inline.token, null);
  assert.equal(installed.channels.envbot.token, "$BOT");
  assert.ok(!(await api("GET", "/v1/channels")).body.includes(first));
  const db = new DatabaseSync(join(dir, "runner.sqlite"), { readOnly: true });
  try {
    const stored = db.prepare("SELECT zip,manifest FROM missions").get();
    assert.ok(!stored.manifest.includes(local));
    assert.ok(!Buffer.from(stored.zip).equals(zip));
    const credential = db
      .prepare("SELECT token_value FROM telegram_channels")
      .get();
    assert.ok(
      !Buffer.from(credential.token_value).includes(Buffer.from(first)),
    );
  } finally {
    db.close();
  }
  await app.close();
  app = server(cfg);
  const started = await api("POST", "/v1/missions/triage/run", {
    request_id: "one",
  });
  assert.equal(started.statusCode, 202);
  const tool = await ready.promise;
  assert.deepEqual(
    tool
      .destinations()
      .map((d) => d.id)
      .sort(),
    ["personal", "team", "updates"],
  );
  assert.equal(
    (await api("PUT", "/v1/environment/BOT", { value: replacement }))
      .statusCode,
    204,
  );
  await tool.send("updates", "frozen", signal);
  await tool.send("personal", "inline", signal);
  assert.equal(
    (await api("PATCH", "/v1/channels/shared", { token: replacement }))
      .statusCode,
    204,
  );
  await tool.send("team", "catalog", signal);
  assert.deepEqual(calls, [
    { chat: "300", token: first, text: "frozen" },
    { chat: "200", token: local, text: "inline" },
    { chat: "-10001", token: replacement, text: "catalog" },
  ]);
  assert.equal(
    (await api("PATCH", "/v1/destinations/team", { enabled: false }))
      .statusCode,
    204,
  );
  for (const id of ["elsewhere", "team", "99"])
    await assert.rejects(tool.send(id, "no", signal), {
      code: "unavailable_destination",
    });
  assert.deepEqual(
    tool
      .destinations()
      .map((d) => d.id)
      .sort(),
    ["personal", "updates"],
  );
  const update = (opts) => api("PUT", "/v1/missions/triage", archive(2, opts));
  assert.equal(
    (await update({ allowed_destinations: ["team"] })).statusCode,
    422,
  );
  assert.equal(
    (await update({ allowed_destinations: ["absent"] })).statusCode,
    422,
  );
  assert.equal(
    (await update({ channels: { a: bot, b: bot } })).statusCode,
    422,
  );
  assert.equal(
    (await update({ channels: { a: bot }, allowed_destinations: ["personal"] }))
      .statusCode,
    422,
  );
  assert.equal(
    (await update({ allowed_destinations: ["elsewhere"] })).statusCode,
    200,
  );
  await assert.rejects(tool.send("elsewhere", "no", signal), {
    code: "unavailable_destination",
  });
  assert.equal(
    (await api("PATCH", "/v1/destinations/team", { enabled: true })).statusCode,
    204,
  );
  assert.equal(
    (await api("PATCH", "/v1/channels/shared", { enabled: false })).statusCode,
    204,
  );
  await assert.rejects(tool.send("team", "no", signal), {
    code: "unavailable_destination",
  });
  finish.resolve();
  for (let i = 0; i < 100 && tool.destinations().length; i++) await delay(10);
  await assert.rejects(tool.send("personal", "expired", signal));
  assert.equal(calls.length, 3);
});

test("publishing with an empty catalog, missing bindings, literal storage and no grants", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-channel-storage-"));
  const harness = new Antigravity(fixture);
  const app = server({
    token: "admin",
    name: "test",
    runnerId: "test",
    max: 1,
    dataDir: dir,
    harness,
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = clientApi(() => app);
  const opts = (token) => ({
    channels: {
      demo: {
        type: "telegram",
        token,
        destinations: { room: { chat_id: "42" } },
      },
    },
  });
  assert.equal(
    (await api("POST", "/v1/missions", archive(1, opts("123:test"))))
      .statusCode,
    503,
  );
  assert.equal(
    (await api("POST", "/v1/missions", archive(1, opts("$LRP_TOKEN"))))
      .statusCode,
    422,
  );
  assert.equal(
    (await api("POST", "/v1/missions", archive(1, opts("$BOT")))).statusCode,
    201,
  );
  const missing = await api("POST", "/v1/missions/triage/run", {
    request_id: "missing",
  });
  assert.equal(missing.json().error.code, "missing_variable");
  assert.equal(
    (
      await api(
        "PUT",
        "/v1/missions/triage",
        archive(2, { ...opts("$BOT"), schedule: { immediate: true } }),
      )
    ).statusCode,
    409,
  );
  assert.equal((await api("GET", "/v1/missions/triage")).json().version, 1);
  const done = Promise.withResolvers();
  harness.run = async (_b, _w, _s, _env, tool) => {
    done.resolve(tool);
    return { status: "succeeded" };
  };
  assert.equal(
    (
      await api(
        "PUT",
        "/v1/missions/triage",
        archive(2, { schedule: { immediate: true } }),
      )
    ).statusCode,
    200,
  );
  assert.equal(await done.promise, undefined);
});

test("run-specific MCP over HTTP authenticates, lists only grants and expires", async (t) => {
  const calls = [];
  const endpoint = await openMessageTool(
    {
      destinations: () => [{ id: "demo", name: "Demo" }],
      send: async (id, text) => {
        calls.push([id, text]);
      },
    },
    signal,
  );
  const url = new URL(endpoint.config.serverUrl);
  const client = new Client({ name: "fixture", version: "1" });
  try {
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: endpoint.config.headers },
      }),
    );
    const { tools } = await client.listTools();
    assert.equal(tools[0].name, "invia_messaggio");
    assert.deepEqual(tools[0].inputSchema.properties.destinazione.enum, [
      "demo",
    ]);
    const call = (arguments_) =>
      client.callTool({ name: "invia_messaggio", arguments: arguments_ });
    assert.equal(
      (await call({ destinazione: "demo", testo: "test", chat_id: "other" }))
        .isError,
      true,
    );
    assert.ok(!(await call({ destinazione: "demo", testo: "test" })).isError);
    assert.deepEqual(calls, [["demo", "test"]]);
  } finally {
    await client.close();
    await endpoint.close();
  }
  await assert.rejects(
    fetch(url, { method: "POST", headers: endpoint.config.headers }),
  );
});

test("Telegram Bot API sends fixed plain text and never echoes provider errors", async (t) => {
  const target = { token: "123:fixture_token", chat: "-123" };
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(
      url,
      "https://api.telegram.org/bot123:fixture_token/sendMessage",
    );
    assert.equal(opts.redirect, "error");
    assert.deepEqual(JSON.parse(opts.body), { chat_id: "-123", text: "hello" });
    return Response.json({ ok: true });
  });
  await sendTelegram(target, "hello", signal);
  fetchMock.mock.mockImplementation(async () =>
    Response.json({ ok: false, description: target.token }),
  );
  await assert.rejects(sendTelegram(target, "hello", signal), {
    code: "telegram_delivery_failed",
    message: "Telegram delivery was not confirmed",
  });
  await assert.rejects(
    sendTelegram({ ...target, token: "invalid/path" }, "hello", signal),
    { code: "invalid_bot_token" },
  );
  assert.equal(fetchMock.mock.callCount(), 2);
});
