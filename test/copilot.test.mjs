import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { Copilot } from "../dist/adapters/copilot.js";
import {
  missionPermissions,
  outputTool,
  scriptTool,
} from "../dist/adapters/copilot-tools.js";
import { execute } from "../dist/execution.js";
import { archive } from "./helpers.mjs";

test("Copilot distinguishes device login, model policy and account quotas", async () => {
  let signedIn = false;
  const harness = new Copilot(() => ({
    async start() {},
    async stop() {},
    async getAuthStatus() {
      return { isAuthenticated: signedIn };
    },
    async listModels() {
      return [
        { id: "public" },
        { id: "hidden", policy: { state: "disabled" } },
      ];
    },
    rpc: {
      account: {
        async getQuota() {
          return { quotaSnapshots: { chat: { remainingPercentage: 0 } } };
        },
      },
    },
  }));
  assert.equal(await harness.health(), "login_required");
  signedIn = true;
  assert.equal(await harness.health(), "ready");
  assert.deepEqual((await harness.inspect()).parameters.model.options, [
    "public",
  ]);
  await assert.rejects(harness.validate({ model: "hidden" }), {
    code: "unknown_model",
  });
  assert.equal(
    (await harness.limits("cop1")).limits[0].windows[0].remaining_percent,
    0,
  );
});

test("Copilot deadline stops a runtime still starting; external cancellation interrupts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-copilot-cancel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const timeout of [true, false]) {
    const ctrl = new AbortController();
    let forced = false;
    const harness = new Copilot(() => ({
      async start() {
        if (!timeout) ctrl.abort();
        await new Promise(() => {});
      },
      async forceStop() {
        forced = true;
      },
    }));
    const result = await harness.run(
      { manifest: { parameters: { model: "test", timeout_seconds: 1 } } },
      dir,
      ctrl.signal,
      {},
    );
    assert.equal(result.status, timeout ? "failed" : "interrupted");
    assert.equal(forced, true);
  }
});

test("Copilot rejects file access through a workspace symlink and stops a running script", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-copilot-script-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  await mkdir(join(root, "scripts"), { recursive: true });
  await symlink(dir, join(root, "outside"));
  const authorize = missionPermissions(root, false);
  await mkdir(join(root, "output"));
  await symlink(dir, join(root, "output", "outside"));
  const writer = outputTool(root, new AbortController().signal);
  for (const name of ["../escape.txt", "outside/escape.txt"]) {
    await assert.rejects(writer.handler({ name, content: "no" }, {}));
  }
  await writer.handler({ name: "nested/test.txt", content: "é" }, {});
  await assert.rejects(writer.handler({ name: "nested/test.txt", content: "x" }, {}));
  assert.equal(await readFile(join(root, "output/nested/test.txt"), "utf8"), "é");
  assert.equal(
    (await authorize({ kind: "write", fileName: "outside/new.txt" })).kind,
    "reject",
  );
  assert.equal((await authorize({ kind: "read", path: "../" })).kind, "reject");
  assert.equal(
    (await authorize({ kind: "write", fileName: "output.txt" })).kind,
    "approve-once",
  );
  await writeFile(
    join(root, "scripts", "wait.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync("started", String(process.pid)); setInterval(() => {}, 1000);',
  );
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const tool = scriptTool(root, {}, ctrl.signal);
  const done = tool.handler(
    { interpreter: "node", path: "scripts/wait.mjs" },
    {},
  );
  let pid;
  for (let i = 0; i < 150 && !pid; i++) {
    await delay(20);
    pid = Number(await readFile(join(root, "started"), "utf8").catch(() => ""));
  }
  assert.ok(pid, "script must start before cancellation");
  ctrl.abort();
  await assert.rejects(done, /interrupted/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

// Exercise the real stdio runtime and MCP transport using scripted inference on loopback.
test("Copilot executes a packaged script and sends through the mission-scoped Telegram tool", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lrp-copilot-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages = [];
  let calls = 0;
  const model = "lrp-fixture";
  const steps = [
    null, // An announcement ends an interactive turn before the first tool call.
    ["view", { path: "package/mission.md" }],
    ["create", { path: "output/note.txt", file_text: "created by Copilot" }],
    ["write_output", { name: "custom.txt", content: "published via SDK" }],
    ["run_script", { interpreter: "node", path: "package/check.mjs" }],
    ["lrp-invia_messaggio", { destinazione: "team", testo: "ok" }],
    ["task_complete", { summary: "LRP_OK" }],
  ];
  const api = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const step = steps[calls++];
    const fn =
      step && body.tools?.find((tool) => tool.function?.name === step[0]);
    const delta = fn
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call-" + calls,
              type: "function",
              function: {
                name: fn.function.name,
                arguments: JSON.stringify(step[1]),
              },
            },
          ],
        }
      : {
          content: step
            ? "Missing " +
              step[0] +
              " in " +
              body.tools?.map((tool) => tool.function?.name)
            : calls === 1
              ? "I will read the mission now."
              : "LRP_OK",
        };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "response-" + calls,
        object: "chat.completion",
        model,
        created: 1,
        choices: [
          {
            index: 0,
            message: { role: "assistant", ...delta },
            finish_reason: fn ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
  });
  await new Promise((ok, fail) =>
    api.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(
    () =>
      new Promise((ok) => {
        api.close(ok);
        api.closeAllConnections();
      }),
  );
  const harness = new Copilot((root) => {
    const client = new CopilotClient({
      mode: "coding-agent",
      github: { useLoggedInUser: false },
      runtime: RuntimeConnection.forSpawnedStdio({
        baseDirectory: join(dir, "profile"),
        workingDirectory: root,
        env: { HOME: dir, PATH: process.env.PATH, COPILOT_OFFLINE: "true" },
      }),
    });
    const create = client.createSession.bind(client);
    client.createSession = (options) =>
      create({
        ...options,
        github: { ...options.github, capi: { enabled: false } },
        inference: {
          providers: [
            {
              name: "local",
              type: "openai",
              wireApi: "completions",
              baseUrl: "http://127.0.0.1:" + api.address().port + "/v1",
              apiKey: "fixture",
            },
          ],
          models: [{ id: model, provider: "local" }],
        },
      });
    return client;
  });
  const result = await execute(
    harness,
    archive(
      1,
      {
        parameters: { model: "local/" + model, timeout_seconds: 35 },
        env: { SAMPLE: "mission-value" },
      },
      {
        "check.mjs":
          'import {writeFileSync} from "node:fs"; writeFileSync("output/receipt.txt", process.env.SAMPLE === "mission-value" ? "ok" : "missing");',
      },
    ),
    new AbortController().signal,
    dir,
    {},
    () => ({
      destinations: () => [{ id: "team", name: "Team" }],
      send: async (destination, value) => {
        messages.push([destination, value]);
      },
    }),
  );
  assert.equal(
    result.status,
    "succeeded",
    JSON.stringify({ error: result.error, calls }),
  );
  assert.equal(result.text.trim(), "LRP_OK");
  assert.equal(
    result.attachments.find((a) => a.name === "custom.txt")?.bytes.toString(),
    "published via SDK",
  );
  assert.equal(
    result.attachments.find((a) => a.name === "receipt.txt")?.bytes.toString(),
    "ok",
  );
  assert.equal(
    result.attachments
      .find((a) => a.name === "note.txt")
      ?.bytes.toString()
      .trim(),
    "created by Copilot",
  );
  assert.ok(
    result.usage?.items.some(
      (item) => item.input_tokens > 0 && item.output_tokens > 0,
    ),
  );
  assert.deepEqual(messages, [["team", "ok"]]);
});
