import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { consoleApp } from "../dist/load-mission-console/src/server.js";

test("direct local access reuses only a sole administrator and never issues a session", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "console-local-"));
  const host = "localhost:4280", origin = "http://" + host;
  const options = { data, publicDir: resolve("public"), origin };
  let app = consoleApp(options);
  t.after(async () => {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const restart = async (localNoLogin) => {
    await app.close();
    app = consoleApp({ ...options, localNoLogin });
  };
  const get = (url, headers = {}) =>
    app.inject({ url, headers: { host, ...headers } });
  const post = (url, payload = {}, headers = {}) =>
    app.inject({ method: "POST", url, headers: { host, origin, ...headers }, payload });

  assert.throws(() => consoleApp({
    ...options, localNoLogin: true, origin: "https://console.example.org",
  }), /loopback/);
  assert.equal((await get("/api/session")).json().user, null);
  await restart(true);
  assert.equal((await get("/api/session")).statusCode, 403);
  await restart(false);
  const admin = { name: "Owner", password: randomUUID() };
  const setup = await post("/api/setup", {
    ...admin, code: readFileSync(join(data, "setup-code"), "utf8"),
  });
  assert.equal(setup.statusCode, 200);
  const cookie = setup.headers["set-cookie"].split(";")[0];
  const owner = (await get("/api/session", { cookie })).json().user;
  assert.equal((await get("/api/settings")).statusCode, 401);

  await restart(true);
  const res = await get("/api/session");
  assert.equal(res.headers["set-cookie"], undefined);
  assert.equal(res.json().localNoLogin, true);
  assert.deepEqual(res.json().user, owner);
  assert.equal((await get("/api/settings", { host: "127.0.0.1:4280" })).statusCode, 200);
  const action = "/api/actions/list_runners";
  assert.deepEqual((await post(action, {}, { "sec-fetch-site": "same-origin" })).json(), []);
  for (const headers of [
    { host: "other.example.org" },
    { origin: "https://other.example.org" },
    { origin: "http://127.0.0.1:4280" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ]) {
    assert.equal((await get("/api/session", headers)).statusCode, 403);
    assert.equal((await post(action, {}, headers)).statusCode, 403);
  }
  assert.equal((await app.inject({ method: "POST", url: action, headers: { host }, payload: {} })).statusCode, 403);
  for (const path of ["login", "logout", "setup", "users"])
    assert.equal((await post("/api/" + path, admin)).statusCode, 403);
  assert.equal((await post("/mcp")).statusCode, 401);

  await restart(false);
  assert.equal((await get("/api/session")).json().user, null);
  assert.equal((await post(action)).statusCode, 401);
  assert.equal((await post("/api/login", admin)).statusCode, 200);
  const added = await post("/api/users", { name: "Second", password: randomUUID() }, { cookie });
  assert.equal(added.statusCode, 200);
  await restart(true);
  assert.equal((await get("/api/session")).statusCode, 403);
  assert.equal((await post(action)).statusCode, 403);
});
