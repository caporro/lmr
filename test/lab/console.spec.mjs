import { test, expect } from "@playwright/test";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { consoleApp } from "../../load-mission-console/dist/load-mission-console/src/server.js";
import { archive } from "../helpers.mjs";

const check = expect.configure({ timeout: 15000 });
test("console revokes an MCP token, imports a ZIP, edits a binary draft and persists schedule changes", async ({
  page,
}) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  const socket = createServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ok));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = "http://127.0.0.1:" + port;
  const data = mkdtempSync(join(tmpdir(), "lrp-browser-"));
  const app = consoleApp({ origin, data, publicDir: resolve("load-mission-console/public") });
  const dialog = page.locator("dialog[open]");
  const click = (name, root = page) => root.getByRole("button", { name, exact: true }).click();
  const go = (view) => page.locator('nav a[href="#' + view + '"]').click();
  const action = (name) => page.locator('[data-action="' + name + '"]').first();
  try {
    await app.listen({ host: "127.0.0.1", port });
    expect((await page.request.get(origin + "/health")).status()).toBe(200);
    const setup = await page.request.post(origin + "/api/setup", {
      headers: { origin },
      data: {
        name: "Tester",
        password: randomUUID(),
        code: readFileSync(join(data, "setup-code"), "utf8").trim(),
      },
    });
    expect(setup.status()).toBe(200);
    await page.goto(origin + "#settings");
    await click("Add origin");
    await dialog.getByLabel("HTTP or HTTPS origin").fill("https://lab.invalid");
    await click("Save", dialog);
    await check(page.locator("main")).toContainText("https://lab.invalid");
    await click("Create token");
    await dialog.getByLabel("Token name").fill("Browser fixture");
    await click("Generate token", dialog);
    const token = await dialog.locator(".secret").textContent();
    const probe = async () =>
      (await page.request.get(origin + "/mcp", { headers: { authorization: "Bearer " + token } })).status();
    expect(await probe()).toBe(405);
    await click("Close", dialog);
    await check(page.locator("main")).toContainText("Read only");
    await click("Revoke");
    await click("Revoke", dialog);
    await check(page.locator("main")).toContainText("No tokens issued");
    expect(await probe()).toBe(401);
    await go("missions");
    await click("Import ZIP");
    await dialog
      .getByLabel("ZIP package")
      .setInputFiles({ name: "draft.zip", mimeType: "application/zip", buffer: archive() });
    await dialog.getByLabel("Short description").fill("Local archive");
    await click("Import", dialog);
    await click("Upload file");
    const bytes = Buffer.from([0xff, 0, 9]);
    await dialog
      .getByLabel("Local file")
      .setInputFiles({ name: "note.bin", mimeType: "application/octet-stream", buffer: bytes });
    await click("Upload", dialog);
    const file = page.locator('[data-path="note.bin"]');
    await file.click();
    await check(page.getByLabel("Content · base64")).toHaveValue(bytes.toString("base64"));
    await click("Delete");
    await click("Delete", dialog);
    await check(file).toHaveCount(0);
    await page.locator('[data-tab="Settings"]').click();
    await page.locator("#metadata summary").click();
    const extra = page.locator('#metadata [name="extra"]');
    await extra.fill('{"unknown":"ignore"}');
    await click("Save settings");
    await check(page.getByText("Unrecognized advanced field.", { exact: true }).first()).toBeVisible();
    await extra.fill("{}");
    for (const mode of ["cron", "at", "immediate", "manual"]) {
      const form = page.locator("#metadata");
      await form.getByLabel("Start mode").selectOption(mode);
      await form.getByLabel("Workspace").selectOption("persistent");
      if (mode === "cron") await form.getByLabel("Cron expression").fill("0 10 * * 1");
      if (mode === "at")
        await form.getByRole("textbox", { name: /Fixed date/ }).fill("2035-01-03T12:00:00+01:00");
      const old = await form.elementHandle();
      const rendered = page.waitForResponse((r) => r.url().endsWith("/get_mission"));
      await click("Save settings");
      const detail = await (await rendered).json();
      expect(detail.meta.workspace).toBe("persistent");
      await old.waitForElementState("hidden");
      await check(form.getByLabel("Start mode")).toHaveValue(mode);
    }
    await go("missions");
    await check(action("mission")).toContainText("Triage");
    const search = page.getByLabel("Search missions");
    await search.fill("absent");
    await check(action("mission")).toHaveCount(0);
    await search.fill("");
    await click("Filters");
    await dialog.getByLabel("Column").selectOption("Bozze");
    await click("Apply", dialog);
    await action("mission").click();
    await check(page.locator("main")).toContainText("Triage");
    await go("runs");
    await check(page.locator("main")).toContainText(/No runs/i);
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
  } finally {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  }
});
