// Manual fault injection only. A nonzero exit means the recovery invariant failed.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { join } from "node:path";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { Storage, sha } from "../../load-mission-console/dist/load-mission-console/src/db.js";
import { Operations } from "../../load-mission-console/dist/load-mission-console/src/operations.js";
import { fleetFixture, owner, rejected } from "../../load-mission-console/test/fake-fleet.mjs";

const mode = process.argv[2] ?? "missing";
assert.ok(["control", "missing", "corrupt", "existing"].includes(mode));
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
  const folder = join(db.root, owner, "outputs");
  const file = join(folder, attachment.sha256);
  let released = false;
  const corrupt = () => writeFileSync(file, Buffer.alloc(bytes.length, 0));
  handlers["GET /runs/run"] = () => result;
  handlers["GET /outbox/run/attachments/doc"] = () => (released ? rejected(404) : new Response(bytes));
  if (mode === "existing") {
    mkdirSync(folder, { recursive: true });
    corrupt();
  } else {
    handlers["POST /outbox/ack"] = () => rejected(500);
    await assert.rejects(fleet.collect(owner, rid, "run"), { status: 500 });
    assert.deepEqual(fleet.attachment(owner, rid, "run", "doc").bytes, bytes);
    assert.equal(db.one("SELECT acked FROM results").acked, 0);
  }
  db.sql.close();
  if (mode === "missing") unlinkSync(file);
  if (mode === "corrupt") corrupt();
  reopened = new Storage(db.root);
  const second = new Operations(reopened).fleet;
  handlers["POST /outbox/ack"] = () => {
    released = true;
    return {};
  };
  let refused = false;
  try {
    await second.collect(owner, rid, "run");
  } catch (e) {
    if (mode === "control") throw e;
    refused = true;
  }
  let readable = false;
  try {
    readable = second.attachment(owner, rid, "run", "doc").bytes.equals(bytes);
  } catch (e) {
    if (e.code !== "ENOENT" && e.status !== 404) throw e;
  }
  const acked = reopened.one("SELECT acked FROM results")?.acked ?? 0;
  console.log({ mode, refused, released, acked, readable });
  if (mode === "control") assert.ok(readable && released && acked);
  if (released) assert.equal((await handlers["GET /outbox/run/attachments/doc"]()).status, 404);
  assert.ok(readable || (!released && !acked), "ACK must not release the last readable copy");
} finally {
  reopened?.sql.close();
  cleanup?.();
  mock.restoreAll();
}
