import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../dist/store.js";
import { execute } from "../dist/execution.js";
import { unpack } from "../dist/bundle.js";
import { digest } from "../dist/contract.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { server } from "../dist/server.js";
import { archive } from "./helpers.mjs";

const fixture = fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url));
test("the runner selects Antigravity sandbox policy for every run", async t => {
  for (const mode of ["container", "antigravity"]) {
    const harness = new Antigravity(fixture, mode);
    assert.equal(harness.describe().harness.sandbox, mode);
    const zip = archive(1, {}, { "expected-mode.txt": mode });
    const result = await execute(harness, zip, new AbortController().signal, temporary(t));
    assert.equal(result.status, "succeeded", result.error);
    await assert.rejects(harness.validate({ model: "gemini-flash-low", sandbox: "container" }));
  }
  await assert.rejects(unpack(archive(1, { env: { AGY_SANDBOX_MODE: "container" } })));
});

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "lrp-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("immediate publish reserves one run, rolls back when busy, and reconciles receipts across restarts", async (t) => {
  const dir = temporary(t);
  const gate = Promise.withResolvers();
  const harness = new Antigravity(fixture);
  const executeRun = harness.run.bind(harness);
  harness.run = async (...args) => {
    await gate.promise;
    return executeRun(...args);
  };
  const config = {
    token: "qa",
    dataDir: dir,
    name: "qa",
    runnerId: "qa",
    max: 1,
    harness,
  };
  let app = server(config);
  t.after(async () => {
    gate.resolve();
    await app.close();
  });
  const headers = { authorization: "Bearer qa" };
  const pub = (zip, url = "/v1/missions", method = "POST") =>
    app.inject({
      url,
      method,
      headers: { ...headers, "content-type": "application/zip" },
      payload: zip,
    });
  const first = archive(1, {
    schedule: { immediate: true },
    workspace: "persistent",
  });
  const second = archive(2, {
    schedule: { immediate: true },
    workspace: "persistent",
  });
  const responses = await Promise.all([pub(first), pub(first)]);
  assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 201]);
  const receipt = responses[0].json();
  assert.ok(receipt.run_id);
  assert.deepEqual(responses[1].json(), receipt);
  assert.equal(
    (await pub(second, "/v1/missions/triage", "PUT")).statusCode,
    409,
  );
  assert.equal(
    (
      await pub(
        archive(1, { mission_id: "other", schedule: { immediate: true } }),
      )
    ).statusCode,
    409,
  );
  assert.equal(
    (await app.inject({ url: "/v1/missions/other", headers })).statusCode,
    404,
  );
  gate.resolve();
  const firstRun = await finish(receipt.run_id);
  assert.equal(firstRun.mission_version, 1);
  const update = await pub(second, "/v1/missions/triage", "PUT");
  assert.equal(update.statusCode, 200);
  const next = update.json().run_id;
  assert.notEqual(next, receipt.run_id);
  await finish(next);
  await app.close();
  app = server(config);
  assert.deepEqual(
    (await pub(second, "/v1/missions/triage", "PUT")).json(),
    update.json(),
  );
  assert.equal(
    (await app.inject({ url: "/v1/runs", headers })).json().items.length,
    2,
  );
  const info = (await app.inject({ url: "/v1/info", headers })).json();
  assert.deepEqual(info.capabilities.startModes, [
    "manual",
    "cron",
    "at",
    "immediate",
    "api_trigger",
  ]);
  assert.deepEqual(info.capabilities.workspaceModes, [
    "temporary",
    "persistent",
  ]);
  async function finish(id) {
    for (let i = 0; i < 150; i++) {
      const r = (await app.inject({ url: "/v1/runs/" + id, headers })).json();
      if (r.status !== "running") {
        assert.equal(r.status, "succeeded", JSON.stringify(r));
        return r;
      }
      await delay(20);
    }
    assert.fail("Run did not finish");
  }
});
test("one-shot deadline is consumed once, including downtime, a concurrent manual run and late installation", async (t) => {
  const dir = temporary(t);
  let db = new Store(dir, "calendar");
  t.after(() => db.close());
  const due = Math.floor(Date.now() / 60000) * 60000 + 119990;
  const at = new Date(due).toISOString();
  async function publish(id, instant) {
    const bytes = archive(1, { mission_id: id, schedule: { at: instant } });
    const m = (await unpack(bytes)).manifest;
    db.publish(m, bytes, digest(bytes), true);
    return m;
  }
  await publish("date", at);
  assert.equal(db.mission("date").next_due, at);
  assert.deepEqual(db.tick(due - 1, 1), []);
  const [run] = db.tick(due + 12, 1); // first timer callback after a minute boundary
  assert.ok(run.run_id);
  assert.equal(db.mission("date").next_due, null);
  db.finish(run.run_id, { status: "succeeded", attachments: [] });
  db.change("date", { enabled: true });
  assert.deepEqual(db.tick(due + 10000, 1), []);
  const m = await publish("missed", new Date(0).toISOString());
  assert.equal(db.mission(m.mission_id).last_skipped.reason, "deadline_passed");
  await publish("overlap", at);
  db.manual("overlap", "manual", 1);
  assert.deepEqual(db.tick(due, 1), []);
  assert.equal(db.mission("overlap").last_skipped.reason, "already_running");
  await publish("offline", at);
  const clock = new DatabaseSync(join(dir, "runner.sqlite"));
  clock
    .prepare("UPDATE missions SET due=?,schedule=? WHERE id='offline'")
    .run(1, JSON.stringify({ at: new Date(1).toISOString() }));
  clock.close();
  db.close();
  db = new Store(dir, "calendar");
  assert.equal(db.mission("offline").next_due, null);
  assert.equal(db.mission("offline").last_skipped.reason, "runner_offline");
  await assert.rejects(
    unpack(archive(1, { schedule: { at: "2026-12-01T09:00:00" } })),
  );
  await assert.rejects(
    unpack(archive(1, { schedule: { at, immediate: true } })),
  );
});
test("persistent projects keep a SQLite cache and scripts while rebuilding the run inputs, scratch and deliverables", async (t) => {
  const root = temporary(t),
    projects = join(root, "missions");
  const seen = [];
  const run = async (mode, id = "JIRA", version = 1) => {
    const raw = archive(version, { mission_id: id, workspace: mode });
    return execute(
      {
        run: async (_bundle, wd) => {
          seen.push(wd);
          assert.deepEqual(readdirSync(join(wd, "output")), []);
          assert.deepEqual(readdirSync(join(wd, "tmp")), []);
          assert.equal(existsSync(join(wd, "result.json")), false);
          assert.equal(
            readFileSync(join(wd, "package/mission.md"), "utf8"),
            "Read the provided CSV.",
          );
          mkdirSync(join(wd, "data"), { recursive: true });
          mkdirSync(join(wd, "scripts"), { recursive: true });
          const db = new DatabaseSync(join(wd, "data/jira.sqlite"));
          db.exec(
            "CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY);INSERT INTO tickets DEFAULT VALUES",
          );
          const count = db.prepare("SELECT count(*) AS n FROM tickets").get().n;
          db.close();
          if (count === 1) writeFileSync(join(wd, "scripts/sync.py"), "# sync");
          assert.equal(
            readFileSync(join(wd, "scripts/sync.py"), "utf8"),
            "# sync",
          );
          writeFileSync(join(wd, "package/mission.md"), "edited");
          writeFileSync(join(wd, "tmp/intermediate"), "x");
          writeFileSync(join(wd, "output/report.csv"), String(count));
          writeFileSync(join(wd, "result.json"), JSON.stringify(count));
          return { status: "succeeded" };
        },
      },
      raw,
      new AbortController().signal,
      projects,
    );
  };
  assert.equal((await run("persistent")).data, 1);
  assert.equal((await run("persistent", "JIRA", 2)).data, 2);
  assert.equal(seen[0], seen[1]);
  assert.equal((await run("persistent", "jira")).data, 1);
  assert.equal((await run("temporary")).data, 1);
  assert.equal(existsSync(seen.at(-1)), false);
  assert.equal((await run("persistent", "JIRA", 3)).data, 3);
  const external = join(root, "outside");
  mkdirSync(external);
  symlinkSync(external, join(seen[0], ".agents"));
  const failed = await execute(
    new Antigravity(fixture),
    archive(4, { mission_id: "JIRA", workspace: "persistent" }),
    new AbortController().signal,
    projects,
  );
  assert.equal(failed.status, "failed");
  assert.deepEqual(readdirSync(external), []);
});
test("health separates login, service and inconclusive errors and recovers on the next probe", async (t) => {
  const dir = temporary(t);
  const script = join(dir, "agy");
  const app = server({
    token: "qa",
    dataDir: dir,
    name: "qa",
    runnerId: "qa",
    max: 1,
    harness: new Antigravity(script),
  });
  t.after(() => app.close());
  for (const [diagnostic, status] of [
    ["Error: Please sign in to view available models.", "login_required"],
    ["connection refused", "unavailable"],
    ["proxy authentication required", "unknown"],
    ["", "ready"],
  ]) {
    const body = diagnostic
      ? "echo '" + diagnostic + "' >&2\nexit 1"
      : "printf 'gemini-flash-low\\tFlash\\n'";
    writeFileSync(script, "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
    const r = await app.inject({
      url: "/v1/health",
      headers: { authorization: "Bearer qa" },
    });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), {
      status: status === "ready" ? "idle" : "degraded",
      harness: { type: "antigravity", status },
    });
  }
  assert.equal((await app.inject({ url: "/v1/health" })).statusCode, 401);
});
