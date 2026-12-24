import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "../../dist/server.js";
import { Storage } from "../dist/load-mission-console/src/db.js";
import { Operations } from "../dist/load-mission-console/src/operations.js";

test("lost publish/start responses, corrupted attachment and lost ACK survive reopening", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lmc-recovery-")),
    secret = "local-fixture";
  const harness = {
    describe: () => ({
      harness: { type: "local", version: "1" },
      runUsage: false,
      accountLimits: false,
    }),
    inspect: async () => ({ parameters: {} }),
    validate: async () => {},
    health: async () => "ready",
    run: async (_bundle, dir) => {
      writeFileSync(join(dir, "output", "result.txt"), "CORRETTO");
      return { status: "succeeded", text: "OK" };
    },
  };
  const runner = server({
    token: secret,
    runnerId: "recovery-fixture",
    name: "Recovery",
    harness,
    max: 1,
    dataDir: join(root, "runner"),
  });
  const faults = new Set(["publish", "start", "attachment", "ack"]);
  let sent = [];
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = Buffer.concat(chunks),
      url = req.url,
      method = req.method;
    const response = await runner.inject({
      url,
      method,
      headers: req.headers,
      ...(body.length ? { payload: body } : {}),
    });
    if (method === "POST" && url === "/v1/missions") {
      sent.push(body);
      if (faults.delete("publish")) return res.destroy();
    }
    if (method === "POST" && url.endsWith("/run") && faults.delete("start"))
      return res.destroy();
    if (method === "POST" && url.endsWith("/ack") && faults.delete("ack"))
      return res.destroy();
    if (url.includes("/attachments/") && faults.delete("attachment")) {
      res.writeHead(200);
      return res.end("SCORRETTO");
    }
    res.writeHead(response.statusCode, response.headers);
    res.end(response.rawPayload);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const dir = join(root, "console"),
    u = { id: "test", name: "QA", admin: 1 };
  let db = new Storage(dir),
    ops = new Operations(db);
  db.run("INSERT INTO users VALUES(?,?,?,?)", u.id, u.name, "unused", 1);
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise((done) => proxy.close(done));
    await runner.close();
    db.sql.close();
    rmSync(root, { recursive: true, force: true });
  });
  const reopen = () => {
    db.sql.close();
    db = new Storage(dir);
    ops = new Operations(db);
  };
  const { runner_id: rid } = await ops.fleet.register(
    u,
    "http://127.0.0.1:" + proxy.address().port,
    secret,
    "Fixture",
  );
  const mid = "recovery";
  let { revision } = ops.missions.create(
    u.id,
    "Recupero",
    "Test degli invii incerti",
    mid,
  );
  for (const p of ["mission.md", "agent.md"])
    ({ revision } = ops.missions.save(
      u.id,
      mid,
      revision,
      {},
      { path: p, bytes: Buffer.from("fixture") },
    ));
  await assert.rejects(
    () => ops.fleet.publish(u.id, mid, rid, revision),
    /runner is unreachable/,
  );
  assert.equal(db.one("SELECT state FROM publications").state, "pending");
  reopen();
  await ops.fleet.publish(u.id, mid, rid, undefined, 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(db.one("SELECT state FROM publications").state, "confirmed");
  assert.equal(ops.missions.preview(u.id, mid).manifest.version, 1);
  await assert.rejects(
    () => ops.fleet.start(u.id, rid, mid, "stable-request"),
    /runner is unreachable/,
  );
  reopen();
  const receipt = await ops.fleet.start(u.id, rid, mid, "stable-request");
  const remote = async (path) =>
    (
      await runner.inject({
        url: path,
        headers: { authorization: "Bearer " + secret },
      })
    ).json();
  const until = performance.now() + 15000;
  let completed;
  do {
    completed = await remote("/v1/runs/" + receipt.run_id);
    if (completed.status !== "running") break;
    await delay(20);
  } while (performance.now() < until);
  assert.equal(completed.status, "succeeded");
  assert.deepEqual((await remote("/v1/runs")).items.map(r => r.run_id), [receipt.run_id]);
  assert.equal((await remote("/v1/outbox")).items.length, 1);
  const run = receipt.run_id;
  await assert.rejects(
    () => ops.fleet.collect(u.id, rid, run),
    /Attachment verification failed/,
  );
  assert.equal(db.one("SELECT * FROM results"), undefined);
  assert.equal((await remote("/v1/outbox")).items.length, 1);
  await assert.rejects(
    () => ops.fleet.collect(u.id, rid, run),
    /runner is unreachable/,
  );
  assert.equal(db.one("SELECT acked FROM results").acked, 0);
  assert.equal((await remote("/v1/outbox")).items.length, 0);
  reopen();
  const done = await ops.fleet.collect(u.id, rid, run);
  assert.ok(done.acked);
  assert.equal(done.attachments.length, 1);
  assert.equal(
    ops.fleet
      .attachment(u.id, rid, run, done.attachments[0].id)
      .bytes.toString(),
    "CORRETTO",
  );
  assert.ok(
    !readFileSync(join(dir, "console.sqlite")).includes(Buffer.from(secret)),
  );
});
