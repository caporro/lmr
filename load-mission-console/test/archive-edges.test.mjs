import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { unpack } from "../../dist/bundle.js";
import { CONTENT_LIMIT, digest } from "../../dist/contract.js";
import { fleetFixture, owner, draft } from "./fake-fleet.mjs";

function packageFiles(content, extra = {}) {
  const files = { "agent.md": Buffer.from("A"), "mission.md": content, ...extra };
  const manifest = {
    format_version: "1.0",
    mission_id: "edge",
    version: 1,
    title: "Edge",
    enabled: true,
    schedule: null,
    workspace: "temporary",
    parameters: {},
    mission: "mission.md",
    agent: "agent.md",
    skills: [],
    assets: [],
    files: Object.entries(files).map(([path, data]) => ({
      path,
      size_bytes: data.length,
      sha256: digest(data),
    })),
  };
  return { "manifest.json": Buffer.from(JSON.stringify(manifest)), ...files };
}
const zip = (files) => Buffer.from(zipSync(files, { level: 1, mtime: new Date(2000, 0, 1) }));
test("ZIP entry limit counts directories, while expanded bytes include the manifest", async () => {
  const entries = packageFiles(Buffer.from("M"));
  for (let i = 3; i < 1024; i++) entries["folder" + i + "/"] = Buffer.alloc(0);
  await assert.doesNotReject(unpack(zip(entries)));
  await assert.rejects(unpack(zip({ ...entries, "extra/": Buffer.alloc(0) })), /Too many ZIP entries/);
  const headerSize = packageFiles(Buffer.from("M"))["manifest.json"].length;
  // Replacing a one-digit size by an eight-digit one adds seven manifest bytes.
  const length = CONTENT_LIMIT - headerSize - 7 - 1;
  const exact = packageFiles(Buffer.alloc(length, 65));
  assert.equal(
    Object.values(exact).reduce((s, data) => s + data.length, 0),
    CONTENT_LIMIT,
  );
  await assert.doesNotReject(unpack(zip(exact)));
  await assert.rejects(
    unpack(zip(packageFiles(Buffer.alloc(length + 1, 65)))),
    /Expanded package exceeds limit/,
  );
});
test("imported draft admits the 512th file and rejects one more without consuming a revision", async (t) => {
  const { missions } = await fleetFixture(t);
  const extra = Object.fromEntries(Array.from({ length: 509 }, (_, i) => ["f" + i, Buffer.alloc(0)]));
  const bytes = zip(packageFiles(Buffer.from("M"), extra));
  await missions.importZip(owner, bytes, "Synthetic");
  const add = (path, revision) =>
    missions.save(owner, "edge", revision, {}, { path, bytes: Buffer.alloc(0) });
  assert.doesNotThrow(() => add("last", 1));
  assert.equal(missions.get(owner, "edge").inventory.length, 512);
  assert.throws(() => add("over", 2), { status: 413 });
  assert.equal(missions.get(owner, "edge").revision, 2);
});
test("draft content limits apply to total file bytes before packaging", async (t) => {
  const { missions } = await fleetFixture(t);
  missions.create(owner, "Title", "Description", "size");
  const add = (path, revision, bytes) => missions.save(owner, "size", revision, {}, { path, bytes });
  assert.doesNotThrow(() => add("data", 1, Buffer.alloc(CONTENT_LIMIT)));
  assert.throws(() => add("extra", 2, Buffer.from("x")), { status: 413 });
  assert.equal(missions.get(owner, "size").revision, 2);
});
test("archived versions accept both parameter endpoints and retry an interrupted freeze", async (t) => {
  const { fleet, rid, missions, handlers } = await fleetFixture(t);
  handlers["GET /parameters"] = () => ({
    parameters: {
      a: { type: "integer", minimum: 0, maximum: 1 },
      b: { type: "integer", minimum: 0, maximum: 1 },
    },
  });
  let rev;
  assert.doesNotThrow(() => {
    rev = draft(missions, { a: 0, b: 1 });
  });
  await assert.doesNotReject(fleet.validate(owner, "job", rev, rid));
  await assert.doesNotReject(
    Promise.all([missions.freeze(owner, "job", rev), missions.freeze(owner, "job", rev)]),
  );
  assert.equal(missions.listVersions(owner, "job").length, 1);
});
