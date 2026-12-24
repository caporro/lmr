import test from "node:test";
import assert from "node:assert/strict";
import { fleetFixture, owner, draft, rejected } from "./fake-fleet.mjs";
import { sha } from "../dist/load-mission-console/src/db.js";

test("the snapshot counts active and waiting runs separately and refreshes after a conflict only", async (t) => {
  const { fleet, missions, ops, rid, calls, handlers } = await fleetFixture(t);
  const revision = draft(missions);
  handlers["GET /missions"] = () => ({ items: [{ id: "job" }] });
  handlers["GET /missions/job"] = () => ({ mission_id: "job", version: 1, enabled: true });
  handlers["GET /runs"] = () => ({
    items: ["running", "queued", "queued", "failed", "succeeded"].map((status, i) => ({
      mission_id: "job",
      run_id: "run" + i,
      status,
    })),
  });
  await fleet.refresh(owner, rid);
  assert.equal(ops.runnerView(owner, rid).active, 1);
  assert.equal(ops.cards(owner)[0].queued, 2);
  handlers["GET /runs/run0"] = () => rejected(500);
  let cached;
  await assert.doesNotReject(async () => {
    cached = await fleet.getRun(owner, rid, "run0");
  });
  assert.equal(cached.offline, true);
  for (const status of [500, 409]) {
    calls.length = 0;
    handlers["PUT /missions/job"] = () => rejected(status);
    await assert.rejects(fleet.publish(owner, "job", rid, revision), { status });
    assert.equal(calls.filter((s) => s === "GET /info").length, status === 409 ? 1 : 0);
  }
  // An explicit rejection triggers fresh validation before the next write.
  calls.length = 0;
  handlers["GET /parameters"] = () => ({ parameters: { model: { type: "string", required: true } } });
  await assert.rejects(fleet.publish(owner, "job", rid, revision), { status: 422 });
  assert.deepEqual(calls, ["GET /parameters"]);
});
test("an initially missing publication can retry an uncertain create without a second lookup", async (t) => {
  const { fleet, missions, rid, handlers, calls } = await fleetFixture(t);
  const revision = draft(missions);
  handlers["GET /missions/job"] = () => rejected(404);
  handlers["POST /missions"] = () => rejected(500);
  await assert.rejects(fleet.publish(owner, "job", rid, revision), { status: 500 });
  handlers["POST /missions"] = () => ({ mission_id: "job", version: 1 });
  await assert.doesNotReject(fleet.publish(owner, "job", rid, revision));
  // Once during the initial validation and once in the post-success refresh.
  assert.equal(calls.filter((k) => k === "GET /parameters").length, 2);
  assert.equal(calls.filter((k) => k === "GET /missions/job").length, 1);
  assert.equal(calls.filter((k) => k === "POST /missions").length, 2);
});
test("cumulative attachment size includes both valid pieces at the exact limit", async (t) => {
  const { fleet, rid, handlers } = await fleetFixture(t);
  const bytes = Buffer.alloc(4 * 1024 * 1024, 65);
  const attachments = ["a", "b"].map((id) => ({
    id,
    name: id,
    sha256: sha(bytes),
    size_bytes: bytes.length,
  }));
  const result = { runner_id: "remote", run_id: "pair", status: "succeeded", attachments };
  handlers["GET /runs/pair"] = () => result;
  for (const { id } of attachments)
    handlers["GET /outbox/pair/attachments/" + id] = () => new Response(bytes);
  handlers["POST /outbox/ack"] = () => ({});
  await assert.doesNotReject(fleet.collect(owner, rid, "pair"));
  for (const { id } of attachments)
    assert.equal(fleet.attachment(owner, rid, "pair", id).bytes.length, bytes.length);
});
