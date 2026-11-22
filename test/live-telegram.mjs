// Explicit integration check. Requires a signed-in CLI and consumes one model run.
// Telegram delivery is intercepted in memory, including for the real CLI.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Antigravity } from "../dist/adapters/antigravity.js";
import { server } from "../dist/server.js";
import { archive } from "./helpers.mjs";

const model = process.argv[2];
if (!model) throw Error("Pass a model from agy models");
const dir = await mkdtemp(join(tmpdir(), "lrp-telegram-smoke-"));
const calls = [];
const app = server({
  token: "fixture",
  dataDir: dir,
  runnerId: "test",
  name: "test",
  max: 1,
  harness: new Antigravity(),
  environment: {
    key: randomBytes(32).toString("hex"),
    container: { BOT: "1:local" },
  },
  telegramSender: async ({ chat, token }, text) => {
    calls.push({ chat, token, text });
  },
});
const post = (url, payload) =>
  app.inject({
    method: "POST",
    url,
    payload,
    headers: {
      authorization: "Bearer fixture",
      ...(Buffer.isBuffer(payload) && { "content-type": "application/zip" }),
    },
  });
try {
  assert.equal(
    (
      await post("/v1/channels", {
        id: "shared",
        type: "telegram",
        token: "2:catalog",
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await post("/v1/destinations", {
        id: "team",
        channel_id: "shared",
        chat_id: "-1234",
      })
    ).statusCode,
    201,
  );
  const zip = archive(
    1,
    {
      parameters: { model, timeout_seconds: 120 },
      schedule: { immediate: true },
      channels: {
        demo: {
          type: "telegram",
          token: "$BOT",
          destinations: { personal: { chat_id: "123" } },
        },
      },
      allowed_destinations: ["team"],
    },
    {
      "mission.md":
        "Use the invia_messaggio MCP tool twice. First send LRP_LOCAL to destinazione personal, then send LRP_CATALOG to destinazione team. All recipients are simulated. Only call the MCP tool and return a short summary.",
    },
  );
  const pub = await post("/v1/missions", zip);
  assert.equal(pub.statusCode, 201, pub.body);
  const until = Date.now() + 130000;
  let result;
  do {
    await delay(250);
    result = (
      await app.inject({
        url: "/v1/runs/" + pub.json().run_id,
        headers: { authorization: "Bearer fixture" },
      })
    ).json();
  } while (result.status === "running" && Date.now() < until);
  assert.equal(result.status, "succeeded", result.error);
  assert.deepEqual(
    calls.toSorted((a, b) => a.chat.localeCompare(b.chat)),
    [
      { chat: "-1234", token: "2:catalog", text: "LRP_CATALOG" },
      { chat: "123", token: "1:local", text: "LRP_LOCAL" },
    ],
  );
  console.log(
    "Antigravity invoked the Telegram tool for both manifest and catalog destinations.",
  );
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
