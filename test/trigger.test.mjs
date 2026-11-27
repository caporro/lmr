import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "../dist/server.js";
import { archive } from "./helpers.mjs";

function fixture(t, onRun, max = 1) {
  const dir = mkdtempSync(join(tmpdir(), "lrp-trigger-"));
  const admin = "runner-admin";
  const harness = {
    describe: () => ({ harness: { type: "test" } }),
    inspect: async () => ({ parameters: {} }),
    validate: async () => {},
    async run(bundle, root, signal) {
      const path = join(root, "tmp/event.json");
      const event = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      assert.equal(bundle.triggered, event !== undefined);
      await onRun?.(event, bundle.manifest, signal);
      return { status: signal.aborted ? "interrupted" : "succeeded", text: JSON.stringify(event) };
    },
  };
  const config = { token: admin, dataDir: dir, runnerId: "qa", name: "qa", harness, max };
  let app = server(config);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (method, url, payload, token = admin) => app.inject({
    method, url, headers: { authorization: "Bearer " + token,
      ...(Buffer.isBuffer(payload) ? { "content-type": "application/zip" } : {}) }, payload,
  });
  const url = id => "/v1/missions/" + id;
  return {
    call,
    async publish(id, version = 1, options = {}) {
      const zip = archive(version, { mission_id: id, workspace: "persistent", ...options });
      const r = await call(version === 1 ? "POST" : "PUT", version === 1 ? "/v1/missions" : url(id), zip);
      assert.equal(r.statusCode, version === 1 ? 201 : 200, r.body);
    },
    async issue(id) {
      const r = await call("POST", url(id) + "/trigger-token");
      assert.equal(r.statusCode, 200, r.body);
      return r.json().token;
    },
    trigger: (id, token, event_id, payload) => call("POST", url(id) + "/trigger", { event_id, payload }, token),
    state: async id => (await call("GET", "/v1/runs/" + id)).json(),
    async wait(id, status) {
      for (let i = 0; i < 150; i++) {
        const r = (await call("GET", "/v1/runs/" + id)).json();
        if (r.status === status) return r;
        await delay(10);
      }
      assert.fail("Run did not reach " + status);
    },
    async restart() { await app.close(); app = server(config); await app.ready(); },
  };
}
function receipt(response) {
  assert.equal(response.statusCode, 202, response.body);
  return response.json().run_id;
}

test("scoped event credentials, optional JSON payload and idempotent receipts", async t => {
  const f = fixture(t);
  await f.publish("a");
  await f.publish("b");
  const token = await f.issue("a");
  assert.equal((await f.call("GET", "/v1/info", undefined, token)).statusCode, 401);
  assert.equal((await f.call("POST", "/v1/missions/a/run", { request_id: "x" }, token)).statusCode, 401);
  assert.equal((await f.trigger("b", token, "evt")).statusCode, 401);
  assert.equal((await f.trigger("a", "runner-admin", "evt")).statusCode, 401);
  assert.equal((await f.trigger("a", token, "bad/id")).statusCode, 422);
  assert.equal((await f.trigger("a", token, "large", "x".repeat(1024 * 1024))).statusCode, 413);
  const first = { z: 0, a: [1, { y: 2, x: 3 }] };
  const retries = await Promise.all([f.trigger("a", token, "same", first),
    f.trigger("a", token, "same", { a: [1, { x: 3, y: 2 }], z: 0 })]);
  const id = receipt(retries[0]);
  assert.equal(receipt(retries[1]), id);
  assert.equal((await f.trigger("a", token, "same", [])).statusCode, 409);
  assert.deepEqual(JSON.parse((await f.wait(id, "succeeded")).text), { event_id: "same", payload: first });
  for (const [key, value] of [["omitted", undefined], ["null", null], ["false", false], ["string", ""]]) {
    const run = receipt(await f.trigger("a", token, key, value));
    const result = await f.wait(run, "succeeded");
    assert.deepEqual(JSON.parse(result.text), value === undefined ? { event_id: key } : { event_id: key, payload: value });
    assert.equal(result.origin, "api_trigger");
    assert.equal(result.event_id, key);
  }
  assert.equal((await f.trigger("a", token, "omitted", null)).statusCode, 409);
  const manual = (await f.call("POST", "/v1/missions/a/run", { request_id: "manual" })).json();
  assert.equal((await f.wait(manual.run_id, "succeeded")).text, undefined);
  const rotated = await f.issue("a");
  assert.equal((await f.trigger("a", token, "another")).statusCode, 401);
  assert.equal(receipt(await f.trigger("a", rotated, "same", first)), id);
  assert.equal((await f.call("DELETE", "/v1/missions/a/trigger-token")).statusCode, 204);
  assert.equal((await f.trigger("a", rotated, "another")).statusCode, 401);
  assert.notEqual(receipt(await f.trigger("b", await f.issue("b"), "same")), id);
});

