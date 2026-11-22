// Run against a dedicated Compose runner. Requires Node, zip and an authenticated Flash model.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { digest } from "../dist/contract.js";
import { archive } from "./helpers.mjs";

const base = new URL(process.argv[2]);
const token = process.env.LRP_TOKEN;
assert.ok(token, "Pass LRP_TOKEN in the environment");
const headers = { authorization: "Bearer " + token };
async function call(method, path, body) {
  const zip = Buffer.isBuffer(body);
  const response = await fetch(new URL(path, base), {
    method, redirect: "error", signal: AbortSignal.timeout(35000),
    headers: body ? { ...headers, "content-type": zip ? "application/zip" : "application/json" } : headers,
    body: zip ? body : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(method + " " + path + " returned " + response.status + ": " + (await response.text()).slice(0, 320));
  return response;
}
const info = await (await call("GET", "/v1/info")).json();
assert.equal(info.harness.sandbox, "container");
const discovery = await (await call("GET", "/v1/parameters")).json();
const model = discovery.parameters.model.options.find(m => m.includes("flash") && m.endsWith("low")) ??
  discovery.parameters.model.options[0];
const key = "PROBE_" + randomBytes(8).toString("hex").toUpperCase();
const value = randomBytes(32).toString("hex");
const id = "cron-probe-" + randomUUID();
const path = "/v1/missions/" + id;
// Each minute an enabled probe may start. Suspend at the first admission and remove after verification.
const zip = archive(1, { mission_id: id, env: { JIRA_API_TOKEN: "$" + key },
  schedule: { cron: "* * * * *", timezone: "UTC" }, parameters: { model, timeout_seconds: 110 } }, {
  "agent.md": "You are a CSV reviewer running an integration check. Use run_command to execute the given Python script. Do not inspect the environment.",
  "mission.md": "Run exactly python3 package/cron_probe.py in the workspace root. The script writes output/proof.txt. Report only success or failure.",
  "cron_probe.py": 'import hashlib, os\nfrom pathlib import Path\nPath("output/proof.txt").write_text(hashlib.sha256(os.environ["JIRA_API_TOKEN"].encode()).hexdigest())\n',
  "expected-mode.txt": "container",
});
let installed = false, run;
await call("PUT", "/v1/environment/" + key, { value });
try {
  const receipt = await (await call("POST", "/v1/missions", zip)).json();
  installed = true;
  assert.equal(receipt.run_id, undefined);
  const mission = await (await call("GET", path)).json();
  const due = Date.parse(mission.next_due);
  assert.ok(Number.isFinite(due));
  console.log("Waiting for scheduled execution at " + mission.next_due);
  const end = due + 150000;
  do {
    if (!run) {
      let offset = 0;
      while (true) {
        const { items } = await (await call("GET", "/v1/runs?limit=100&offset=" + offset)).json();
        run = items.find(item => item.mission_id === id);
        if (run || items.length < 100) break;
        offset += items.length;
      }
      if (run) await call("PATCH", path, { enabled: false });
    }
    if (run) {
      run = await (await call("GET", "/v1/runs/" + run.run_id)).json();
      if (run.status !== "running") break;
    }
    await delay(500);
  } while (Date.now() < end);
  assert.equal(run?.status, "succeeded", run?.error ?? "Cron did not finish successfully");
  assert.ok(Date.parse(run.started_at) >= due);
  const file = run.attachments.find(a => a.name === "proof.txt");
  assert.ok(file, "The mission did not produce its script receipt");
  const proof = await (await call("GET", file.download_path)).text();
  assert.equal(proof, digest(Buffer.from(value)));
  await call("POST", "/v1/outbox/ack", { run_id: run.run_id });
  console.log("Cron run " + run.run_id + " completed; verified Python output and acknowledged the outbox");
} finally {
  try { if (installed) await call("DELETE", path); }
  finally { await call("DELETE", "/v1/environment/" + key); }
}
