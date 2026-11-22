import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "../dist/server.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { Store } from "../dist/store.js";
import { unpack } from "../dist/bundle.js";
import { digest, nextDue } from "../dist/contract.js";
import { archive } from "./helpers.mjs";

test("public contract, local execution with a simulated agy process", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-test-"));
  const config = {
    dataDir: dir,
    runnerId: "fixture",
    name: "Fixture",
    token: "api-pass",
    max: 1,
    harness: new Antigravity(
      fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url)),
    ),
  };
  let app = server(config);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method, url, body) => {
    const res = await app.inject({
      method,
      url,
      headers: {
        authorization: "Bearer api-pass",
        ...(body
          ? {
              "content-type": Buffer.isBuffer(body)
                ? "application/zip"
                : "application/json",
            }
          : {}),
      },
      payload: body,
    });
    return {
      code: res.statusCode,
      body: res.headers["content-type"]?.includes("json")
        ? res.json()
        : res.body,
    };
  };
  assert.equal((await app.inject("/v1/runs")).statusCode, 401);
  const info = (await call("GET", "/v1/info")).body;
  assert.equal(info.harness.type, "antigravity");
  assert.equal(info.protocolVersion, "1.0");
  assert.equal((await call("GET", "/v1/health")).body.status, "idle");
  assert.equal(info.capabilities.accountLimits, true);
  assert.equal((await app.inject("/v1/usage/limits")).statusCode, 401);
  const quotas = await call("GET", "/v1/usage/limits");
  assert.equal(quotas.code, 200);
  const observed_at = quotas.body.limits[0].observed_at;
  assert.equal(new Date(observed_at).toISOString(), observed_at);
  assert.deepEqual(quotas.body.limits, [
    { provider: "google", scope_id: "fixture:Gemini Models", group: "Gemini Models", observed_at, windows: [
      { id: "gemini-weekly", duration_minutes: 10080, remaining_percent: 62.5, resets_at: "2026-12-01T10:00:00Z" },
      { id: "gemini-5h", duration_minutes: 300, remaining_percent: 0 },
    ] },
    { provider: "google", scope_id: "fixture:Claude and GPT models", group: "Claude and GPT models", observed_at,
      windows: [{ id: "third-party" }] },
  ]);
  assert.deepEqual((await call("GET", "/v1/usage/limits")).body, quotas.body);
  const { model } = (await call("GET", "/v1/parameters")).body.parameters;
  assert.deepEqual(model.options, ["gemini-pro", "gemini-flash-low"]);
  assert.equal(model.default, "gemini-pro");
  for (const format_version of ["0.1", undefined, 1]) {
    const rejected = await call("POST", "/v1/missions", archive(1, { format_version }));
    assert.equal(rejected.code, 422);
    assert.equal(rejected.body.error.code, "invalid_package");
    assert.match(rejected.body.error.message, /format_version/);
  }
  assert.equal((await call("GET", "/v1/missions/triage")).code, 404);
  const first = archive(1);
  const second = archive(2);
  assert.equal((await call("POST", "/v1/missions", first)).code, 201);
  assert.equal((await call("POST", "/v1/missions", first)).code, 200);
  const rejectedUpdate = await call(
    "PUT", "/v1/missions/triage", archive(2, { format_version: "0.1" }),
  );
  assert.equal(rejectedUpdate.code, 422);
  assert.equal(rejectedUpdate.body.error.code, "invalid_package");
  const installed = (await call("GET", "/v1/missions/triage")).body;
  assert.equal(installed.format_version, "1.0");
  assert.equal(installed.version, 1);
  assert.equal(
    (
      await call(
        "PUT",
        "/v1/missions/triage",
        archive(1, { title: "Different" }),
      )
    ).code,
    409,
  );
  assert.equal(
    (
      await call(
        "PUT",
        "/v1/missions/triage",
        archive(2, { parameters: { model: "missing" } }),
      )
    ).code,
    422,
  );
  const run = (
    await call("POST", "/v1/missions/triage/run", { request_id: "manual1" })
  ).body;
  assert.equal(run.disposition, "started");
  assert.equal(
    (await call("GET", "/v1/missions/triage/requests/manual1")).body.run_id,
    run.run_id,
  );
  assert.equal(
    (await call("GET", "/v1/missions/triage/requests/not-sent")).code,
    404,
  );
  assert.equal((await call("PUT", "/v1/missions/triage", second)).code, 200);
  assert.equal((await call("GET", "/v1/missions/triage")).body.format_version, "1.0");
  assert.equal(
    (await call("POST", "/v1/missions/triage/run", { request_id: "manual2" }))
      .body.disposition,
    "already_running",
  );
  assert.equal((await call("PUT", "/v1/missions/triage", first)).code, 409);
  let result;
  for (let i = 0; i < 150; i++) {
    result = (await call("GET", "/v1/runs/" + run.run_id)).body;
    if (result.status !== "running") break;
    await delay(25);
  }
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.mission_version, 1);
  assert.deepEqual(result.data, { rows: 1 });
  assert.equal(result.usage.items[0].total_tokens, 13);
  assert.equal(result.attachments[0].sha256, digest(Buffer.from("A,B\n1,2\n")));
  assert.equal(
    (await call("GET", result.attachments[0].download_path)).body,
    "A,B\n1,2\n",
  );
  await app.close();
  app = server(config);
  assert.equal(
    (await call("POST", "/v1/missions/triage/run", { request_id: "manual1" }))
      .body.run_id,
    run.run_id,
  );
  assert.equal(
    (await call("PATCH", "/v1/missions/triage", { enabled: false })).code,
    200,
  );
  assert.equal(
    (
      await call("PATCH", "/v1/missions/triage", {
        schedule: { cron: "@annually", timezone: "Europe/Rome" },
      })
    ).code,
    422,
  );
  assert.equal(
    (await call("POST", "/v1/missions/triage/run", { request_id: "suspended" }))
      .code,
    409,
  );
  assert.equal((await call("DELETE", "/v1/missions/triage")).code, 204);
  assert.equal((await call("POST", "/v1/missions", second)).code, 409);
  assert.equal((await call("GET", "/v1/outbox")).body.items.length, 1);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await call("POST", "/v1/outbox/ack", { run_id: run.run_id })).code,
      204,
    );
  assert.deepEqual((await call("GET", "/v1/outbox")).body.items, []);
  assert.equal(
    (await call("GET", result.attachments[0].download_path)).code,
    404,
  );
});

