import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha } from "../dist/load-mission-console/src/db.js";
import { fleetFixture, owner, user, url, rejected, draft } from "./fake-fleet.mjs";

test("refresh coalesces pages, detects malformed replies and keeps only the last trusted snapshot", async (t) => {
  const { fleet, rid, calls, handlers, info } = await fleetFixture(t);
  for (const invalid of ["xxx", "file:///tmp/x", url + "?q=1"])
    assert.throws(() => fleet.allowOrigin(invalid), { status: 422 });
  await assert.rejects(fleet.register({ ...user, admin: 0 }, url, "fixture", ""), { status: 403 });
  assert.equal(calls.length, 0);
  assert.equal(fleet.allowOrigin(url + "/").origin, url);
  await assert.rejects(fleet.register({ ...user, admin: 0 }, url, "fixture", ""), { status: 409 });
  const offsets = [];
  handlers["GET /runs"] = (q) => {
    assert.equal(q.get("limit"), "100");
    const start = Number(q.get("offset"));
    offsets.push(start);
    return {
      items: Array.from({ length: start === 0 ? 100 : 1 }, (_, i) => ({ run_id: "r" + (start + i) })),
    };
  };
  handlers["GET /usage/limits"] = () => rejected(500);
  const refresh = () => fleet.refresh(owner, rid, true);
  const results = await Promise.all([refresh(), refresh()]);
  assert.deepEqual(results, [
    { online: true, runner_id: rid },
    { online: true, runner_id: rid },
  ]);
  assert.deepEqual(offsets, [0, 100]);
  const snapshot = () => fleet.list(owner)[0].snapshot;
  assert.equal(snapshot().runs.length, 101);
  assert.equal(snapshot().limits.unavailable, true);
  assert.equal(fleet.list(owner)[0].secret, undefined);
  assert.throws(() => fleet.runner("outsider", rid), { status: 404 });
  for (const bad of [
    () => ({ items: Array(101).fill({}) }),
    () => ({ items: null }),
    () => new Response("{"),
    () => new Response(null),
    () => {
      throw Error("offline");
    },
  ]) {
    handlers["GET /runs"] = bad;
    assert.equal((await refresh()).online, false);
    assert.equal(snapshot().runs.at(-1).run_id, "r100");
  }
  for (const status of [499, 500]) {
    handlers["GET /runs/r100"] = () => rejected(status);
    if (status === 499) await assert.rejects(fleet.getRun(owner, rid, "r100"), { status });
    else assert.equal((await fleet.getRun(owner, rid, "r100")).offline, true);
  }
  handlers["GET /runs/unknown"] = () => rejected(500);
  await assert.rejects(fleet.getRun(owner, rid, "unknown"), { status: 500 });
  info.id = "elsewhere";
  await assert.rejects(fleet.register(user, url, "fixture", "renamed", rid), { status: 409 });
  assert.equal((await refresh()).online, false);
  info.protocolVersion = "2.0";
  await assert.rejects(fleet.register(user, url, "fixture", ""), { status: 422 });
});

test("board distinguishes queued, running, skipped, completed and waiting missions at the same instant", async (t) => {
  const { ops, fleet, rid, handlers } = await fleetFixture(t);
  const at = "2026-01-03T00:00:00.000Z";
  const mission = { mission_id: "job", enabled: true };
  let runs = [];
  handlers["GET /missions"] = () => ({ items: [{ id: "job" }] });
  handlers["GET /missions/job"] = () => mission;
  handlers["GET /runs"] = () => ({ items: runs });
  const check = async (status) => {
    assert.equal((await fleet.refresh(owner, rid)).online, true);
    assert.equal(ops.cards(owner)[0].status, status);
  };
  await check("Backlog");
  mission.enabled = false;
  await check("Sospese");
  runs = [{ mission_id: "job", run_id: "result", status: "running" }];
  await check("In esecuzione");
  mission.enabled = true;
  runs[0].status = "queued";
  await check("In coda");
  runs[0].status = "failed";
  await check("Da rivedere");
  mission.schedule = { at };
  runs[0] = { ...runs[0], status: "succeeded", finished_at: at };
  mission.last_skipped = { scheduled_at: at, through: at };
  await check("Concluse");
  mission.last_skipped.through = "2026-01-03T00:00:00.001Z";
  await check("Da rivedere");
  mission.next_due = at;
  await check("In attesa");
});

