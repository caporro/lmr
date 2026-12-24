import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "lrp-start-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { PATH, NODE_OPTIONS, LAB_DATA, LAB_TRACE } = process.env;
  const env = {
    PATH,
    HOME: root,
    TMPDIR: root,
    DATA_DIR: root,
    HOST: "127.0.0.1",
    AGY_BIN: resolve("test/fixture-agy.mjs"),
    RUNNER_ID: "fixture",
    LRP_TOKEN: randomUUID(),
    ...(LAB_DATA || LAB_TRACE ? { NODE_OPTIONS, LAB_DATA, LAB_TRACE } : {}),
  };
  return { env, root };
}
function launch(env, main = "main") {
  const child = spawn(process.execPath, [resolve("dist", main + ".js")], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 45000,
    killSignal: "SIGKILL",
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return { child, finished: once(child, "close").then(([code, signal]) => ({ code, signal, stderr })) };
}
test("entry points reject incomplete configuration before opening a listener or database", async (t) => {
  const { env, root } = setup(t);
  for (const [changes, pattern, main] of [
    [{ TLS_CERT_FILE: "fixture" }, /Set both TLS certificate and key/, "main-codex"],
    [{ TLS_KEY_FILE: "fixture" }, /Set both TLS certificate and key/, "main-copilot"],
    [{ HOST: "0.0.0.0" }, /Configure HTTPS/, "main-pi"],
    [{ RUNNER_ID: "" }, /Missing RUNNER_ID/],
    [{ LRP_TOKEN: "" }, /Missing LRP_TOKEN/],
    [{ MAX_CONCURRENT_RUNS: "17" }, /Too big|too_big/],
  ]) {
    const result = await launch({ ...env, ...changes }, main).finished;
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
    assert.ok(!result.stderr.includes(env.LRP_TOKEN));
    assert.equal(existsSync(join(root, "runner", "runner.sqlite")), false);
  }
});
test("packaged fixture starts on loopback, closes cleanly and reopens its database in the legacy layout", async (t) => {
  const { env, root } = setup(t);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const reservation = createServer().listen(0, env.HOST);
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((done) => reservation.close(done));
    const { child, finished } = launch({
      ...env,
      DATA_DIR: signal === "SIGINT" ? join(root, "runner") : root,
      PORT: String(port),
      LRP_ENV_ALLOW: " ,TEST_ONLY,ABSENT",
      TEST_ONLY: "private-marker",
    });
    try {
      const end = Date.now() + 30000;
      let res;
      while (!res) {
        if (child.exitCode !== null) throw Error((await finished).stderr);
        if (Date.now() > end) throw Error("Fixture startup timed out");
        res = await fetch("http://127.0.0.1:" + port + "/v1/health", {
          headers: { authorization: "Bearer " + env.LRP_TOKEN },
          signal: AbortSignal.timeout(15000),
        }).catch((e) => {
          if (e.cause?.code !== "ECONNREFUSED") throw e;
        });
        if (!res) await delay(60);
      }
      assert.equal(res.status, 200);
      const health = await res.json();
      assert.equal(health.status, "idle");
      assert.equal(health.harness.status, "ready");
      assert.equal(JSON.stringify(health).includes("private-marker"), false);
      assert.equal(existsSync(join(root, "runner", "runner.sqlite")), true);
      assert.equal(existsSync(join(root, "runner", "runner", "runner.sqlite")), false);
    } finally {
      child.kill(signal);
      const result = await finished;
      assert.equal(result.code, 0, result.stderr);
    }
  }
});
