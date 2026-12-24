import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../dist/store.js";
import { digest, nextDue, Problem } from "../dist/contract.js";
import { unpack } from "../dist/bundle.js";
import { server } from "../dist/server.js";
import { archive } from "./helpers.mjs";

const origin = Date.parse("2032-02-29T12:00:00Z");
const instant = (ms) => ({ at: new Date(ms).toISOString() });
const complete = { status: "succeeded", attachments: [] };
const attachment = { name: "test.txt", mime_type: "text/plain", bytes: Buffer.from("preserved") };

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), "lrp-transitions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function install(db, id, fields = {}, version = 1, initial = true) {
  const bytes = archive(version, { mission_id: id, ...fields });
  const { manifest } = await unpack(bytes);
  return db.publish(manifest, bytes, digest(bytes), initial);
}

test("a failed finish or ACK rolls back all rows, a repeated finish preserves the first result", async (t) => {
  const root = directory(t);
  const db = new Store(root, "lab");
  const sql = new DatabaseSync(join(root, "runner.sqlite"));
  t.after(() => {
    sql.close();
    db.close();
  });
  await install(db, "a");
  const id = db.manual("a", "once", 1).run_id;
  assert.throws(() => db.ack(id), { code: "running" });
  assert.throws(() => db.finish(id, { ...complete, attachments: [attachment], data: 2n }), /BigInt/);
  assert.equal(sql.prepare("SELECT count(*) n FROM attachments").get().n, 0);
  assert.equal(db.run(id).status, "running");
  db.finish(id, { ...complete, attachments: [attachment] });
  const result = db.run(id);
  db.finish(id, { status: "failed", attachments: [] });
  assert.deepEqual(db.run(id), result);
  const key = result.attachments[0].id;
  sql.exec(
    "CREATE TRIGGER stop_delete BEFORE DELETE ON attachments BEGIN SELECT RAISE(ABORT,'disk fault'); END",
  );
  assert.throws(() => db.ack(id), /disk fault/);
  assert.deepEqual(db.runs(true, 5, 0), [result]);
  assert.deepEqual(db.artifact(id, key).bytes, attachment.bytes);
  sql.exec("DROP TRIGGER stop_delete");
  db.ack(id);
  db.ack(id);
  assert.throws(() => db.artifact(id, key), { code: "not_found" });
  assert.deepEqual(db.runs(true, 5, 0), []);
  assert.deepEqual(db.run(id), result);
});

test("cold restore keeps secrets, uncollected bytes, trigger ordering, and request receipts", async (t) => {
  const root = directory(t);
  const live = join(root, "source"),
    copy = join(root, "copy");
  const key = randomBytes(32).toString("hex");
  const db = new Store(live, "lab", { key });
  let id, queued, token;
  try {
    db.environment.set("SAMPLE", "snapshot-value");
    await install(db, "a", { env: { KEY: "$SAMPLE", LABEL: "local-only" } });
    id = db.manual("a", "once", 1).run_id;
    db.finish(id, { ...complete, attachments: [attachment] });
    token = db.issueTrigger("a");
    queued = db.enqueue("a", "evt", { n: 1 });
  } finally {
    db.close();
  }
  cpSync(live, copy, { recursive: true });
  assert.throws(() => new Store(copy, "different", { key }), /runner_id/);
  assert.throws(() => new Store(copy, "lab"), /required/);
  assert.throws(() => new Store(copy, "lab", { key: "short" }), /hexadecimal/);
  const restored = new Store(copy, "lab", { key });
  t.after(() => restored.close());
  assert.equal(restored.environment.resolve("SAMPLE"), "snapshot-value");
  assert.equal(restored.manual("a", "once", 1).run_id, id);
  const [delivery] = restored.runs(true, 10, 0);
  assert.equal(delivery.run_id, id);
  assert.deepEqual(restored.artifact(id, delivery.attachments[0].id).bytes, attachment.bytes);
  assert.equal(restored.acceptsTrigger("a", "Bearer " + token), true);
  assert.equal(restored.enqueue("a", "evt", { n: 1 }), queued);
  assert.deepEqual(restored.takeQueued(0), []);
  const [launch] = restored.takeQueued(1);
  assert.equal(launch.run_id, queued);
  assert.equal(launch.references.SAMPLE, "snapshot-value");
  assert.equal((await unpack(launch.zip)).manifest.env.LABEL, "local-only");
  restored.ack(id);
  const untouched = new Store(live, "lab", { key });
  try {
    assert.equal(untouched.run(queued).status, "queued");
    assert.equal(untouched.runs(true, 10, 0).length, 1);
  } finally {
    untouched.close();
  }
});