test("validate uses inclusive integer limits, options, types, capabilities and model-specific schema", async (t) => {
  const { missions, fleet, rid, handlers } = await fleetFixture(t);
  let revision = draft(missions);
  const schema = {
    size: { type: "integer", minimum: 1, maximum: 3, required: true },
    model: { type: "string", options: ["m"] },
    active: { type: "boolean" },
  };
  handlers["GET /parameters"] = (q) => ({
    parameters: q.get("model") === "m" ? schema : { size: schema.size },
  });
  const validate = () => fleet.validate(owner, "job", revision, rid);
  for (const parameters of [
    {},
    { size: 0 },
    { size: 4 },
    { size: 1.5 },
    { size: 1, unknown: true },
    { size: 2, model: "m", active: 1 },
    { size: 1, model: "other" },
  ]) {
    revision = missions.save(owner, "job", revision, { parameters }).revision;
    await assert.rejects(validate(), { status: 422 });
  }
  for (const size of [1, 3]) {
    revision = missions.save(owner, "job", revision, {
      parameters: { size, model: "m", active: false },
    }).revision;
    assert.equal((await validate()).valid, true);
  }
  handlers["GET /parameters"] = () => ({});
  await assert.rejects(validate(), { status: 502 });
  revision = missions.save(owner, "job", revision, { workspace: "persistent" }).revision;
  await assert.rejects(validate(), { status: 422 });
});

test("publish keeps uncertain bytes and method, checks receipts, and renegotiates after a conflict", async (t) => {
  const { missions, fleet, rid, handlers, db } = await fleetFixture(t);
  const revision = draft(missions);
  const publish = (rev, version, after) => fleet.publish(owner, "job", rid, rev, version, after);
  for (const args of [[], [revision, 1], [undefined, 1, 1]])
    await assert.rejects(publish(...args), { status: 422 });
  await assert.rejects(publish(revision - 1), { status: 409 });
  let observed = 0;
  handlers["GET /missions/job"] = () => {
    observed++;
    return observed === 1 ? rejected(404) : { version: 1 };
  };
  const sent = [];
  const row = () => db.one("SELECT * FROM publications WHERE version=1");
  const reply = { mission_id: "job", version: 1 };
  for (const [response, status, state] of [
    [rejected(500), 500, "pending"],
    [{ ...reply, version: 2 }, 502, "pending"],
    [rejected(409), 409, "rejected"],
  ]) {
    handlers["POST /missions"] = (_, body) => {
      sent.push(sha(body));
      return response;
    };
    await assert.rejects(publish(revision), { status });
    assert.equal(row().state, state);
    assert.equal(row().method, "POST");
  }
  assert.equal(observed, 1);
  handlers["PUT /missions/job"] = (_, body) => {
    sent.push(sha(body));
    return reply;
  };
  assert.deepEqual(await publish(undefined, 1), reply);
  assert.equal(row().state, "confirmed");
  assert.equal(row().method, "PUT");
  assert.deepEqual(sent, Array(4).fill(missions.version(owner, "job", 1).ziphash));
  await assert.rejects(publish(revision, undefined, 2), { status: 409 });
  assert.equal(missions.listVersions(owner, "job").length, 1);
});

