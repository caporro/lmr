import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../dist/load-mission-console/src/db.js";
import { Operations } from "../dist/load-mission-console/src/operations.js";
export const user = { id: "owner", admin: 1, name: "Owner" };
export const owner = user.id;
export const url = "https://runner.invalid";
export const rejected = (status) => Response.json({ error: { code: "fixture_error" } }, { status });
export async function fleetFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "fleet-"));
  const db = new Storage(root);
  const ops = new Operations(db);
  t.after(() => {
    if (db.sql.isOpen) db.sql.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.run("INSERT INTO users VALUES(?,?,?,?)", owner, user.name, "unused", 1);
  const info = {
    id: "remote",
    protocolVersion: "1.0",
    harness: { type: "fixture" },
    capabilities: { workspaceModes: ["temporary"], startModes: ["manual"], accountLimits: true },
  };
  const calls = [];
  const handlers = {
    "GET /info": () => info,
    "GET /health": () => ({ status: "idle" }),
    "GET /parameters": () => ({ parameters: {} }),
    "GET /missions": () => ({ items: [] }),
    "GET /runs": () => ({ items: [] }),
    "GET /outbox": () => ({ items: [] }),
  };
  t.mock.method(globalThis, "fetch", async (raw, options) => {
    const u = new URL(raw),
      key = options.method + " " + u.pathname.slice(3);
    if (
      u.origin !== url ||
      options.headers.authorization !== "Bearer fixture" ||
      options.redirect !== "error"
    )
      throw Error("Unexpected destination or authorization");
    calls.push(key);
    if (!handlers[key]) throw Error("Missing stub " + key);
    const value = await handlers[key](u.searchParams, options.body);
    return value instanceof Response ? value : Response.json(value);
  });
  const { runner_id: rid } = await ops.fleet.register(user, url, "fixture", "Local");
  calls.length = 0;
  return { db, ops, fleet: ops.fleet, missions: ops.missions, rid, calls, handlers, info };
}
export function draft(missions, parameters = {}) {
  let { revision } = missions.create(owner, "Title", "Description", "job");
  for (const path of ["mission.md", "agent.md"])
    ({ revision } = missions.save(
      owner,
      "job",
      revision,
      { parameters },
      { path, bytes: Buffer.from("Synthetic content") },
    ));
  return revision;
}