test("AGY_MODELS filters both discovery and publication without filtering account quotas", async (t) => {
  const original = process.env.AGY_MODELS;
  t.after(() => {
    if (original === undefined) delete process.env.AGY_MODELS;
    else process.env.AGY_MODELS = original;
  });
  process.env.AGY_MODELS = " missing, gemini-pro,gemini-pro ";
  const adapter = new Antigravity(fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url)));
  const model = (await adapter.inspect()).parameters.model;
  assert.deepEqual(model.options, ["gemini-pro"]);
  assert.equal(model.default, "gemini-pro");
  await adapter.validate({ model: "gemini-pro" });
  await assert.rejects(adapter.validate({ model: "gemini-flash-low" }), { code: "unknown_model" });
  assert.equal((await adapter.limits("fixture")).limits.length, 2);
});

test("failed concurrent quota reads are sanitized and can be retried immediately", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-quota-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "agy.mjs");
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("private upstream diagnostic");\n', { mode: 0o700 });
  const adapter = new Antigravity(cli);
  const results = await Promise.allSettled([adapter.limits("fixture"), adapter.limits("fixture")]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.status, 503);
    assert.equal(result.reason.code, "limits_unavailable");
    assert.doesNotMatch(result.reason.message, /private upstream diagnostic/);
  }
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log(JSON.stringify({status:"SUCCESS",command:{name:"usage",data:{groups:[]}}}));\n');
  assert.deepEqual(await adapter.limits("fixture"), { limits: [] });
});

test("validates the immutable inventory, entrypoints and cron", async () => {
  assert.equal((await unpack(archive())).manifest.version, 1);
  await assert.rejects(unpack(archive(1, { files: [] })), /inventory/);
  await assert.rejects(unpack(archive(1, { agent: "missing.md" })), /Missing/);
  await assert.rejects(
    unpack(archive(1, { schedule: { cron: "42 *", timezone: "Europe/Rome" } })),
    /cron/,
  );
  assert.equal(
    nextDue(
      { cron: "0 9 15 * *", timezone: "Europe/Rome" },
      new Date("2026-11-16T12:00:00Z"),
    ),
    Date.parse("2026-12-15T08:00:00Z"),
  );
});

