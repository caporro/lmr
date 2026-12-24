import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Codex, parseCodexLimits } from "../dist/adapters/codex.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { Pi } from "../dist/adapters/pi.js";
import { piTools } from "../dist/adapters/pi-tools.js";
import { Copilot } from "../dist/adapters/copilot.js";
import { missionPermissions, outputTool } from "../dist/adapters/copilot-tools.js";
import { runScript } from "../dist/adapters/workspace-tools.js";
import { OUTPUT_LIMIT } from "../dist/contract.js";

function workspace(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lrp-tools-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Codex limits preserve zero and full utilization, discard invalid windows and normalize time", () => {
  const windows = (primary) =>
    parseCodexLimits({ rateLimitsByLimitId: { lab: { primary } } }, "test").limits[0].windows;
  assert.deepEqual(windows({ usedPercent: 0, windowDurationMins: 1, resetsAt: 1 }), [
    { id: "primary", remaining_percent: 100, duration_minutes: 1, resets_at: "1970-01-01T00:00:01.000Z" },
  ]);
  assert.deepEqual(windows({ usedPercent: 100, windowDurationMins: 0, resetsAt: 0 }), [
    { id: "primary", remaining_percent: 0 },
  ]);
  for (const usedPercent of [-1, 101, Infinity, NaN, "10"]) {
    assert.deepEqual(windows({ usedPercent, windowDurationMins: 1.5, resetsAt: 8640000000000 }), [
      { id: "primary" },
    ]);
  }
});

test("Copilot filters unavailable models, invalid quotas and unlimited plans; cleanup runs on failure", async () => {
  let stops = 0,
    mode = "empty";
  const harness = new Copilot(() => ({
    start: async () => {},
    stop: async () => {
      stops++;
    },
    getAuthStatus: async () => ({ isAuthenticated: true }),
    listModels: async () => {
      if (mode === "error") throw Error("simulated");
      return [{ id: "gone", policy: { state: "disabled" } }];
    },
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            nil: null,
            full: { remainingPercentage: 100, resetDate: "2030-01-01T01:00:00+01:00" },
            none: { remainingPercentage: 0 },
            bad: { remainingPercentage: 101, resetDate: "bad" },
            free: { isUnlimitedEntitlement: true, remainingPercentage: 100 },
          },
        }),
      },
    },
  }));
  await assert.rejects(harness.inspect(), { code: "models_unavailable" });
  mode = "error";
  assert.equal(await harness.health(), "unavailable");
  assert.deepEqual(
    (await harness.limits("local")).limits.map((l) => l.windows[0]),
    [
      { id: "full", remaining_percent: 100, resets_at: "2030-01-01T00:00:00.000Z" },
      { id: "none", remaining_percent: 0 },
      { id: "bad" },
      { id: "free" },
    ],
  );
  assert.equal(stops, 3);
  await assert.rejects(
    new Copilot(() => {
      throw Error("offline");
    }).limits("fixture"),
    { code: "limits_unavailable" },
  );
});

test("Pi and Copilot apply UTF-8 byte ceilings and preserve files on rejection", async (t) => {
  const dir = workspace(t),
    signal = new AbortController().signal;
  const tools = Object.fromEntries(piTools(dir, {}).map((tool) => [tool.definition.name, tool.call]));
  const content = "à".repeat(512 * 1024),
    path = "scripts/boundary.txt";
  await tools.write_file({ path, content }, signal);
  assert.equal((await tools.read_file({ path }, signal)).length, content.length);
  assert.equal(await tools.list_files({ path: "." }, signal), "scripts/");
  await assert.rejects(tools.write_file({ path, content: content + "a" }, signal), /too large/);
  assert.equal(readFileSync(join(dir, path), "utf8") === content, true);
  writeFileSync(join(dir, path), content + "a");
  await assert.rejects(tools.read_file({ path }, signal), /Invalid file/);
  await assert.rejects(tools.read_file({ path: "scripts" }, signal), /Invalid file/);
  const allow = missionPermissions(dir, true);
  for (const request of [
    { kind: "read", path, managedApprovalRequired: true },
    { kind: "read", path, requestSandboxBypass: true },
    { kind: "read", path, resolvedPath: ".." },
  ]) {
    assert.equal((await allow(request)).kind, "reject");
  }
  assert.equal(
    (await allow({ kind: "mcp", serverName: "lrp", toolName: "invia_messaggio" })).kind,
    "approve-once",
  );
  const tool = outputTool(dir, signal),
    max = "é".repeat(OUTPUT_LIMIT / 2);
  await tool.handler({ name: "max.txt", content: max }, {});
  assert.equal(readFileSync(join(dir, "output/max.txt")).length, OUTPUT_LIMIT);
  await assert.rejects(tool.handler({ name: "over.txt", content: max + "a" }, {}), /exceeds/);
  assert.equal(existsSync(join(dir, "output/over.txt")), false);
});

test("shared script limit includes stderr and redacts declared environment on nonzero exit", async (t) => {
  const dir = workspace(t);
  mkdirSync(join(dir, "scripts"));
  const file = join(dir, "scripts/report.sh");
  const call = () =>
    runScript(dir, { SAMPLE: "fixture-value" }, new AbortController().signal, {
      interpreter: "sh",
      path: "scripts/report.sh",
    });
  writeFileSync(file, 'printf "%s" "$SAMPLE" >&2\nexit 3\n');
  assert.equal(await call(), "Exit code 3\n[redacted]");
  writeFileSync(file, 'printf "%65536s" "x"\n');
  assert.equal((await call()).length, "Exit code 0\n".length + 65536);
  writeFileSync(file, 'printf "%65536s" "x"\nprintf y >&2\n');
  await assert.rejects(call(), /too large/);
});

test("adapter catalogs expire at 60 seconds; failed refresh does not poison the next probe", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const dir = workspace(t);
  const shell = (name, body) => {
    const bin = join(dir, name);
    writeFileSync(bin, "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
    return bin;
  };
  const makeAgy = (name) => shell("agy", "printf '" + name + "\\tExample\\n'");
  const agy = new Antigravity(makeAgy("one"));
  const makePi = (name) =>
    shell(
      "pi",
      `read line
echo '{"type":"response","id":"catalog","command":"get_available_models","success":true,"data":{"models":[{"provider":"openai","id":"${name}"}]}}'`,
    );
  const pi = new Pi({ LRP_PI_API_KEY: "fixture" }, makePi("one"));
  const makeCodex = (name) =>
    shell(
      "code",
      `read init
echo '{"id":1,"result":{}}'
read ready
read req
echo '{"id":2,"result":{"account":{"type":"chatgpt"},"data":[{"model":"${name}"}]}}'`,
    );
  const codex = new Codex(makeCodex("one"), "container");
  for (const [h, update] of [
    [agy, makeAgy],
    [pi, makePi],
    [codex, makeCodex],
  ]) {
    const models = async () => (await h.inspect()).parameters.model.options;
    assert.deepEqual(await models(), ["one"]);
    update("two");
    t.mock.timers.tick(59999);
    assert.deepEqual(await models(), ["one"]);
    t.mock.timers.tick(1);
    assert.deepEqual(await models(), ["two"]);
  }
  await assert.rejects(codex.inspect({ model: "missing" }), { code: "unknown_model" });
  shell("code", "exit 1");
  await assert.rejects(codex.limits("fixture"), { code: "limits_unavailable" });
  shell(
    "code",
    `read init
echo '{"id":1,"result":{}}'
read ready
read req
echo '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":0}}}}'`,
  );
  assert.equal((await codex.limits("fixture")).limits[0].windows[0].remaining_percent, 100);
});
