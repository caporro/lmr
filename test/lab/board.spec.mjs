import { test, expect } from "@playwright/test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

// Render real public assets with canned responses. All browser traffic stays inside Playwright.
test("board shows the active count, exact quotas and receipt actions and returns to login on expiry", async ({
  page,
}) => {
  test.setTimeout(90000);
  const check = expect.configure({ timeout: 12000 });
  const origin = "http://127.0.0.1:4141";
  const runner = {
    id: "r",
    name: "Local",
    url: "https://fixture.invalid",
    info: { capabilities: { accountLimits: true } },
    missions: 3,
    active: 1,
    limits: {
      limits: [
        {
          provider: "local",
          windows: [
            { id: "instant", duration_minutes: 0, remaining_percent: 0 },
            { id: "short", duration_minutes: 120, remaining_percent: 75 },
          ],
        },
      ],
    },
  };
  const cards = ["In esecuzione", "Sospese", "In coda"].map((status, i) => ({
    id: "job" + i,
    title: "Example " + i,
    status,
    runner_id: "r",
    runner: "Local",
    mode: "manual",
    version: 2,
  }));
  const mission = {
    mission_id: "job0",
    meta: { title: "Example 0" },
    revision: 2,
    files: [{ path: "note.bin", size_bytes: 1 }],
    versions: [],
    installations: [{ runner: "Local", runner_id: "r", version: 2 }],
    attempts: [
      { runner: "r", runner_name: "Local", version: 1, state: "rejected", error: "version_conflict" },
      { runner: "r", runner_name: "Local", version: 2, state: "pending" },
    ],
  };
  const replies = {
    "/api/session": { user: { name: "Tester", admin: 0 }, lanes: cards.map((c) => c.status) },
    "/api/actions/list_runners": [runner],
    "/api/actions/list_missions": cards,
    "/api/actions/get_mission": mission,
    "/api/actions/get_runner": runner,
    "/api/runner-accounts": [],
  };
  let expired = false;
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== origin) return route.abort();
    const path = u.pathname;
    if (["/", "/console.css", "/console.js"].includes(path))
      return route.fulfill({
        path: resolve("load-mission-console/public", path === "/" ? "index.html" : path.slice(1)),
      });
    if (path === "/api/settings")
      return expired
        ? route.fulfill({ status: 401, json: { error: "Expired" } })
        : route.fulfill({ json: { tokens: [{ name: "Local access", id: "t", scope: "read" }] } });
    if (path === "/api/actions/read_mission_file")
      return route.request().postDataJSON().encoding === "base64"
        ? route.fulfill({ json: { content: "/w==", encoding: "base64" } })
        : route.fulfill({ status: 422, json: { error: "Select base64", code: "binary_file" } });
    if (Object.hasOwn(replies, path)) return route.fulfill({ json: replies[path] });
    return route.fulfill({ status: 404, json: {} });
  });
  const go = (view) => page.locator('nav a[href="#' + view + '"]').click();
  await page.goto(origin + "/#missions");
  expect(await page.locator(".stat").filter({ hasText: "Running" }).innerText()).toContain("1");
  await page.locator('[data-action="mission"]').filter({ hasText: "Example 0" }).click();
  await page.locator('[data-path="note.bin"]').click();
  const content = page.getByLabel("Content · base64");
  await check(
    content
      .or(page.getByText("Select base64", { exact: true }))
      .or(page.getByLabel("Username"))
      .first(),
  ).toBeVisible();
  expect(await content.count()).toBe(1);
  expect(await content.inputValue()).toBe("/w==");
  await page.locator('[data-tab="Versions"]').click();
  await check(page.getByText("Publication receipts")).toBeVisible();
  expect(await page.getByRole("button", { name: "Publish after v2" }).count()).toBe(1);
  const retry = page.getByRole("button", { name: "Retry publication" });
  expect(await retry.count()).toBe(1);
  expect(await retry.getAttribute("data-version")).toBe("2");
  expect(await retry.getAttribute("data-runner")).toBe("r");
  await go("runners");
  await page.locator('[data-action="runner-info"]').click();
  const quota = page.locator(".quota");
  expect(await quota.first().innerText()).toContain("instant");
  expect(await quota.first().innerText()).toContain("0% left");
  expect(await quota.last().innerText()).toContain("2h");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await go("settings");
  await check(page.getByText("Local access")).toBeVisible();
  expect(await page.locator("main").innerText()).toContain("Read only");
  await go("missions");
  await check(page.locator(".stats")).toBeVisible();
  expired = true;
  await go("settings");
  const login = page.getByLabel("Username");
  await check(login.or(page.getByText("Could not open this page")).first()).toBeVisible();
  expect(await login.count()).toBe(1);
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
});
