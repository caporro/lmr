import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../dist/server.js";
import { http } from "../dist/http.js";
import { archive } from "./helpers.mjs";
import { Store } from "../dist/store.js";
import { messageTool } from "../dist/adapters/message-tool.js";

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "lrp-guards-"));
  const app = server({
    dataDir,
    runnerId: "lab",
    name: "lab",
    token: "fixture",
    max: 1,
    environment: { container: { BOT: "synthetic" } },
    harness: {
      describe: () => ({ harness: { type: "fixture" } }),
      inspect: async () => {
        throw new Error("private marker");
      },
      validate: async () => {},
      health: async () => {
        throw new Error("private marker");
      },
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return (method, url, payload, authorization = "Bearer fixture") =>
    app.inject({
      method,
      url,
      payload,
      headers: {
        authorization,
        ...(Buffer.isBuffer(payload) ? { "content-type": "application/zip" } : {}),
      },
    });
}
test("HTTP guards challenge invalid bearers and mask internal diagnostics only for server faults", async (t) => {
  assert.throws(() => http(""), /Bearer/);
  const call = fixture(t);
  const denied = await call("GET", "/v1/info", undefined, "Bearer wrong");
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.headers["www-authenticate"], "Bearer");
  const err = await call("GET", "/v1/parameters");
  assert.equal(err.statusCode, 500);
  assert.equal(err.headers["www-authenticate"], undefined);
  assert.deepEqual(err.json(), { error: { code: "http_error", message: "Internal runner error" } });
  assert.equal((await call("GET", "/v1/health")).json().harness.status, "unknown");
  assert.equal((await call("GET", "/v1/usage/limits")).statusCode, 501);
  assert.equal((await call("PUT", "/v1/environment/DEMO", { value: 1 })).statusCode, 422);
  assert.equal((await call("POST", "/v1/missions", {})).statusCode, 415);
  assert.equal((await call("PUT", "/v1/missions/other", archive())).statusCode, 409);
  assert.deepEqual((await call("GET", "/v1/missions")).json().items, []);
  assert.equal((await call("POST", "/v1/missions", archive())).statusCode, 201);
  assert.equal((await call("PATCH", "/v1/missions/triage", {})).statusCode, 422);
  assert.equal((await call("PATCH", "/v1/missions/triage", { enabled: false })).json().enabled, false);
  for (const q of ["limit=0", "limit=101", "offset=-1", "limit=1.5"])
    assert.equal((await call("GET", "/v1/missions?" + q)).statusCode, 422);
  assert.equal((await call("GET", "/v1/missions?limit=100&offset=0")).json().items.length, 1);
  assert.deepEqual((await call("GET", "/v1/missions?limit=1&offset=1")).json().items, []);
  assert.equal((await call("DELETE", "/v1/environment/BOT")).statusCode, 204);
  assert.deepEqual((await call("GET", "/v1/environment")).json().items, [
    { name: "BOT", source: "container" },
  ]);
});

test("channel updates reject empty writes, missing parents and duplicates without changing the catalog", async (t) => {
  const call = fixture(t);
  const channel = { id: "ch", type: "telegram", token: "$BOT" },
    dest = { id: "d", channel_id: "ch", chat_id: 12 };
  for (const [method, path, payload, status] of [
    ["POST", "destinations", dest, 422],
    ["PATCH", "channels/ch", { name: "x" }, 404],
    ["PATCH", "destinations/d", { name: "x" }, 404],
    ["POST", "channels", channel, 201],
    ["POST", "channels", channel, 409],
    ["POST", "destinations", dest, 201],
    ["POST", "destinations", dest, 409],
    ["PATCH", "channels/ch", {}, 422],
    ["PATCH", "destinations/d", {}, 422],
    ["PATCH", "channels/ch", { enabled: false }, 204],
    ["PATCH", "destinations/d", { name: "New" }, 204],
  ])
    assert.equal((await call(method, "/v1/" + path, payload)).statusCode, status, path);
  assert.deepEqual((await call("GET", "/v1/destinations")).json().items, [
    { id: "d", name: "New", channel_id: "ch", type: "telegram", enabled: false },
  ]);
  assert.deepEqual((await call("GET", "/v1/channels")).json().items, [
    { id: "ch", name: "ch", type: "telegram", enabled: false },
  ]);
});

test("a run-scoped message grant expires, counts code points, and never retries an uncertain delivery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lrp-tool-"));
  const db = new Store(root, "lab");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = new AbortController(),
    call = new AbortController(),
    sent = [];
  const bindings = { channels: { local: { token: "dummy", destinations: { room: { chat_id: "9" } } } } };
  const tool = db.telegram.tool(
    bindings,
    {},
    async (target, text) => {
      sent.push([target.chat, text]);
      if (text === "uncertain") throw new Error("lost reply");
    },
    run.signal,
  );
  const action = messageTool(tool);
  assert.equal(action.available(), true);
  const max = "🚀".repeat(4096);
  await tool.send("room", max, call.signal);
  for (const text of ["", "   ", max + "x"])
    await assert.rejects(tool.send("room", text, call.signal), { code: "invalid_message" });
  await assert.rejects(tool.send("room", "uncertain", call.signal), /lost reply/);
  run.abort();
  assert.equal(action.available(), false);
  await assert.rejects(tool.send("room", "after", call.signal), { name: "AbortError" });
  assert.deepEqual(sent, [
    ["9", max],
    ["9", "uncertain"],
  ]);
});