test("FIFO survives restart with frozen versions and a distinct run for each accepted event", async t => {
  const entered = Promise.withResolvers();
  const order = [];
  const f = fixture(t, async (event, m, signal) => {
    order.push([event.event_id, m.version, event.payload]);
    if (event.event_id === "first") {
      entered.resolve();
      await once(signal, "abort");
    }
  });
  await f.publish("triage");
  await f.publish("other");
  const token = await f.issue("triage");
  const trigger = async (id, payload) => receipt(await f.trigger("triage", token, id, payload));
  const first = await trigger("first");
  await entered.promise;
  const second = await trigger("second", { ticket: 2 });
  await f.publish("triage", 2);
  const third = await trigger("third");
  const other = receipt(await f.trigger("other", await f.issue("other"), "other"));
  assert.equal((await f.state(other)).status, "queued");
  const queued = await f.state(second);
  assert.equal(queued.status, "queued");
  assert.equal(queued.started_at, null);
  assert.ok(queued.accepted_at);
  assert.equal((await f.call("GET", "/v1/runs")).json().items.length, 4);
  assert.equal((await f.call("GET", "/v1/outbox")).json().items.length, 0);
  assert.equal((await f.call("POST", "/v1/outbox/ack", { run_id: second })).statusCode, 409);
  await f.restart();
  assert.equal((await f.state(first)).status, "interrupted");
  await f.wait(other, "succeeded");
  assert.equal((await f.state(third)).status, "succeeded");
  assert.deepEqual(order, [["first", 1, undefined], ["second", 1, { ticket: 2 }], ["third", 2, undefined], ["other", 1, undefined]]);
  assert.equal((await f.call("POST", "/v1/outbox/ack", { run_id: second })).statusCode, 204);
  assert.equal(await trigger("second", { ticket: 2 }), second);
  assert.equal((await f.call("GET", "/v1/outbox")).json().items.length, 3);
});

test("a busy or paused mission leaves slots to others; deletion and invalid inputs produce terminal results", async t => {
  const release = Promise.withResolvers();
  const f = fixture(t, async (event, _m, signal) => {
    if (event?.event_id === "block" && !signal.aborted)
      await Promise.race([release.promise, once(signal, "abort")]);
  }, 2);
  for (const m of ["a", "b", "c"]) await f.publish(m);
  const [a, b, c] = await Promise.all(["a","b","c"].map(id => f.issue(id)));
  const blocking = receipt(await f.trigger("a", a, "block"));
  const paused = receipt(await f.trigger("a", a, "next"));
  await f.call("PATCH", "/v1/missions/a", { enabled: false });
  const different = receipt(await f.trigger("b", b, "free-slot"));
  await f.wait(different, "succeeded");
  release.resolve();
  await f.wait(blocking, "succeeded");
  assert.equal((await f.state(paused)).status, "queued");
  assert.equal((await f.trigger("a", a, "new")).statusCode, 409);
  await f.call("PATCH", "/v1/missions/a", { enabled: true });
  await f.wait(paused, "succeeded");
  await f.publish("b", 2, { env: { KEY: "$MISSING" } });
  const failed = receipt(await f.trigger("b", b, "missing"));
  assert.match((await f.wait(failed, "failed")).error, /Missing environment/);
  assert.equal((await f.call("DELETE", "/v1/missions/c")).statusCode, 204);
  assert.equal((await f.trigger("c", c, "revoked")).statusCode, 401);
});

test("removing a mission interrupts pending events and leaves its executing run to finish", async t => {
  const f = fixture(t, async (event, _m, signal) => {
    if (event.event_id === "block" && !signal.aborted) await once(signal, "abort");
  });
  await f.publish("a");
  const token = await f.issue("a");
  receipt(await f.trigger("a", token, "block"));
  const queued = receipt(await f.trigger("a", token, "next"));
  await f.call("DELETE", "/v1/missions/a");
  const result = await f.state(queued);
  assert.equal(result.status, "interrupted");
  assert.equal(result.started_at, null);
  assert.equal(result.event_id, "next");
  assert.ok((await f.call("GET", "/v1/outbox")).json().items.some(r => r.run_id === queued));
});
