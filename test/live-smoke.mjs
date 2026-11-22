// Explicit local smoke test. Requires an authenticated agy profile and consumes one run.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { server } from "../dist/server.js";
import { Antigravity } from "../dist/adapters/antigravity.js";

const model = process.argv[2];
if (!model) throw new Error("Pass an explicit model for this live test");
const dir = mkdtempSync(join(tmpdir(), "lrp-smoke-")),
  token = randomUUID();
let app;
try {
  execFileSync(process.execPath, [
    "examples/make-mission.mjs",
    model,
    join(dir, "mission.zip"),
  ]);
  app = server({
    dataDir: dir,
    name: "Smoke",
    runnerId: "smoke",
    max: 1,
    token,
    harness: new Antigravity(),
  });
  const headers = { authorization: "Bearer " + token };
  const pub = await app.inject({
    method: "POST",
    url: "/v1/missions",
    headers: { ...headers, "content-type": "application/zip" },
    payload: readFileSync(join(dir, "mission.zip")),
  });
  assert.equal(pub.statusCode, 201, pub.body);
  const run = await app.inject({
    method: "POST",
    url: "/v1/missions/example/run",
    headers,
    payload: { request_id: "smoke" },
  });
  assert.equal(run.statusCode, 202, run.body);
  const stop = Date.now() + 145000;
  let result;
  do {
    await delay(500);
    result = (
      await app.inject({ url: "/v1/runs/" + run.json().run_id, headers })
    ).json();
  } while (result.status === "running" && Date.now() < stop);
  assert.equal(result.status, "succeeded", result.error);
  assert.match(result.text, /LRP_OK/);
  const file = result.attachments.find((f) => f.name === "receipt.txt");
  assert.ok(file, "Missing receipt attachment");
  const body = (await app.inject({ url: file.download_path, headers })).body;
  assert.equal(body.trim(), "LRP_OK");
  const ack = await app.inject({
    url: "/v1/outbox/ack",
    method: "POST",
    headers,
    payload: { run_id: result.run_id },
  });
  assert.equal(ack.statusCode, 204);
  console.log(
    JSON.stringify({
      status: result.status,
      model,
      receipt: file.sha256,
      usage: result.usage ?? null,
      ack: ack.statusCode,
    }),
  );
} finally {
  if (app) await app.close();
  rmSync(dir, { recursive: true, force: true });
}
