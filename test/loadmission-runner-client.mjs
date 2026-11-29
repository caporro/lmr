// Run from the repository after npm run build: node --test test/loadmission-runner-client.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { server } from "../dist/server.js";

const exec = promisify(execFile);
const skill = fileURLToPath(new URL("../skills/loadmission-runner-client/", import.meta.url));

test("portable client selects a runner, resumes publication and verifies collection before ACK", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lrp-client-")));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const project = join(dir, "project");
  const source = join(project, "missions", "csv");
  await mkdir(source, { recursive: true });
  await cp(join(skill, "examples", "sales-summary"), source, { recursive: true });
  const registry = join(dir, "config", "runners.json");
  const token = "fixture-only";
  const env = { ...process.env, LRP_RUNNERS_FILE: registry, LAB_BEARER: token };
  const cli = async (...args) => {
    const { stdout } = await exec("python3", [join(skill, "scripts", "lrp.py"), ...args], { cwd: project, env });
    return JSON.parse(stdout);
  };
  let executions = 0;
  const harness = {
    describe: () => ({ harness: { type: "fixture", version: "1" }, runUsage: false, accountLimits: false }),
    health: async () => "ready",
    inspect: async () => ({ parameters: { model: { default: "fixture-model", options: ["fixture-model"] } } }),
    validate: async (params) => assert.equal(params.model, "fixture-model"),
    run: async (bundle, cwd) => {
      executions++;
      assert.equal(bundle.manifest.mission, "mission.md");
      await exec("python3", ["package/summarize.py"], { cwd });
      return { status: "succeeded", text: "Three orders." };
    },
  };
  const runner = server({ runnerId: "instance-1", name: "Fixture", token, max: 1, dataDir: join(dir, "db"), harness });
  t.after(() => runner.close());
  let drop = "";
  let corrupt = false;
  let ackCount = 0;
  runner.addHook("onSend", async (req, reply, payload) => {
    if (req.url === "/v1/outbox/ack") ackCount++;
    if (req.method === "GET" && req.url.includes("/attachments/") && corrupt)
      return Buffer.alloc(payload.length);
    if (drop && req.url === drop && req.method === "POST") {
      drop = "";
      reply.raw.destroy();
    }
    return payload;
  });
  const base = await runner.listen({ host: "127.0.0.1", port: 0 });
  const target = ["--runner", "lab"];
  assert.deepEqual((await cli("runners")).runners, []);
  await cli("register", "lab", base, "--token-env", "LAB_BEARER");
  const invalidBearer = join(dir, "other.token");
  await writeFile(invalidBearer, "other-instance");
  await cli("register", "secondary", base, "--token-file", invalidBearer);
  assert.deepEqual((await cli("runners")).runners, ["lab", "secondary"]);
  assert.ok(!(await readFile(registry, "utf8")).includes(token));
  await assert.rejects(cli("inspect", "--runner", "secondary"), /401/);
  assert.equal((await cli("inspect", ...target)).info.id, "instance-1");

  drop = "/v1/missions";
  await assert.rejects(cli("publish", source, ...target), /lrp:/);
  const mission = "sales-summary-demo";
  const zip = join(project, ".lrp", "packages", mission, "1.zip");
  const receipt = await cli("publish", zip, ...target);
  assert.equal((await cli("publish", source, ...target)).run_id, receipt.run_id);
  assert.equal(executions, 1);
  const saved = JSON.parse(await readFile(join(project, ".lrp", "receipts", "instance-1", mission, "1.json")));
  assert.deepEqual(saved, receipt);
  const collect = () => cli("collect", saved.run_id, "--wait", "10", ...target);
  corrupt = true;
  await assert.rejects(collect(), /verification failed/);
  assert.equal(ackCount, 0);
  corrupt = false;
  drop = "/v1/outbox/ack";
  await assert.rejects(collect(), /lrp:/);
  assert.equal(ackCount, 1);
  const { directory, status } = await collect();
  assert.equal(status, "succeeded");
  assert.equal(directory, join(project, "lrp-results", "instance-1", saved.run_id));
  const result = JSON.parse(await readFile(join(directory, "result.json")));
  assert.deepEqual(result.data, { orders: 3, total_eur: "50.00" });
  assert.equal((await readFile(join(directory, "attachments", "sales-summary.csv"), "utf8")).trim().replaceAll("\r", ""),
    "category,orders,total_eur\nBooks,2,20.00\nServices,1,30.00");
  assert.equal((await cli("runs", ...target, "--mission", mission))[0].run_id, saved.run_id);

  const descriptor = join(source, "mission.json");
  const changed = { ...JSON.parse(await readFile(descriptor)), schedule: null };
  await writeFile(descriptor, JSON.stringify(changed));
  await assert.rejects(cli("publish", source, ...target), /already frozen/);
  await writeFile(descriptor, JSON.stringify({ ...changed, version: 2 }));
  assert.equal((await cli("publish", source, ...target)).run_id, undefined);
  drop = "/v1/missions/" + mission + "/run";
  const manual = () => cli("run", mission, ...target, "--request", "second-run");
  await assert.rejects(manual(), /lrp:/);
  const next = await manual();
  assert.notEqual(next.run_id, saved.run_id);
  assert.deepEqual(await manual(), next);
  assert.equal((await cli("collect", next.run_id, "--wait", "10", ...target)).status, "succeeded");
  assert.equal(executions, 2);
});
