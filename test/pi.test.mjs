import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pi } from "../dist/adapters/pi.js";
import { server } from "../dist/server.js";
import { archive } from "./helpers.mjs";

test("a model filter cannot supply a missing key or catalog", async () => {
  const pi = new Pi({ LRP_PI_MODELS: "alpha,beta" });
  assert.equal(await pi.health(), "login_required");
  await assert.rejects(pi.inspect(), { code: "login_required" });
  assert.equal(pi.describe().accountLimits, false);
  const broken = new Pi({ LRP_PI_API_KEY: "fixture", LRP_PI_MODELS: "alpha" }, "/missing/pi");
  await assert.rejects(broken.inspect(), { code: "harness_unavailable" });
  const gateway = new Pi({ LRP_PI_API_KEY: "fixture", LRP_PI_MODELS: "alpha", LRP_PI_BASE_URL: "http://localhost/v1" });
  await assert.rejects(gateway.inspect(), { code: "models_unavailable" });
});

test("key-only LRP parameters match native Pi and filtering constrains mission admission",
  { skip: !process.env.LRP_TEST_PI_BIN }, async t => {
  const bin = process.env.LRP_TEST_PI_BIN;
  const dir = await mkdtemp(join(tmpdir(), "lrp-test-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = "offline-fixture";
  const listing = execFileSync(bin, ["--list-models", "--offline", "--no-approve"], {
    cwd: dir, encoding: "utf8", timeout: 10000,
    env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, OPENAI_API_KEY: key, PI_OFFLINE: "1" },
  });
  const native = listing.split("\n").flatMap(line => {
    const [provider, model] = line.trim().split(/\s+/);
    return provider === "openai" ? [model] : [];
  });
  assert.ok(native.length >= 3);
  const headers = { authorization: "Bearer fixture" };
  for (const [filter, expected] of [
    [undefined, native], ["", native],
    [[native[2], "missing-model", native[0], native[0]].join(","), [native[0], native[2]]],
    ["missing-model", []],
  ]) {
    const harness = new Pi({ LRP_PI_API_KEY: key, ...(filter !== undefined && { LRP_PI_MODELS: filter }) }, bin);
    const app = server({ dataDir: dir, max: 1, harness, token: "fixture", runnerId: "pi", name: "Pi Test" });
    try {
      const response = await app.inject({ url: "/v1/parameters", headers });
      if (!expected.length) {
        assert.equal(response.statusCode, 503);
        assert.equal(response.json().error.code, "models_unavailable");
        assert.equal(await harness.health(), "unavailable");
        continue;
      }
      assert.equal(response.statusCode, 200);
      const { options, default: defaultModel } = response.json().parameters.model;
      assert.deepEqual(options, expected);
      assert.equal(defaultModel, expected[0]);
      assert.equal(await harness.health(), "ready");
      await harness.validate({ model: defaultModel });
      if (filter) {
        const denied = await app.inject({ method: "POST", url: "/v1/missions",
          headers: { ...headers, "content-type": "application/zip" },
          payload: archive(1, { parameters: { model: native[1] } }) });
        assert.equal(denied.statusCode, 422);
        assert.equal(denied.json().error.code, "unknown_model");
      }
    } finally {
      await app.close();
    }
  }
});

test("real Pi delivers two persistent LRP runs and retains measured usage on interruption",
  { skip: !process.env.LRP_TEST_PI_BIN, timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-test-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkgScript = `import { DatabaseSync } from "node:sqlite";
    if (process.env.SAMPLE?.length !== 13 || process.env.OPENAI_API_KEY || process.env.LRP_PI_API_KEY)
      throw new Error("wrong script environment");
    const db = new DatabaseSync("jira.sqlite");
    db.exec("CREATE TABLE IF NOT EXISTS tickets(id PRIMARY KEY, revision INTEGER)");
    db.exec("INSERT INTO tickets VALUES(1,1) ON CONFLICT(id) DO UPDATE SET revision=revision+1");`;
  const generated = `import {DatabaseSync} from "node:sqlite"; import {writeFileSync} from "node:fs";
    if (process.env.SAMPLE?.length !== 13 || process.env.OPENAI_API_KEY) throw new Error("wrong environment");
    const {revision} = new DatabaseSync("jira.sqlite").prepare("SELECT revision FROM tickets").get();
    writeFileSync("output/report.md", "Ticket 1 revision " + revision);`;
  let day = 0;
  let step = 0;
  let waiting = false;
  const failures = [];
  const api = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer fixture-api-key");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, "lrp-fixture");
      assert.equal(JSON.stringify(body).includes("mission-value"), false);
      const names = body.tools.map(t => t.function.name);
      assert.deepEqual(names.toSorted(), ["list_files", "read_file", "write_file", "run_script"].map(n => "mcp__lrp__" + n).sort());
      const last = body.messages.at(-1);
      if (last.role === "tool") assert.doesNotMatch(JSON.stringify(last.content), /Tool failed|Exit code [1-9]/);
      const steps = [
        ["read_file", { path: "package/skills/triage/SKILL.md" }],
        ["run_script", { interpreter: "node", path: "package/sync.mjs" }],
        ...(day === 1 ? [["write_file", { path: "scripts/report.mjs", content: generated }]] : []),
        ["run_script", { interpreter: "node", path: "scripts/report.mjs" }],
      ];
      if (day === 3 && step === 1) { waiting = true; return; }
      const call = steps[step++];
      const delta = call ? { tool_calls: [{ index: 0, id: "call_" + step, type: "function",
        function: { name: "mcp__lrp__" + call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "Report ready" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices, usage) => res.write("data: " + JSON.stringify({
        id: "resp" + step, object: "chat.completion.chunk", created: 1, model: body.model, choices, usage,
      }) + "\n\n");
      chunk([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
      chunk([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]);
      chunk([], { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
      res.end("data: [DONE]\n\n");
    } catch (err) {
      failures.push(err.message);
      res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"bad fixture request"}}');
    }
  });
  await new Promise((ok, fail) => api.once("error", fail).listen(0, "127.0.0.1", ok));
  t.after(() => new Promise(ok => { api.close(ok); api.closeAllConnections(); }));
  const pi = new Pi({ LRP_PI_API_KEY: "fixture-api-key", LRP_PI_GATEWAY_MODELS: "lrp-fixture",
    LRP_PI_BASE_URL: "http://127.0.0.1:" + api.address().port + "/v1" }, process.env.LRP_TEST_PI_BIN);
  assert.deepEqual((await pi.inspect()).parameters.model.options, ["lrp-fixture"]);
  const config = { dataDir: dir, max: 1, harness: pi, token: "fixture", runnerId: "pi", name: "Pi Test",
    environment: { container: { TEST_SAMPLE: "mission-value" } } };
  let app = server(config);
  t.after(() => app.close());
  const call = async (method, url, payload) => app.inject({ method, url, payload,
    headers: { authorization: "Bearer fixture", ...(payload && { "content-type": Buffer.isBuffer(payload) ? "application/zip" : "application/json" }) } });
  const bundle = archive(1, { workspace: "persistent", env: { SAMPLE: "$TEST_SAMPLE" },
    parameters: { model: "lrp-fixture", timeout_seconds: 18 } }, { "sync.mjs": pkgScript });
  const publish = await call("POST", "/v1/missions", bundle);
  assert.equal(publish.statusCode, 201, publish.body);
  assert.equal((await call("GET", "/v1/health")).json().harness.status, "ready");
  for (day = 1; day <= 3; day++) {
    step = 0;
    const started = (await call("POST", "/v1/missions/triage/run", { request_id: "day" + day })).json();
    assert.ok(started.run_id, JSON.stringify(started));
    if (day === 3) {
      for (let i = 0; i < 300 && !waiting; i++) await delay(30);
      assert.ok(waiting, JSON.stringify(failures));
      await app.close();
      app = server(config);
    }
    let result;
    for (let i = 0; i < 800; i++) {
      result = (await call("GET", "/v1/runs/" + started.run_id)).json();
      if (result.status !== "running") break;
      await delay(30);
    }
    assert.deepEqual(failures, []);
    assert.equal(result.status, day === 3 ? "interrupted" : "succeeded", JSON.stringify({ result, step }));
    assert.equal(result.usage.coverage, day === 3 ? "partial" : "complete");
    assert.equal(result.usage.items[0].total_tokens, 12 * step);
    if (day < 3) {
      assert.equal(result.text, "Report ready");
      const report = result.attachments.find(a => a.name === "report.md");
      assert.equal((await call("GET", report.download_path)).body, "Ticket 1 revision " + day);
    }
  }
});
