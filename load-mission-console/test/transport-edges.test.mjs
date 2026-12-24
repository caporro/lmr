import test from "node:test";
import assert from "node:assert/strict";
import { sha } from "../dist/load-mission-console/src/db.js";
import { fleetFixture, owner } from "./fake-fleet.mjs";

test("20 MiB is accepted as one complete LRP response, excess bytes leave the cache unchanged", async (t) => {
  const { fleet, rid, handlers } = await fleetFixture(t);
  const health = (n) => () => new Response('{"status":"idle"}'.padEnd(n));
  handlers["GET /health"] = health(20 * 1024 * 1024);
  assert.equal((await fleet.refresh(owner, rid)).online, true);
  handlers["GET /health"] = health(20 * 1024 * 1024 + 1);
  const failure = await fleet.refresh(owner, rid);
  assert.equal(failure.online, false);
  assert.match(failure.error, /size limit/);
  assert.equal(fleet.runner(owner, rid).snapshot.health.status, "idle");
});
test("a full thousand pages fails closed before an extra request or partial snapshot", async (t) => {
  const { fleet, rid, handlers } = await fleetFixture(t);
  let pages = 0;
  const row = { items: Array(100).fill({}) };
  handlers["GET /runs"] = () => {
    pages++;
    return row;
  };
  const status = await fleet.refresh(owner, rid);
  assert.equal(status.online, false);
  assert.match(status.error, /list exceeds/);
  assert.equal(pages, 1000);
  assert.deepEqual(fleet.runner(owner, rid).snapshot.runs, []);
});
test("128 empty attachments are each verified before a single ACK", async (t) => {
  const { fleet, rid, handlers } = await fleetFixture(t);
  const bytes = Buffer.alloc(0);
  const attachments = Array.from({ length: 128 }, (_, i) => ({
    id: "a" + i,
    name: "file" + i,
    size_bytes: 0,
    sha256: sha(bytes),
  }));
  const seen = [];
  handlers["GET /runs/many"] = () => ({ runner_id: "remote", run_id: "many", status: "failed", attachments });
  for (const a of attachments)
    handlers["GET /outbox/many/attachments/" + a.id] = () => {
      seen.push(a.id);
      return new Response(bytes);
    };
  handlers["POST /outbox/ack"] = () => {
    seen.push("ack");
    return {};
  };
  await assert.doesNotReject(fleet.collect(owner, rid, "many"));
  assert.deepEqual(seen, [...attachments.map((a) => a.id), "ack"]);
  assert.equal(fleet.attachment(owner, rid, "many", "a127").bytes.length, 0);
});
