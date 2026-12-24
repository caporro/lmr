import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { consoleApp } from "../dist/load-mission-console/src/server.js";
import { encode, decode } from "../dist/load-mission-console/src/missions.js";
import { fleetFixture, owner, draft } from "./fake-fleet.mjs";

function local(t) {
  const data = mkdtempSync(join(tmpdir(), "access-"));
  const host = "localhost:4132",
    origin = "http://" + host;
  const app = consoleApp({ data, publicDir: resolve("public"), origin });
  t.after(async () => {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const post = (path, payload = {}, cookie = "", headers = {}) =>
    app.inject({
      method: "POST",
      url: "/api/" + path,
      headers: { host, origin, cookie, ...headers },
      payload,
    });
  return { app, data, post, host };
}
test("login attempts are scoped to a minute and rejected before any account exists", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const { post } = local(t);
  for (let i = 0; i < 30; i++) assert.equal((await post("login")).statusCode, 422);
  assert.equal((await post("login")).statusCode, 429);
  t.mock.timers.tick(59999);
  assert.equal((await post("login")).statusCode, 429);
  t.mock.timers.tick(2);
  assert.equal((await post("login")).statusCode, 422);
});

test("setup is single-use, session expires in seven days and logout invalidates a new cookie", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 });
  const { app, data, post, host } = local(t);
  const credentials = { name: "Admin", password: randomUUID() };
  const setup = { ...credentials, code: readFileSync(join(data, "setup-code"), "utf8").trim() };
  assert.equal((await post("setup", { ...setup, code: randomUUID() })).statusCode, 403);
  const response = await post("setup", setup);
  assert.equal(response.statusCode, 200);
  const cookie = response.headers["set-cookie"].split(";")[0];
  assert.equal((await post("setup", setup)).statusCode, 409);
  assert.equal((await post("users", credentials, cookie)).statusCode, 409);
  assert.equal((await post("login", { ...credentials, password: randomUUID() })).statusCode, 401);
  const settings = (c) => app.inject({ url: "/api/settings", headers: { host, cookie: c } });
  t.mock.timers.tick(7 * 86400000 - 1);
  assert.equal((await settings(cookie)).statusCode, 200);
  t.mock.timers.tick(1);
  assert.equal((await settings(cookie)).statusCode, 401);
  const renewed = (await post("login", credentials)).headers["set-cookie"].split(";")[0];
  assert.notEqual(renewed, cookie);
  assert.equal((await post("logout", {}, renewed)).statusCode, 200);
  assert.equal((await settings(renewed)).statusCode, 401);
});

test("MCP authentication challenges are specific to HTTP 401 and internal failures hide diagnostics", async (t) => {
  const { app, post, host } = local(t);
  app.get("/fault", async () => {
    throw Error("private-marker");
  });
  const log = t.mock.method(app.log, "error", () => {});
  const api = await post("tokens");
  assert.equal(api.statusCode, 401);
  assert.equal(api.headers["www-authenticate"], undefined);
  const mcp = await app.inject({ url: "/mcp", headers: { host } });
  assert.equal(mcp.statusCode, 401);
  assert.equal(mcp.headers["www-authenticate"], "Bearer");
  assert.equal((await post("login", "text")).statusCode, 415);
  assert.equal((await post("login", {}, "", { "sec-fetch-site": "cross-site" })).statusCode, 403);
  assert.equal(log.mock.callCount(), 0);
  const failure = await app.inject({ url: "/fault", headers: { host } });
  assert.equal(failure.statusCode, 500);
  assert.equal(failure.json().error, "Internal console error.");
  assert.equal(log.mock.callCount(), 1);
  assert.ok(!JSON.stringify(log.mock.calls[0].arguments).includes("private-marker"));
});

test("draft edits preserve the previous revision after file conflicts, copy failure or stale writers", async (t) => {
  const { missions: m } = await fleetFixture(t);
  const rev = draft(m);
  const edit = (path, bytes = Buffer.from("content")) => m.save(owner, "job", rev, {}, { path, bytes });
  assert.throws(() => edit("absent", null), { status: 404 });
  for (const path of ["Agent.MD", "mission.md/note"]) assert.throws(() => edit(path), { status: 422 });
  assert.throws(() => decode("!", "base64"), { status: 422 });
  assert.throws(() => encode(Buffer.from([0xff]), "utf8"), { code: "binary_file" });
  assert.deepEqual(decode(encode(Buffer.from([0xff]), "base64"), "base64"), Buffer.from([0xff]));
  const before = m.get(owner, "job");
  assert.deepEqual(
    before.inventory.map((f) => f.path),
    ["agent.md", "mission.md"],
  );
  const current = edit("asset.bin");
  assert.throws(() => edit("other"), { status: 409 });
  const d = m.get(owner, "job");
  assert.equal(d.revision, current.revision);
  unlinkSync(join(m.dir(owner, "job", d.folder), "asset.bin"));
  assert.throws(() => m.save(owner, "job", current.revision, {}, { path: "new", bytes: Buffer.from("x") }), {
    code: "ENOENT",
  });
  assert.deepEqual(m.get(owner, "job"), d);
  await assert.rejects(m.file(owner, "job", "new"), { status: 404 });
});
