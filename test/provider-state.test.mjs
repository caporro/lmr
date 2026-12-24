import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { Codex } from "../dist/adapters/codex.js";
import { Copilot } from "../dist/adapters/copilot.js";
import { Pi } from "../dist/adapters/pi.js";
import { piTools } from "../dist/adapters/pi-tools.js";
import { outputTool } from "../dist/adapters/copilot-tools.js";
import { inWorkspace, runScript } from "../dist/adapters/workspace-tools.js";
import { OUTPUT_LIMIT } from "../dist/contract.js";

function workspace(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lrp-provider-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("a cached quota belongs to one runner and expires at 60 seconds even without a model change", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const dir = workspace(t);
  for (const Adapter of [Codex, Antigravity]) {
    const bin = join(dir, Adapter.name);
    const fixture = (pct) => {
      const body =
        Adapter === Codex
          ? 'read init\necho \'{"id":1,"result":{}}\'\nread ack\nread call\necho \'{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":' +
            (100 - pct) +
            "}}}}'"
          : 'echo \'{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"lab","buckets":[{"id":"fixture","remaining_fraction":' +
            pct / 100 +
            "}]}]}}}'";
      writeFileSync(bin, "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
    };
    fixture(100);
    const adapter = new Adapter(bin);
    const quota = async (id) => (await adapter.limits(id)).limits[0].windows[0].remaining_percent;
    assert.equal(await quota("a"), 100);
    fixture(50);
    t.mock.timers.tick(59999);
    assert.equal(await quota("a"), 100);
    t.mock.timers.tick(1);
    assert.equal(await quota("a"), 50);
    fixture(0);
    assert.equal(await quota("b"), 0);
  }
});
test("Copilot needs root completion, validates UTF-8 bytes and separates usage by model", async (t) => {
  const dir = workspace(t);
  const bundle = {
    manifest: {
      parameters: { model: "demo" },
      agent: "agent.md",
      mission: "mission.md",
      assets: [],
      skills: [],
    },
    files: new Map([["agent.md", Buffer.from("Synthetic")]]),
  };
  let summary = "é".repeat(2 * 1024 * 1024),
    agentId;
  const harness = new Copilot(() => ({
    start: async () => {},
    stop: async () => {},
    createSession: async ({ events }) => ({
      rpc: { options: { update: async () => {} }, mode: { set: async () => {} } },
      sendAndWait: async () => {
        for (const data of [
          { model: "demo", inputTokens: 0, outputTokens: 3 },
          { model: "demo", outputTokens: 2 },
          { model: "other", inputTokens: 1, outputTokens: -1 },
        ])
          events.onEvent({ type: "assistant.usage", data });
        events.onEvent({ type: "session.task_complete", agentId, data: { summary } });
      },
    }),
  }));
  const run = () => harness.run(bundle, dir, new AbortController().signal, {});
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.equal(Buffer.byteLength(result.text), 4 * 1024 * 1024);
  assert.deepEqual(result.usage?.items, [
    { provider: "github", model: "demo", input_tokens: 0, output_tokens: 5 },
    { provider: "github", model: "other", input_tokens: 1 },
  ]);
  summary += "!";
  assert.equal((await run()).status, "failed");
  summary = "ok";
  agentId = "child";
  assert.equal((await run()).status, "failed");
  assert.equal(await new Pi({}, join(dir, "missing")).health(), "login_required");
});
test("new paths, empty inputs and exact script output limits remain available in one workspace", async (t) => {
  const dir = workspace(t);
  const signal = new AbortController().signal;
  const tools = Object.fromEntries(piTools(dir, {}).map((v) => [v.definition.name, v.call]));
  assert.equal(await inWorkspace(dir, "scripts/new"), true);
  mkdirSync(join(dir, "scripts"));
  for (const content of ["", "x".repeat(1024 * 1024)]) {
    const path = "scripts/sample";
    await assert.doesNotReject(tools.write_file({ path, content }, signal));
    let data;
    await assert.doesNotReject(async () => {
      data = await tools.read_file({ path }, signal);
    });
    assert.equal(data.length, content.length);
  }
  const tool = outputTool(dir, signal);
  await assert.doesNotReject(tool.handler({ name: "nested/file", content: "x".repeat(OUTPUT_LIMIT) }, {}));
  writeFileSync(join(dir, "scripts/limit.sh"), 'printf "%65536s" "z"\n');
  await assert.doesNotReject(runScript(dir, {}, signal, { path: "scripts/limit.sh", interpreter: "sh" }));
});
