// Manual fault injection only. A nonzero exit means the recovery invariant failed.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { Storage, sha } from "../../load-mission-console/dist/load-mission-console/src/db.js";
import { Operations } from "../../load-mission-console/dist/load-mission-console/src/operations.js";
import { fleetFixture, owner, rejected } from "../../load-mission-console/test/fake-fleet.mjs";

let cleanup, reopened;
try {
  const { db, fleet, rid, handlers } = await fleetFixture({
    mock,
    after: (fn) => {
      cleanup = fn;
    },
  });
  const bytes = Buffer.from("synthetic report");
  const attachment = { id: "doc", name: "result.txt", size_bytes: bytes.length, sha256: sha(bytes) };
  const result = { runner_id: "remote", run_id: "run", status: "succeeded", attachments: [attachment] };
  handlers["GET /runs/run"] = () => result;
  handlers["GET /outbox/run/attachments/doc"] = () => new Response(bytes);
  handlers["POST /outbox/ack"] = () => rejected(500);
  await assert.rejects(fleet.collect(owner, rid, "run"), { status: 500 });
  assert.deepEqual(fleet.attachment(owner, rid, "run", "doc").bytes, bytes);
  assert.equal(db.one("SELECT acked FROM results").acked, 0);
  db.sql.close();
  unlinkSync(join(db.root, owner, "outputs", attachment.sha256));
  reopened = new Storage(db.root);
  const second = new Operations(reopened).fleet;
  let released = false;
  handlers["POST /outbox/ack"] = () => {
    released = true;
    return {};
  };
  await second.collect(owner, rid, "run").catch(() => {});
  let readable = false;
  try {
    readable = second.attachment(owner, rid, "run", "doc").bytes.equals(bytes);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const { acked } = reopened.one("SELECT acked FROM results");
  console.log({ released, acked, readable });
  assert.ok(readable || (!released && !acked), "ACK must not release the last readable copy");
} finally {
  reopened?.sql.close();
  cleanup?.();
  mock.restoreAll();
}
