import test from "node:test";
import { unzipSync, zipSync } from "fflate";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { server } from "../../dist/server.js";
import { consoleApp } from "../dist/load-mission-console/src/server.js";

test("sessions, isolation and a complete MCP → LRP → archive lifecycle", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "console-tests-"));
  const token = randomUUID();
  const harness = {
    describe: () => ({
      harness: { type: "fixture", version: "1" },
      runUsage: false,
      accountLimits: false,
    }),
    inspect: async () => ({
      parameters: {
        model: { type: "string", required: true, options: ["local"] },
      },
    }),
    health: async () => "ready",
    validate: async (p) => assert.equal(p.model, "local"),
    run: async (bundle, dir) => {
      await delay(200);
      const contents = bundle.files.get("mission.md");
      writeFileSync(join(dir, "output", "report.txt"), contents);
      return { status: "succeeded", text: "Fatto" };
    },
  };
  const makeRunner = async (suffix) => {
    const r = server({
      dataDir: join(root, "runner" + suffix),
      runnerId: "runner" + suffix,
      name: "Fixture " + suffix,
      harness,
      max: 1,
      token,
    });
    await r.listen({ host: "127.0.0.1", port: 0 });
    return r;
  };
  const first = await makeRunner("A"),
    second = await makeRunner("B");
  let origin, consoleServer;
  const data = join(root, "console"),
    publicDir = resolve(import.meta.dirname, "../public");
  const open = async () => {
    // Use an ephemeral loopback port; getPort chooses an available local port before constructing the origin.
    if (!origin) {
      const { createServer } = await import("node:net");
      const socket = createServer();
      await new Promise((d) => socket.listen(0, "127.0.0.1", d));
      origin = "http://127.0.0.1:" + socket.address().port;
      await new Promise((d) => socket.close(d));
    }
    consoleServer = consoleApp({ data, publicDir, origin });
    await consoleServer.listen({
      host: "127.0.0.1",
      port: Number(new URL(origin).port),
    });
  };
  await open();
  t.after(async () => {
    await Promise.all([consoleServer.close(), first.close(), second.close()]);
    rmSync(root, { recursive: true, force: true });
  });
  const call = (path, body, cookie = "", extra = {}) =>
    fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function result(res, code = 200) {
    assert.equal(res.status, code, res.ok ? "" : await res.clone().text());
    return res.json();
  }
  const admin = { name: "Owner", password: randomUUID() },
    other = { name: "Operator", password: randomUUID() };
  let owner,
    bob,
    reader,
    writer,
    mission = "sample",
    revision = 1,
    ra,
    rb,
    run,
    raw,
    archive1;
  const action = (name, args, cookie = owner) =>
    call("/api/actions/" + name, args, cookie);
  const mcp = async (token) => {
    const c = new Client({ name: "local-test", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }),
    );
    t.after(() => c.close());
    return c;
  };
  const tool = async (c, name, args) => {
    const out = await c.callTool({ name, arguments: args });
    assert.ok(!out.isError, out.content[0]?.text);
    return JSON.parse(out.content[0].text);
  };
  await t.test(
    "bootstrap, same-origin protection, independent users, token scopes and revocation",
    async () => {
      await result(await call("/api/setup", { ...admin, code: "wrong" }), 403);
      const setup = await call("/api/setup", {
        ...admin,
        code: readFileSync(join(data, "setup-code"), "utf8"),
      });
      await result(setup);
      owner = setup.headers.getSetCookie()[0].split(";")[0];
      await result(
        await call("/api/users", other, owner, {
          origin: "https://elsewhere.invalid",
        }),
        403,
      );
      await result(await call("/api/users", other, owner));
      const login = await call("/api/login", other);
      await result(login);
      bob = login.headers.getSetCookie()[0].split(";")[0];
      await result(
        await call(
          "/api/users",
          { name: "Third", password: randomUUID() },
          bob,
        ),
        403,
      );
      const ro = await result(
        await call("/api/tokens", { name: "read", scope: "read" }, owner),
      );
      reader = await mcp(ro.token);
      const rw = await result(
        await call("/api/tokens", { name: "agent", scope: "write" }, owner),
      );
      raw = rw.token;
      writer = await mcp(raw);
      assert.equal((await writer.listTools()).tools.length, 18);
      assert.ok(
        !(await reader.listTools()).tools.some(
          (x) => x.name === "publish_mission",
        ),
      );
      assert.ok(
        (
          await reader.callTool({
            name: "create_mission",
            arguments: { title: "X", description: "Y" },
          })
        ).isError,
      );
      assert.equal((await call("/mcp", {}, owner)).status, 401);
      assert.equal(
        (
          await call("/api/settings", undefined, "", {
            authorization: "Bearer " + raw,
          })
        ).status,
        401,
      );
      await result(await call("/api/tokens/" + ro.id + "/revoke", {}, owner));
      await assert.rejects(() => reader.listTools());
    },
  );
  await t.test(
    "runner identity, model catalog and per-user access",
    async () => {
      const endpoint = (r) => "http://127.0.0.1:" + r.server.address().port;
      const target = { url: endpoint(first), token, name: "Primo" };
      await result(await call("/api/runners", target, bob), 403);
      ra = (await result(await call("/api/runners", target, owner))).runner_id;
      rb = (
        await result(
          await call(
            "/api/runners",
            { ...target, url: endpoint(second), name: "Secondo" },
            owner,
          ),
        )
      ).runner_id;
      await result(await call("/api/origins", { url: endpoint(first) }, owner));
      await result(await call("/api/runners", target, bob), 409);
      const runners = await tool(writer, "list_runners", { refresh: true });
      assert.equal(runners.length, 2);
      assert.equal(runners[0].health.status, "idle");
      assert.ok(!JSON.stringify(runners).includes(token));
    },
  );
  await t.test(
    "dated account checks belong to the runner owner and stay outside MCP",
    async () => {
      const observed = {
        remote_id: "runnerA",
        url: "http://127.0.0.1:" + first.server.address().port,
        email: "fixture@example.com",
        plan: "Example plan",
        verified_at: "2025-01-01T10:00:00.000Z",
      };
      const record = (input) =>
        spawnSync(process.execPath, [
          resolve(import.meta.dirname, "../dist/load-mission-console/src/record-account.js"),
        ], {
          env: { ...process.env, DATA_DIR: data },
          input: JSON.stringify(input),
          encoding: "utf8",
        });
      const accounts = (cookie) => call("/api/runner-accounts", undefined, cookie);
      await result(await accounts(""), 401);
      assert.notEqual(record({ ...observed, url: "https://other.invalid" }).status, 0);
      assert.deepEqual(await result(await accounts(owner)), []);
      const imported = record(observed);
      assert.equal(imported.status, 0, imported.stderr);
      assert.notEqual(record({ ...observed, verified_at: "2024-01-01T10:00:00Z" }).status, 0);
      await tool(writer, "get_runner", { runner_id: ra, refresh: true, limits: true });
      assert.deepEqual(await result(await accounts(owner)), [{
        runner: ra, email: observed.email, plan: observed.plan, verified_at: observed.verified_at,
      }]);
      assert.deepEqual(await result(await accounts(bob)), []);
      assert.ok(!JSON.stringify(await tool(writer, "list_runners", {})).includes(observed.email));
      assert.ok(!JSON.stringify(await tool(writer, "get_runner", { runner_id: ra })).includes(observed.email));
    },
  );
  await t.test(
    "three whole files over MCP, optimistic revisions and path validation",
    async () => {
      const common = { mission_id: mission };
      const d = await tool(writer, "create_mission", {
        ...common,
        title: "Controllo consegne",
        description: "Verifica di collaudo locale.",
      });
      assert.equal(d.revision, revision);
      for (const [path, content] of [
        ["mission.md", "Prima versione"],
        ["agent.md", "Agente di test"],
        ["assets/example.bin", "AH//"],
      ]) {
        ({ revision } = await tool(writer, "put_mission_file", {
          ...common,
          revision,
          path,
          content,
          encoding: path.endsWith(".bin") ? "base64" : "utf8",
        }));
      }
      assert.deepEqual(
        (await result(await action("get_mission", common))).files.map(
          (f) => f.path,
        ),
        ["agent.md", "assets/example.bin", "mission.md"],
      );
      assert.equal(
        (
          await tool(writer, "read_mission_file", {
            ...common,
            path: "assets/example.bin",
            encoding: "base64",
          })
        ).content,
        "AH//",
      );
      const binary = await result(
        await action("read_mission_file", {
          ...common,
          path: "assets/example.bin",
        }),
        422,
      );
      assert.equal(binary.code, "binary_file");
      await result(
        await action("put_mission_file", {
          ...common,
          path: "../bad",
          content: "x",
          revision,
        }),
        422,
      );
      await result(
        await action("update_mission", {
          ...common,
          revision: 1,
          changes: { title: "Stale" },
        }),
        409,
      );
      await result(await action("get_mission", common, bob), 404);
      await result(
        await action("validate_mission", {
          ...common,
          revision,
          runner_id: ra,
        }),
        422,
      );
      ({ revision } = await tool(writer, "update_mission", {
        ...common,
        revision,
        changes: { parameters: { model: "local" } },
      }));
      assert.equal(
        (
          await tool(writer, "validate_mission", {
            ...common,
            runner_id: ra,
            revision,
          })
        ).valid,
        true,
      );
    },
  );
  await t.test(
    "immutable ZIP, published receipts, per-runner dirty state and import",
    async () => {
      const args = { mission_id: mission, revision, runner_id: ra };
      const receipt = await result(await action("publish_mission", args));
      assert.equal(receipt.version, 1);
      assert.deepEqual(receipt, await tool(writer, "publish_mission", args));
      const url = "/api/archive/sample/1";
      archive1 = Buffer.from(
        await (await call(url, undefined, owner)).arrayBuffer(),
      );
      const imported = await fetch(
        origin + "/api/import?description=Importata",
        {
          method: "POST",
          headers: { cookie: bob, "content-type": "application/zip" },
          body: archive1,
        },
      );
      await result(imported);
      assert.equal(
        (
          await result(
            await action("get_mission", { mission_id: mission }, bob),
          )
        ).meta.description,
        "Importata",
      );
      await tool(writer, "publish_mission", {
        mission_id: mission,
        runner_id: rb,
        version: 1,
      });
      for (const content of [
        "Modificata",
        "Prima versione",
        "Seconda versione",
      ]) {
        ({ revision } = await tool(writer, "put_mission_file", {
          mission_id: mission,
          revision,
          path: "mission.md",
          content,
        }));
        const cards = await tool(writer, "list_missions", {});
        assert.equal(cards.length, 2);
        assert.equal(cards[0].dirty, content !== "Prima versione");
      }
      ({ revision } = await tool(writer, "delete_mission_file", {
        mission_id: mission,
        revision,
        path: "assets/example.bin",
      }));
      const d = await result(
        await action("get_mission", { mission_id: mission, runner_id: ra }),
      );
      assert.deepEqual(d.diff.changed, ["mission.md"]);
      assert.deepEqual(d.diff.removed, ["assets/example.bin"]);
      assert.equal(
        (await result(await action("publish_mission", { ...args, revision })))
          .version,
        2,
      );
      const cards = await tool(writer, "list_missions", {});
      assert.equal(cards.find((x) => x.runner_id === ra).dirty, false);
      assert.equal(cards.find((x) => x.runner_id === rb).dirty, true);
      assert.equal(
        (
          await tool(writer, "read_mission_file", {
            mission_id: mission,
            path: "mission.md",
            version: 1,
          })
        ).content,
        "Prima versione",
      );
      assert.deepEqual(
        Buffer.from(await (await call(url, undefined, owner)).arrayBuffer()),
        archive1,
      );
    },
  );
  await t.test(
    "idempotent start, console shutdown during execution, durable output before ACK",
    async () => {
      const args = {
        mission_id: mission,
        runner_id: ra,
        request_id: randomUUID(),
      };
      ({ run_id: run } = await tool(writer, "start_mission", args));
      assert.equal((await tool(writer, "start_mission", args)).run_id, run);
      await consoleServer.close();
      const deadline = performance.now() + 15000;
      let status;
      do {
        status = (await first.inject({
          url: "/v1/runs/" + run,
          headers: { authorization: "Bearer " + token },
        })).json().status;
        if (status !== "running") break;
        await delay(20);
      } while (performance.now() < deadline);
      assert.equal(status, "succeeded");
      await open();
      const c = await mcp(raw);
      const cards = await tool(c, "list_runners", { refresh: true });
      assert.equal(cards.length, 2);
      const done = await tool(c, "get_run", { runner_id: ra, run_id: run });
      assert.equal(done.status, "succeeded");
      assert.equal(done.mission_version, 2);
      assert.equal(
        (
          await first.inject({
            url: "/v1/outbox",
            headers: { authorization: "Bearer " + token },
          })
        ).json().items.length,
        1,
      );
      const [saved, again] = await Promise.all([
        tool(c, "collect_run_result", { runner_id: ra, run_id: run }),
        tool(c, "collect_run_result", { runner_id: ra, run_id: run }),
      ]);
      assert.ok(saved.acked && again.acked);
      assert.equal(
        (
          await first.inject({
            url: "/v1/outbox",
            headers: { authorization: "Bearer " + token },
          })
        ).json().items.length,
        0,
      );
      const key = saved.attachments[0].id;
      assert.equal(
        (
          await tool(c, "read_run_attachment", {
            runner_id: ra,
            run_id: run,
            attachment_id: key,
            encoding: "utf8",
          })
        ).content,
        "Seconda versione",
      );
      assert.equal(
        await (
          await call(
            "/api/attachments/" + ra + "/" + run + "/" + key,
            undefined,
            owner,
          )
        ).text(),
        "Seconda versione",
      );
      assert.equal(
        (
          await call(
            "/api/attachments/" + ra + "/" + run + "/" + key,
            undefined,
            bob,
          )
        ).status,
        404,
      );
      const runs = await tool(c, "list_runs", {
        runner_id: ra,
        version: 2,
        status: "succeeded",
      });
      assert.equal(runs[0].run_id, run);
      assert.equal(runs[0].outbox, false);
    },
  );
  await t.test(
    "fixed-date mission starts while the console is stopped and appears on reopening",
    async () => {
      const at = new Date(Date.now() + 2000).toISOString();
      ({ revision } = await tool(writer, "update_mission", {
        mission_id: mission,
        revision,
        changes: { schedule: { at } },
      }));
      const { version } = await tool(writer, "publish_mission", {
        mission_id: mission,
        runner_id: rb,
        revision,
      });
      const before = await tool(writer, "list_missions", { runner_id: rb });
      assert.equal(before[0].status, "In attesa");
      await consoleServer.close();
      let run;
      try {
        const until = Date.now() + 10000;
        do {
          await delay(80);
          run = (
            await second.inject({
              url: "/v1/runs",
              headers: { authorization: "Bearer " + token },
            })
          )
            .json()
            .items.find((r) => r.mission_version === version);
        } while (run?.status !== "succeeded" && Date.now() < until);
        assert.equal(run?.status, "succeeded");
        assert.ok(Date.parse(run.started_at) >= Date.parse(at));
      } finally {
        await open();
      }
      await tool(writer, "get_runner", { runner_id: rb, refresh: true });
      assert.equal(
        (await tool(writer, "list_missions", { runner_id: rb }))[0].status,
        "Concluse",
      );
      const saved = await tool(writer, "collect_run_result", {
        runner_id: rb,
        run_id: run.run_id,
      });
      assert.ok(saved.acked);
    },
  );
  await t.test("trigger, suspension and offline snapshot", async () => {
    const args = { mission_id: mission, runner_id: ra };
    const tkn = await result(
      await call("/api/triggers", { ...args, enabled: true }, owner),
    );
    assert.ok(tkn.token);
    assert.equal(
      (await tool(writer, "list_missions", { mode: "api_trigger" }))[0].status,
      "In attesa",
    );
    await tool(writer, "set_mission_enabled", { ...args, enabled: false });
    assert.equal(
      (await tool(writer, "list_missions", { runner_id: ra }))[0].status,
      "Sospese",
    );
    await result(
      await call("/api/triggers", { ...args, enabled: false }, owner),
    );
    await tool(writer, "set_mission_enabled", { ...args, enabled: true });
    await second.close();
    const r = await tool(writer, "get_runner", {
      runner_id: rb,
      refresh: true,
    });
    assert.ok(r.error);
    assert.ok(r.seen);
    assert.ok(
      (await tool(writer, "list_missions", { runner_id: rb }))[0].offline,
    );
  });
  await t.test(
    "external publication requires a confirmed version before replacing it",
    async () => {
      const files = unzipSync(archive1);
      const external = {
        ...JSON.parse(Buffer.from(files["manifest.json"]).toString()),
        version: 8,
        title: "Versione esterna",
      };
      files["manifest.json"] = Buffer.from(JSON.stringify(external));
      assert.equal(
        (
          await first.inject({
            method: "PUT",
            url: "/v1/missions/" + mission,
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/zip",
            },
            payload: Buffer.from(zipSync(files)),
          })
        ).statusCode,
        200,
      );
      const params = { mission_id: mission, runner_id: ra, revision };
      await result(await action("publish_mission", params), 409);
      const card = (await tool(writer, "list_missions", { runner_id: ra }))[0];
      assert.equal(card.version, 8);
      assert.equal(card.confirmed_version, 2);
      assert.ok(card.observed_only);
      await result(
        await action("publish_mission", { ...params, after_version: 7 }),
        409,
      );
      assert.equal(
        (await tool(writer, "publish_mission", { ...params, after_version: 8 }))
          .version,
        9,
      );
      assert.equal(
        (
          await tool(writer, "get_mission", {
            mission_id: mission,
            compare_version: 1,
          })
        ).comparison_version,
        1,
      );
    },
  );
});
