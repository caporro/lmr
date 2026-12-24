import { test as base, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { consoleApp } from "../../load-mission-console/dist/load-mission-console/src/server.js";
import { server } from "../../dist/server.js";
import { archive } from "../helpers.mjs";

const test = base.extend({
  lab: async ({}, use) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lrp-e2e-")));
    const token = randomUUID();
    const state = {
      root,
      token,
      headers: { authorization: "Bearer " + token },
      runs: 0,
      acks: [],
      drop: "",
      bad: false,
    };
    const harness = {
      describe: () => ({ harness: { type: "fixture", version: "1" }, accountLimits: false, runUsage: false }),
      health: async () => "ready",
      inspect: async () => ({ parameters: {} }),
      validate: async () => {},
      run: async (bundle, dir) => {
        state.runs++;
        const bytes = bundle.files.get(bundle.manifest.mission);
        writeFileSync(join(dir, "output", "receipt.txt"), bytes);
        writeFileSync(join(dir, "result.json"), JSON.stringify({ number: state.runs }));
        return { status: "succeeded", text: "Recorded" };
      },
    };
    const runner = server({
      runnerId: "fixture",
      token,
      name: "Local",
      dataDir: join(root, "runner"),
      harness,
      max: 1,
    });
    runner.addHook("onRequest", async (req) => {
      if (req.url === "/v1/outbox/ack") state.acks.push(state.saved?.());
    });
    runner.addHook("onSend", async (req, reply, payload) => {
      if (state.bad && req.url.includes("/attachments/")) return Buffer.alloc(payload.length);
      if (req.method === "POST" && state.drop === req.url) {
        state.drop = "";
        reply.raw.destroy();
      }
      return payload;
    });
    try {
      state.url = await runner.listen({ host: "127.0.0.1", port: 0 });
      await use(state);
    } finally {
      await runner.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
});
test.setTimeout(150000);
const check = expect.configure({ timeout: 15000 });
const api = (lab, path) => lab.url + "/v1/" + path;

test("HTTP retries a lost start, refuses an unauthorized ACK and preserves the same bytes", async ({
  request,
  lab,
}) => {
  const zip = archive(1);
  const post = () =>
    request.post(api(lab, "missions"), {
      headers: { ...lab.headers, "content-type": "application/zip" },
      data: zip,
    });
  expect((await post()).status()).toBe(201);
  expect((await post()).status()).toBe(200);
  const start = () =>
    request.post(api(lab, "missions/triage/run"), {
      headers: lab.headers,
      data: { request_id: "repeat" },
      maxRetries: 0,
    });
  lab.drop = "/v1/missions/triage/run";
  await expect(start()).rejects.toThrow(/socket|reset|closed/i);
  const { run_id } = await (await start()).json();
  const read = async (path) => (await request.get(api(lab, path), { headers: lab.headers })).json();
  await check.poll(async () => (await read("runs/" + run_id)).status).toBe("succeeded");
  expect((await read("runs")).items.map((x) => x.run_id)).toEqual([run_id]);
  const result = (await read("outbox")).items[0];
  const ack = (headers) => request.post(api(lab, "outbox/ack"), { headers, data: { run_id } });
  expect((await ack({})).status()).toBe(401);
  const download = () => request.get(lab.url + result.attachments[0].download_path, { headers: lab.headers });
  const bytes = await (await download()).body();
  expect(bytes.toString()).toBe("Read the provided CSV.");
  writeFileSync(join(lab.root, "copy.txt"), bytes);
  expect(readFileSync(join(lab.root, "copy.txt"))).toEqual(bytes);
  expect((await ack(lab.headers)).status()).toBe(204);
  expect((await ack(lab.headers)).status()).toBe(204);
  expect((await download()).status()).toBe(404);
  expect((await read("outbox")).items).toEqual([]);
  expect(await read("runs/" + run_id)).toEqual(result);
  expect(lab.runs).toBe(1);
});

test("Python entry point retries publication and ACK only after the local files are durable", async ({
  request,
  lab,
}) => {
  const path = resolve("skills/loadmission-runner-client/scripts/lrp.py");
  const cli = async (...args) =>
    JSON.parse(
      (
        await promisify(execFile)("python3", [path, ...args], {
          cwd: lab.root,
          env: {
            ...process.env,
            HOME: lab.root,
            LRP_RUNNERS_FILE: join(lab.root, "registry.json"),
            LAB_TOKEN: lab.token,
            BAD_TOKEN: "wrong",
          },
        })
      ).stdout,
    );
  for (const [alias, key] of [
    ["invalid", "BAD_TOKEN"],
    ["lab", "LAB_TOKEN"],
  ])
    await cli("register", alias, lab.url, "--token-env", key);
  await expect(cli("inspect", "--runner", "invalid")).rejects.toThrow(/401/);
  const zip = join(lab.root, "frozen.zip");
  writeFileSync(zip, archive(1, { schedule: { immediate: true } }));
  const publish = () => cli("publish", zip, "--runner", "lab");
  lab.drop = "/v1/missions";
  await expect(publish()).rejects.toThrow(/lrp:/);
  const { run_id } = await publish();
  expect((await publish()).run_id).toBe(run_id);
  const dest = join(lab.root, "lrp-results", "fixture", run_id);
  lab.saved = () => [
    JSON.parse(readFileSync(join(dest, "result.json"))).run_id,
    readFileSync(join(dest, "attachments/receipt.txt"), "utf8"),
  ];
  const collect = () => cli("collect", run_id, "--runner", "lab", "--wait", "20");
  lab.bad = true;
  await expect(collect()).rejects.toThrow(/verification failed/);
  expect(lab.acks).toEqual([]);
  lab.bad = false;
  lab.drop = "/v1/outbox/ack";
  await expect(collect()).rejects.toThrow(/lrp:/);
  expect(lab.acks).toEqual([[run_id, "Read the provided CSV."]]);
  expect((await collect()).directory).toBe(dest);
  expect(lab.acks).toEqual([lab.saved(), lab.saved()]);
  expect(lab.runs).toBe(1);
  expect((await (await request.get(api(lab, "outbox"), { headers: lab.headers })).json()).items).toEqual([]);
});

async function capture(page) {
  if (process.env.LAB_DATA)
    writeFileSync(
      join(process.env.LAB_DATA, "cov-" + randomUUID() + ".json"),
      JSON.stringify(await page.evaluate(() => globalThis.__coverage__)),
    );
  if (process.env.LAB_TRACE)
    appendFileSync(
      process.env.LAB_TRACE,
      await page.evaluate(() => [...(globalThis.__lrpProbes ?? [])].join("\n") + "\n"),
    );
}

test("browser reopens a draft, publishes it and downloads its archived result after restart", async ({
  page,
  lab,
}) => {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ok));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = "http://127.0.0.1:" + port,
    data = join(lab.root, "console");
  let app;
  async function open() {
    app = consoleApp({ origin, data, publicDir: resolve("load-mission-console/public") });
    await app.listen({ port, host: "127.0.0.1" });
    expect((await page.request.get(origin + "/health")).status()).toBe(200);
  }
  page.setDefaultTimeout(15000);
  const dialog = page.locator("dialog[open]");
  const action = (a) => page.locator('[data-action="' + a + '"]').first();
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const confirm = async (name) => {
    await button(name, dialog).click();
    await check(dialog).toHaveCount(0);
  };
  const go = (name) => page.locator('nav a[href="#' + name + '"]').click();
  const password = randomUUID();
  const content = "Città · report 42";
  try {
    await open();
    await page.goto(origin);
    await page.getByLabel("Setup code").fill(readFileSync(join(data, "setup-code"), "utf8").trim());
    await page.getByLabel("Username").fill("Administrator");
    await page.getByLabel("Password").fill(password);
    await click("Create administrator");
    await go("settings");
    await click("Add user");
    await dialog.getByLabel("Username").fill("Other");
    await dialog.getByLabel("Password").fill(password);
    await confirm("Create user");
    await go("runners");
    await click("Connect runner");
    await dialog.getByLabel("Runner name").fill("Local");
    await dialog.getByLabel("LRP endpoint").fill(lab.url);
    await dialog.getByLabel("Management token").fill(lab.token);
    await confirm("Connect");
    await click("Details");
    await check(dialog).toContainText("Models");
    await button("Close", dialog).click();
    await go("missions");
    await click("New mission");
    await dialog.getByLabel("Title").fill("Local review");
    await dialog.getByLabel("Short description").fill("Draft from the browser");
    await confirm("Create draft");
    for (const [path, text] of [
      ["mission.md", content],
      ["agent.md", "Fixture"],
    ]) {
      await click("Add file");
      await page.getByLabel("Path in package").fill(path);
      await page.getByLabel("Content", { exact: true }).fill(text);
      await click("Save file");
      await check(page.locator('[data-path="' + path + '"]')).toBeVisible();
    }
    await capture(page);
    await page.reload();
    await page.locator('[data-path="mission.md"]').click();
    await check(page.getByLabel("Content", { exact: true })).toHaveValue(content);
    const tab = (name) => page.locator('[data-tab="' + name + '"]').click();
    await tab("Settings");
    await check(page.locator("#metadata")).toBeVisible();
    await tab("Manifest");
    await check(page.locator("main pre")).toContainText("agent.md");
    await click("Validate");
    await confirm("Validate");
    await click("Publish");
    await confirm("Publish");
    await check(page.locator("main")).toContainText("Publication confirmed");
    await tab("Versions");
    await check(page.locator("main")).toContainText("Confirmed");
    await tab("Installations");
    await click("Suspend");
    await confirm("Confirm");
    await click("Re-enable");
    await confirm("Confirm");
    await click("Start run");
    await confirm("Start");
    await go("runs");
    await check
      .poll(
        async () =>
          (await (await page.request.get(api(lab, "outbox"), { headers: lab.headers })).json()).items.length,
      )
      .toBe(1);
    await click("Refresh");
    await check(page.locator("table")).toContainText("Ready to collect");
    await action("run").click();
    await click("Collect result");
    await check(page.locator("main")).toContainText("ACK confirmed");
    const link = page.getByRole("link", { name: "Download" });
    const url = origin + (await link.getAttribute("href"));
    expect(await (await page.request.get(url)).text()).toBe(content);
    await capture(page);
    await app.close();
    await open();
    await page.reload();
    await check(link).toBeVisible();
    const downloading = page.waitForEvent("download");
    await link.click();
    expect(readFileSync(await (await downloading).path(), "utf8")).toBe(content);
    await click("Sign out");
    await page.getByLabel("Username").fill("Other");
    await page.getByLabel("Password").fill(password);
    await click("Sign in");
    await check(page.locator(".account")).toContainText("Other");
    expect((await page.request.get(url)).status()).toBe(404);
    expect(lab.runs).toBe(1);
    await capture(page);
  } finally {
    await app?.close();
  }
});