test("persistent scheduling skips downtime and overlap and preserves running-version identity", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-cal-"));
  let db = new Store(dir, "cal");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => new Store(dir, "cal"), /owns/);
  const bytes = archive(1, {
    schedule: { cron: "* * * * *", timezone: "Europe/Rome" },
  });
  const { manifest } = await unpack(bytes);
  db.publish(manifest, bytes, digest(bytes), true);
  const when = Math.floor(Date.now() / 60000) * 60000 - 4 * 60000;
  const clock = new DatabaseSync(join(dir, "runner.sqlite"));
  clock.prepare("UPDATE missions SET due=?").run(when);
  clock.close();
  const [scheduled] = db.tick(when, 1);
  assert.equal(db.tick(when + 60000, 1).length, 0);
  assert.equal(db.mission("triage").last_skipped.reason, "already_running");
  db.close();
  const sql = new DatabaseSync(join(dir, "runner.sqlite"));
  sql.prepare("UPDATE missions SET due=?").run(when + 120000);
  sql.close();
  db = new Store(dir, "cal");
  assert.equal(db.run(scheduled.run_id).status, "interrupted");
  assert.equal(db.mission("triage").last_skipped.reason, "runner_offline");
  assert.deepEqual(db.tick(Date.now(), 1), []);
  assert.equal(db.runs(true, 10, 0).length, 1);
});

test("restart suspends unsupported installed packages until a v1 replacement is published", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-format-"));
  let db = new Store(dir, "fixture");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const schedule = { cron: "* * * * *", timezone: "UTC" };
  const bytes = archive(1, { schedule });
  const { manifest } = await unpack(bytes);
  db.publish(manifest, bytes, digest(bytes), true);
  const prior = db.manual("triage", "before-upgrade", 1);
  db.finish(prior.run_id, { status: "succeeded", attachments: [] });
  db.close();

  const oldPackage = archive(1, { schedule, format_version: "0.1" });
  const sql = new DatabaseSync(join(dir, "runner.sqlite"));
  sql.prepare("UPDATE missions SET manifest=?, zip=?, hash=?, due=? WHERE id=?").run(
    JSON.stringify({ ...manifest, format_version: "0.1" }),
    oldPackage, digest(oldPackage), Date.now(), "triage",
  );
  sql.close();

  db = new Store(dir, "fixture");
  assert.equal(db.mission("triage").enabled, false);
  assert.equal(db.mission("triage").next_due, null);
  assert.deepEqual(db.tick(Date.now() + 60_000, 1), []);
  assert.throws(() => db.manual("triage", "after-upgrade", 1), { code: "suspended" });
  assert.throws(() => db.change("triage", { enabled: true }), { code: "unsupported_format" });
  assert.deepEqual(db.runs(true, 10, 0).map(r => r.run_id), [prior.run_id]);

  const replacement = archive(2, { schedule });
  db.publish((await unpack(replacement)).manifest, replacement, digest(replacement), false);
  assert.equal(db.mission("triage").enabled, true);
  assert.equal(db.manual("triage", "after-republish", 1).disposition, "started");
});

test("waking a live scheduler after a monthly occurrence skips it until the next month", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-wake-"));
  const db = new Store(dir, "wake");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bytes = archive(1, {
    schedule: { cron: "0 9 15 * *", timezone: "Europe/Rome" },
  });
  db.publish((await unpack(bytes)).manifest, bytes, digest(bytes), true);
  const clock = new DatabaseSync(join(dir, "runner.sqlite"));
  clock
    .prepare("UPDATE missions SET due=?")
    .run(Date.parse("2026-11-15T08:00:00Z"));
  clock.close();
  assert.deepEqual(db.tick(Date.parse("2026-11-16T10:30:00Z"), 1), []);
  assert.equal(db.mission("triage").next_due, "2026-12-15T08:00:00.000Z");
  assert.equal(db.mission("triage").last_skipped.reason, "runner_offline");
  const run = db.manual("triage", "on-wake", 1);
  db.finish(run.run_id, {
    status: "failed",
    error: "Incomplete input",
    attachments: [
      {
        name: "partial.txt",
        mime_type: "text/plain",
        bytes: Buffer.from("abc"),
      },
    ],
  });
  const result = db.runs(true, 10, 0)[0];
  assert.equal(result.status, "failed");
  assert.equal(
    db.artifact(run.run_id, result.attachments[0].id).bytes.toString(),
    "abc",
  );
  assert.equal(db.mission("triage").next_due, "2026-12-15T08:00:00.000Z");
  db.ack(run.run_id);
  assert.deepEqual(db.runs(true, 10, 0), []);
});