test("a start request has one owner and a durable receipt across uncertain and rejected replies", async (t) => {
  const { fleet, rid, handlers, db } = await fleetFixture(t);
  const start = (id = "job") => fleet.start(owner, rid, id, "req");
  const row = () => db.one("SELECT state,receipt FROM starts WHERE request='req'");
  let count = 0;
  for (const [response, status, state] of [
    [rejected(500), 500, "pending"],
    [{}, 502, "pending"],
    [rejected(499), 499, "rejected"],
  ]) {
    handlers["POST /missions/job/run"] = () => {
      count++;
      return response;
    };
    await assert.rejects(start(), { status });
    assert.equal(row().state, state);
    assert.equal(row().receipt, null);
  }
  handlers["POST /missions/job/run"] = () => {
    count++;
    return { run_id: "one" };
  };
  assert.deepEqual(await start(), { run_id: "one" });
  assert.equal(row().state, "confirmed");
  assert.deepEqual(await start(), { run_id: "one" });
  await assert.rejects(start("other"), { status: 409 });
  assert.equal(count, 4);
});

test("collection rejects invalid identities and inventories before ACK, then coalesces verified downloads", async (t) => {
  const { fleet, rid, handlers, db } = await fleetFixture(t);
  const collect = () => fleet.collect(owner, rid, "run");
  const max = 8 * 1024 * 1024;
  const bytes = Buffer.alloc(max, 3);
  const a = { id: "blob", name: "result.bin", sha256: sha(bytes), size_bytes: max };
  const result = { runner_id: "remote", run_id: "run", status: "interrupted", attachments: [a] };
  let acks = 0,
    downloads = 0;
  handlers["POST /outbox/ack"] = () => {
    acks++;
    return new Response(null, { status: 204 });
  };
  handlers["GET /outbox/run/attachments/blob"] = () => {
    downloads++;
    return new Response(bytes);
  };
  assert.throws(() => fleet.attachment(owner, rid, "run", "blob"), { status: 404 });
  for (const patch of [
    { status: "running" },
    { runner_id: "other" },
    { run_id: "other" },
    { attachments: null },
    { attachments: Array(129).fill(a) },
    ...[-1, max + 1, 0.5].map((size_bytes) => ({ attachments: [{ ...a, size_bytes }] })),
    { attachments: [{ ...a, sha256: "bad" }] },
  ]) {
    handlers["GET /runs/run"] = () => ({ ...result, ...patch });
    await assert.rejects(collect(), { status: patch.status ? 409 : 502 });
  }
  assert.equal(downloads, 0);
  assert.equal(acks, 0);
  assert.equal(db.one("SELECT * FROM results"), undefined);
  handlers["GET /runs/run"] = () => result;
  handlers["GET /outbox/run/attachments/blob"] = () => new Response(Buffer.alloc(max, 4));
  await assert.rejects(collect(), { status: 502 });
  assert.equal(acks, 0);
  handlers["GET /outbox/run/attachments/blob"] = () => {
    downloads++;
    return new Response(bytes);
  };
  for (const saved of await Promise.all([collect(), collect()])) assert.equal(saved.acked, true);
  assert.equal(fleet.attachment(owner, rid, "run", "blob").bytes.equals(bytes), true);
  assert.throws(() => fleet.attachment(owner, rid, "run", "other"), { status: 404 });
  assert.equal((await collect()).collected, true);
  assert.equal(downloads, 1);
  assert.equal(acks, 1);
});

test("freezing the same revision twice archives once and a concurrent edit aborts a new freeze", async (t) => {
  const { missions: m } = await fleetFixture(t);
  const rev = draft(m);
  const freeze = (after) => m.freeze(owner, "job", rev, after);
  const [a, b] = await Promise.all([freeze(), freeze()]);
  assert.deepEqual(a, b);
  assert.equal(a.version, 1);
  assert.equal(m.preview(owner, "job", 1).manifest.version, 2);
  assert.equal((await freeze(1)).version, 2);
  const pending = freeze(2);
  m.save(owner, "job", rev, { title: "Changed" });
  await assert.rejects(pending, { status: 409 });
  assert.equal(m.listVersions(owner, "job").length, 2);
  assert.equal(sha(readFileSync(m.archive(owner, a.ziphash))), a.ziphash);
});
