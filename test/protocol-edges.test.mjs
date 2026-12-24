import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../dist/store.js";
import { projectDirectory } from "../dist/execution.js";
import { unpack } from "../dist/bundle.js";
import { digest } from "../dist/contract.js";
import { archive } from "./helpers.mjs";

function local(t) {
  const root = mkdtempSync(join(tmpdir(), "lrp-time-"));
  const db = new Store(root, "fixture");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db };
}
test("a repeated publish returns the installed receipt and records exact deadlines", async (t) => {
  const now = Date.parse("2032-01-03T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const { db, root } = local(t);
  await assert.doesNotReject(async () => assert.equal(await projectDirectory(root), root));
  const at = new Date(now).toISOString();
  const zip = archive(1, { schedule: { at } });
  const { manifest } = await unpack(zip);
  const put = () => db.publish(manifest, zip, digest(zip), true);
  const original = put();
  assert.equal(db.mission("triage").last_skipped?.reason, "deadline_passed");
  assert.doesNotThrow(() => assert.deepEqual(put(), { installed: false, receipt: original.receipt }));
  const cron = archive(1, { mission_id: "periodic", schedule: { cron: "* * * * *", timezone: "UTC" } });
  db.publish((await unpack(cron)).manifest, cron, digest(cron), true);
  const first = db.tick(now + 60000, 1);
  assert.equal(first.length, 1);
  assert.equal(db.mission("periodic").last_skipped?.reason, undefined);
  db.finish(first[0].run_id, { status: "succeeded", attachments: [] });
  const after = db.tick(now + 180000, 1);
  assert.equal(after.length, 1);
  assert.equal(db.mission("periodic").last_skipped?.reason, "runner_offline");
});

test("message limits count Unicode code points and aborts suppress all further sends", async (t) => {
  const { db } = local(t);
  const controller = new AbortController();
  const sent = [];
  const tool = db.telegram.tool(
    { channels: { local: { token: "fixture", destinations: { desk: { chat_id: "1" } } } } },
    {},
    async (_, text) => sent.push(text),
    controller.signal,
  );
  const max = "🚀".repeat(4096);
  const send = (text) => tool.send("desk", text, new AbortController().signal);
  await assert.doesNotReject(send(max));
  for (const text of [max + "X", "  "]) await assert.rejects(send(text), { code: "invalid_message" });
  controller.abort();
  await assert.rejects(send("hello"), { name: "AbortError" });
  assert.deepEqual(tool.destinations(), []);
  assert.deepEqual(sent, [max]);
});
