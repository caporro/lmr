import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { readPiModels, runPiRpc } from "../dist/adapters/pi-rpc.js";
import { Codex } from "../dist/adapters/codex.js";
import { codexRpc } from "../dist/adapters/codex-rpc.js";
import { Antigravity } from "../dist/adapters/antigravity.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "lrp-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "adapter");
  const shell = (script) => writeFileSync(bin, "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
  const response = (text) => {
    writeFileSync(join(dir, "record"), text);
    shell('cat "' + join(dir, "record") + '"');
  };
  const bundle = {
    manifest: {
      parameters: { model: "fixture" },
      agent: "agent.md",
      mission: "mission.md",
      assets: [],
      skills: [],
    },
    files: new Map([["agent.md", Buffer.from("Synthetic")]]),
  };
  const run = (h) => h.run(bundle, dir, new AbortController().signal, {});
  return { dir, bin, shell, run, response };
}
const mib = 1024 * 1024;
test("Antigravity preserves zero tokens, omits absent usage and enforces 4 MiB including padding", async (t) => {
  const { bin, run, response } = fixture(t);
  const harness = new Antigravity(bin);
  const text = JSON.stringify({
    status: "SUCCESS",
    usage: { input_tokens: 0, output_tokens: 2, total_tokens: -1 },
  });
  response(text.padEnd(4 * mib));
  let result;
  await assert.doesNotReject(async () => {
    result = await run(harness);
  });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.usage?.items, [
    { provider: "google", model: "fixture", input_tokens: 0, output_tokens: 2 },
  ]);
  response(text.padEnd(4 * mib + 1));
  await assert.rejects(run(harness), /exceeded/);
  response('{"status":"FAILED"}');
  const denied = await run(harness);
  assert.equal(denied.status, "failed");
  assert.equal(denied.usage, undefined);
});

test("Codex distinguishes partial records, zero counters, probe errors and oversize output", async (t) => {
  const { bin, dir, run, shell } = fixture(t);
  const reply = join(dir, "response");
  const harness = new Codex(bin, "container");
  shell('cat >/dev/null\ncat "' + reply + '"');
  const output = '{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":2}}';
  writeFileSync(reply, output.padEnd(4 * mib));
  const record = await run(harness);
  assert.equal(record.status, "succeeded");
  assert.equal(record.usage?.items[0].input_tokens, 0);
  assert.equal(record.usage?.items[0].output_tokens, 2);
  writeFileSync(reply, output.padEnd(4 * mib + 1));
  assert.equal((await run(harness)).error, "Codex output exceeded limit");
  writeFileSync(reply, "{");
  assert.equal((await run(harness)).error, "Invalid Codex response");
  const prefix = '{"id":1,"result":{}}\n';
  const tail = '{"id":2,"result":{"answer":true}}';
  shell('read init\necho \'{"id":1,"result":{}}\'\nread ack\nread call\ncat "' + reply + '"');
  writeFileSync(reply, tail.padEnd(4 * mib - prefix.length - 1) + "\n");
  await assert.doesNotReject(async () => assert.deepEqual(await codexRpc(bin, "fixture"), { answer: true }));
  writeFileSync(reply, tail.padEnd(4 * mib - prefix.length) + "\n");
  await assert.rejects(codexRpc(bin, "fixture"), /exceeded output/);
  writeFileSync(reply, "{}\n");
  assert.equal(await harness.health(), "unavailable");
  writeFileSync(reply, '{"id":2,"result":{"account":null}}\n');
  assert.equal(await harness.health(), "login_required");
});

test("Pi streams records across buffers and rejects incomplete or excessive catalogs", async (t) => {
  const { dir, bin, response } = fixture(t);
  const catalog = () => readPiModels(bin, dir, { PATH: process.env.PATH }, "fixture");
  const line =
    '{"type":"response","id":"catalog","command":"get_available_models","success":true,"data":{"models":[{"provider":"fixture","id":"demo"}]}}';
  response(line.padEnd(8 * mib) + "\n");
  await assert.doesNotReject(async () => assert.deepEqual(await catalog(), ["demo"]));
  response(line.padEnd(8 * mib + 1) + "\n");
  await assert.rejects(catalog(), /Oversized/);
  response(line);
  await assert.rejects(catalog(), /Incomplete/);
});

test("Pi session counters cannot regress and estimated costs require positive usage", async (t) => {
  const { dir, bin, shell } = fixture(t);
  const tokens = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 };
  const execute = async (input, cost, usage = tokens) => {
    const events = [
      { type: "response", id: "set_model", success: true },
      { type: "response", id: "prompt", success: true, data: { disposition: "started" } },
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "OK" }], usage },
      },
      { type: "agent_settled", aborted: false },
      {
        type: "response",
        id: "get_session_stats",
        success: true,
        data: { tokens: { ...usage, input }, cost },
      },
    ];
    const echo = (i) => "echo '" + JSON.stringify(events[i]) + "'";
    shell(["read set", echo(0), "read prompt", echo(1), echo(2), echo(3), "read stats", echo(4)].join("\n"));
    const stop = new AbortController().signal;
    const active = AbortSignal.timeout(10000);
    const result = await runPiRpc({
      bin,
      cwd: dir,
      args: [],
      env: { PATH: process.env.PATH },
      active,
      stop,
      provider: "fixture",
      model: "demo",
      pricingRef: "local",
      prompt: "test",
    });
    active.throwIfAborted();
    assert.equal(result.status, "succeeded");
    return result.usage;
  };
  const complete = await execute(2, 0.5);
  assert.equal(complete?.coverage, "complete");
  assert.equal(complete.items[0].cost?.amount, "0.5");
  assert.equal((await execute(1, 0))?.coverage, "partial");
  assert.equal((await execute(2, 0))?.items[0].cost, undefined);
  assert.equal(await execute(0, 0, { ...tokens, input: 0, output: 0 }), undefined);
});
