import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { server } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { digest } from "../dist/contract.js";
import { runEnvironment, protectOutput } from "../dist/environment.js";
import { archive } from "./helpers.mjs";
import { unpack } from "../dist/bundle.js";

test("authenticated environment API, rotation, encrypted packages and run snapshots", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-env-"));
  const base = "base-fixture-token",
    rotated = "rotated-fixture-token",
    literal = "package-fixture-token";
  const config = {
    runnerId: "fixture",
    name: "fixture",
    max: 2,
    token: "bearer",
    dataDir: dir,
    environment: {
      key: randomBytes(32).toString("hex"),
      container: { TOKEN: base },
    },
    harness: new Antigravity(
      fileURLToPath(new URL("./fixture-agy.mjs", import.meta.url)),
    ),
  };
  let app = server(config);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (method, url, payload) =>
    app.inject({
      method,
      url,
      payload,
      headers: {
        authorization: "Bearer bearer",
        ...(Buffer.isBuffer(payload)
          ? { "content-type": "application/zip" }
          : {}),
      },
    });
  const endpoint = "/v1/environment/TOKEN";
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: endpoint,
        payload: { value: rotated },
      })
    ).statusCode,
    401,
  );
  assert.deepEqual((await call("GET", "/v1/environment")).json().items, [
    { name: "TOKEN", source: "container" },
  ]);
  assert.equal(
    (await call("PUT", "/v1/environment/LRP_TOKEN", { value: base }))
      .statusCode,
    422,
  );
  assert.equal(
    (
      await call("PUT", endpoint, { value: { unexpected: rotated } })
    ).body.includes(rotated),
    false,
  );
  assert.equal(
    (await call("PUT", "/v1/environment/ONLY_API", { value: "api-only" }))
      .statusCode,
    204,
  );
  const env = {
    JIRA_API_TOKEN: "$TOKEN",
    CREDENTIAL: literal,
    DOLLAR: "$$TOKEN",
    AUX: "$ONLY_API",
  };
  const zip = archive(
    1,
    { env },
    {
      "check.mjs": `
    import { createHash } from "node:crypto";
    import { writeFileSync } from "node:fs";
    if ("TOKEN" in process.env || "LRP_SECRETS_KEY" in process.env) process.exit(1);
    const keys = ["JIRA_API_TOKEN", "CREDENTIAL", "DOLLAR", "AUX"];
    const hashes = keys.map(k => createHash("sha256").update(process.env[k]).digest("hex"));
    writeFileSync("result.json", JSON.stringify(hashes));`,
    },
  );
  assert.equal((await call("POST", "/v1/missions", zip)).statusCode, 201);
  const mission = "/v1/missions/triage";
  for (const res of [
    await call("GET", mission),
    await call("PATCH", mission, { enabled: true }),
  ])
    assert.deepEqual(res.json().env, {
      JIRA_API_TOKEN: "$TOKEN",
      CREDENTIAL: null,
      DOLLAR: null,
      AUX: "$ONLY_API",
    });
  const sql = new DatabaseSync(join(dir, "runner.sqlite"), { readOnly: true });
  const row = sql.prepare("SELECT zip, manifest FROM missions").get();
  assert.ok(
    !Buffer.from(row.zip).equals(zip) &&
      !Buffer.from(row.zip).subarray(0, 2).equals(Buffer.from("PK")),
  );
  assert.ok(!row.manifest.includes(literal));
  sql.close();
  const start = async (id) => {
    const res = await call("POST", mission + "/run", { request_id: id });
    assert.equal(res.statusCode, 202, res.body);
    return res.json().run_id;
  };
  const check = async (id, expected) => {
    const deadline = performance.now() + 30000;
    let res;
    do {
      res = (await call("GET", "/v1/runs/" + id)).json();
      if (res.status !== "running") break;
      await delay(20);
    } while (performance.now() < deadline);
    assert.equal(res.status, "succeeded", res.error ?? "Run did not reach success");
    assert.deepEqual(
      res.data,
      [expected, literal, "$TOKEN", "api-only"].map((v) =>
        digest(Buffer.from(v)),
      ),
    );
  };
  const first = await start("before-rotation");
  assert.equal(
    (await call("PUT", endpoint, { value: rotated })).statusCode,
    204,
  );
  await check(first, base);
  await app.close();
  assert.throws(() =>
    server({
      ...config,
      environment: { key: randomBytes(32).toString("hex") },
    }),
  );
  app = server(config);
  assert.equal((await call("POST", "/v1/missions", zip)).statusCode, 200);
  await check(await start("after-restart"), rotated);
  assert.equal((await call("DELETE", endpoint)).statusCode, 204);
  await check(await start("fallback"), base);
  assert.equal(
    (await call("DELETE", "/v1/environment/ONLY_API")).statusCode,
    204,
  );
  const missing = await call("POST", mission + "/run", {
    request_id: "missing",
  });
  assert.equal(missing.statusCode, 409);
  assert.equal(missing.json().error.code, "missing_variable");
  const rejected = await call(
    "PUT",
    mission,
    archive(2, { env, schedule: { immediate: true } }),
  );
  assert.equal(rejected.statusCode, 409);
  assert.equal((await call("GET", mission)).json().version, 1);
});

test("binding grammar, reserved names and accidental output disclosure", async () => {
  assert.deepEqual(
    runEnvironment(
      { A: "$TOKEN", B: "$$TOKEN", C: "abc$123", D: "${TOKEN}", E: "$$" },
      { TOKEN: "$OTHER" },
    ),
    { A: "$OTHER", B: "$TOKEN", C: "abc$123", D: "${TOKEN}", E: "$" },
  );
  for (const env of [
    { PATH: "bad" },
    { A: "$LRP_TOKEN" },
    { A: "$LRP_SECRETS_KEY" },
    { A: 5 },
    { A: "NUL\0" },
  ])
    await assert.rejects(unpack(archive(1, { env })), {
      code: "invalid_package",
    });
  for (const result of [
    { text: "x-secret" },
    { data: { nested: ["x-secret"] } },
    { attachments: [{ name: "r.txt", bytes: Buffer.from("x-secret") }] },
  ]) {
    assert.equal(
      protectOutput(
        { status: "succeeded", attachments: [], ...result },
        { KEY: "x-secret" },
      ).status,
      "failed",
    );
  }
});

test("missing scheduled variables consume the occurrence and leave other missions runnable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lrp-env-cal-"));
  const db = new Store(dir, "test");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const due = Date.now() + 60000;
  for (const name of ["missing", "ok"]) {
    const zip = archive(1, {
      mission_id: name,
      schedule: { at: new Date(due).toISOString() },
      ...(name === "missing" ? { env: { JIRA: "$JIRA_TOKEN" } } : {}),
    });
    db.publish((await unpack(zip)).manifest, zip, digest(zip), true);
  }
  assert.equal(db.tick(due, 2).length, 1);
  assert.match(db.mission("missing").last_skipped.reason, /JIRA_TOKEN/);
  assert.equal(db.mission("missing").next_due, null);
  assert.throws(() => db.environment.set("NEW", "value"), {
    code: "secret_storage_unavailable",
  });
  const raw = archive(1, { mission_id: "inline", env: { A: "inline" } });
  const { manifest } = await unpack(raw);
  assert.throws(() => db.publish(manifest, raw, digest(raw), true), {
    code: "secret_storage_unavailable",
  });
});
