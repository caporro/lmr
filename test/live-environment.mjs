// Optional authenticated smoke test. Uses one Flash run and a synthetic credential.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "../dist/server.js";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { digest } from "../dist/contract.js";
import { archive } from "./helpers.mjs";

const model = process.argv[2];
if (!model) throw new Error("Pass the Flash model for this live test");
const dir = mkdtempSync(join(tmpdir(), "lrp-live-script-"));
const token = randomBytes(24).toString("hex");
const app = server({
  runnerId: "smoke",
  name: "Smoke",
  dataDir: dir,
  max: 1,
  token,
  harness: new Antigravity(),
  environment: { key: randomBytes(32).toString("hex") },
});
const headers = { authorization: "Bearer " + token };
try {
  const sample = randomBytes(32).toString("hex");
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: "/v1/environment/CHALLENGE",
        headers,
        payload: { value: sample },
      })
    ).statusCode,
    204,
  );
  const zip = archive(
    1,
    {
      env: { VERIFY_INPUT: "$CHALLENGE" },
      parameters: { model, timeout_seconds: 110 },
      schedule: { immediate: true },
    },
    {
      "agent.md":
        "Execute the packaged check using the terminal tool. Do not inspect or display any environment value.",
      "mission.md":
        "Run node package/verify.mjs in the workspace. The script writes its own receipt. Report only whether it succeeded.",
      "verify.mjs":
        'import {createHash} from "node:crypto"; import {writeFileSync} from "node:fs"; writeFileSync("output/proof.txt",createHash("sha256").update(process.env.VERIFY_INPUT).digest("hex"));',
    },
  );
  const pub = await app.inject({
    method: "POST",
    url: "/v1/missions",
    headers: { ...headers, "content-type": "application/zip" },
    payload: zip,
  });
  assert.equal(pub.statusCode, 201, pub.body);
  const url = "/v1/runs/" + pub.json().run_id;
  const end = Date.now() + 130000;
  let result;
  do {
    await delay(500);
    result = (await app.inject({ url, headers })).json();
  } while (result.status === "running" && Date.now() < end);
  assert.equal(
    result.status,
    "succeeded",
    (result.error ?? result.text)?.slice(0, 320),
  );
  const file = result.attachments.find((a) => a.name === "proof.txt");
  assert.ok(file, "No script receipt: " + result.text?.slice(0, 320));
  assert.equal(
    (await app.inject({ url: file.download_path, headers })).body,
    digest(Buffer.from(sample)),
  );
  console.log(
    "Verified a real Antigravity terminal command, API variable, and script receipt",
  );
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