test("deadline equality, late grace, cron catch-up and capacity use a fixed clock", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: origin });
  const db = new Store(directory(t), "lab");
  t.after(() => db.close());
  assert.equal(nextDue(instant(origin), new Date(origin)), null);
  assert.equal(nextDue({ at: "2032-02-29T13:00:00.001+01:00" }, new Date(origin)), origin + 1);
  assert.throws(() => nextDue({ cron: "0 9 * * *", timezone: "Invalid/Zone" }, new Date(origin)), {
    code: "invalid_schedule",
  });
  await install(db, "equal", { schedule: instant(origin) });
  assert.equal(db.mission("equal").last_skipped.reason, "deadline_passed");
  assert.throws(() => db.change("equal", { schedule: { immediate: true } }), {
    code: "publication_required",
  });
  await install(db, "patched");
  assert.equal(
    db.change("patched", { schedule: instant(origin - 1) }).last_skipped.scheduled_at,
    instant(origin - 1).at,
  );
  const due = origin + 60000;
  for (const [name, late] of [
    ["expired", 60000],
    ["inside", 59999],
  ]) {
    await install(db, name, { schedule: instant(due) });
    const launches = db.tick(due + late, 1);
    assert.equal(launches.length, late === 60000 ? 0 : 1);
    if (launches.length) db.finish(launches[0].run_id, complete);
    else assert.equal(db.mission(name).last_skipped.reason, "runner_offline");
    assert.equal(db.mission(name).next_due, null);
  }
  await install(db, "cron", { schedule: { cron: "* * * * *", timezone: "UTC" } });
  const [run] = db.tick(due + 120000, 1);
  assert.equal(db.run(run.run_id).mission_id, "cron");
  assert.equal(db.mission("cron").next_due, instant(due + 180000).at);
  assert.deepEqual(db.tick(due + 120000, 1), []);
  await install(db, "second", { schedule: instant(due + 180000) });
  assert.deepEqual(db.tick(due + 180000, 1), []);
  assert.equal(db.mission("second").last_skipped.reason, "capacity");
});

test("tombstones require a newer POST and rejection never consumes a request or event", async (t) => {
  const db = new Store(directory(t), "lab");
  t.after(() => db.close());
  await assert.rejects(install(db, "a", {}, 1, false), { code: "not_found" });
  await assert.rejects(install(db, "a", { enabled: false, schedule: { immediate: true } }), {
    code: "suspended",
  });
  assert.deepEqual(db.missions(10, 0), []);
  await install(db, "a");
  await assert.rejects(install(db, "a", {}, 2), { code: "already_installed" });
  db.remove("a");
  await assert.rejects(install(db, "a"), { code: "superseded" });
  await assert.rejects(install(db, "a", {}, 2, false), { code: "not_found" });
  assert.throws(() => db.enqueue("a", "event", {}), { code: "not_found" });
  await install(db, "a", {}, 2);
  assert.throws(() => db.enqueue("a", "event", { bad: Infinity }), { code: "invalid_input" });
  assert.equal(db.runs(false, 5, 0).length, 0);
  const accepted = db.manual("a", "retry", 1);
  assert.throws(() => db.manual("b", "retry", 1), { code: "request_conflict" });
  assert.equal(db.lookupRequest("retry", "a").run_id, accepted.run_id);
  assert.equal(db.manual("a", "retry", 1).zip, undefined);
  assert.throws(() => db.ack("missing"), { code: "not_found" });
});

test("simultaneous callers share a receipt and login loss does not block retrieval", async (t) => {
  const start = Promise.withResolvers(),
    release = Promise.withResolvers();
  let inspections = 0,
    calls = 0,
    online = true;
  const harness = {
    describe: () => ({ harness: { type: "fixture" } }),
    health: async () => (online ? "ready" : "login_required"),
    validate: async () => {},
    inspect: async () => {
      if (!online) throw new Problem(503, "login_required", "Sign in");
      if (++inspections === 2) start.resolve();
      await start.promise;
      return { parameters: {} };
    },
    run: async () => {
      calls++;
      await release.promise;
      return { status: "succeeded", text: "kept" };
    },
  };
  const app = server({
    dataDir: directory(t),
    runnerId: "lab",
    name: "lab",
    token: "fixture",
    max: 1,
    harness,
  });
  t.after(async () => {
    release.resolve();
    start.resolve();
    await app.close();
  });
  const call = (method, url, payload) =>
    app.inject({
      method,
      url,
      payload,
      headers: {
        authorization: "Bearer fixture",
        ...(Buffer.isBuffer(payload) ? { "content-type": "application/zip" } : {}),
      },
    });
  assert.equal((await call("POST", "/v1/missions", archive())).statusCode, 201);
  const run = (request_id) => call("POST", "/v1/missions/triage/run", { request_id });
  const [one, two] = await Promise.all([run("same"), run("same")]);
  assert.deepEqual([one.statusCode, two.statusCode], [202, 202]);
  assert.deepEqual(one.json(), two.json());
  const run_id = one.json().run_id;
  assert.equal((await run("other")).json().disposition, "already_running");
  assert.equal((await call("POST", "/v1/outbox/ack", { run_id })).statusCode, 409);
  release.resolve();
  const end = performance.now() + 15000;
  while (!(await call("GET", "/v1/outbox")).json().items.length && performance.now() < end) await delay(15);
  online = false;
  assert.equal((await call("GET", "/v1/health")).json().status, "degraded");
  assert.equal((await run("new")).statusCode, 503);
  assert.equal((await run("same")).json().run_id, run_id);
  assert.equal((await run("other")).statusCode, 200);
  assert.equal((await call("GET", "/v1/outbox")).json().items[0].text, "kept");
  assert.equal((await call("POST", "/v1/outbox/ack", { run_id })).statusCode, 204);
  assert.equal((await call("GET", "/v1/runs")).json().items.length, 1);
  assert.equal(calls, 1);
});
