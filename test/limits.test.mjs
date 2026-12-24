import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm, link, stat } from "node:fs/promises";
import { join } from "node:path";
import { archive } from "./helpers.mjs";
import { safePath, manifestSchema, telegramToken, ZIP_LIMIT, OUTPUT_LIMIT } from "../dist/contract.js";
import { unpack } from "../dist/bundle.js";
import { execute } from "../dist/execution.js";
import { runEnvironment, protectOutput } from "../dist/environment.js";

test("paths and environment accept their exact maxima, including nonempty components", async () => {
  const max = ["a".repeat(200), "b".repeat(200), "c".repeat(110)].join("/");
  assert.equal(max.length, 512);
  assert.equal(safePath(max), true);
  for (const name of ["", "a//b", "a/", "/x", "..", "a/./b", "a:b", "a\0b", "x".repeat(201), max + "d"])
    assert.equal(safePath(name), false, name);
  const { manifest } = await unpack(archive());
  const env = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["S" + i, "$REF"]));
  assert.equal(manifestSchema.safeParse({ ...manifest, env }).success, true);
  assert.equal(manifestSchema.safeParse({ ...manifest, env: { ...env, EXTRA: "" } }).success, false);
  assert.equal(telegramToken.safeParse("").success, false);
  assert.equal(telegramToken.safeParse("x").success, true);
  assert.throws(() => runEnvironment({ S: "$MISSING" }, {}), { code: "missing_variable" });
  for (const value of [
    { usage: { key: "hidden-value" } },
    { data: { "hidden-value": 0 } },
    { error: "hidden-value" },
    { attachments: [{ name: "hidden-value", bytes: Buffer.alloc(0) }] },
  ]) {
    const out = protectOutput({ status: "succeeded", attachments: [], ...value }, { S: "hidden-value" });
    assert.equal(out.status, "failed");
    assert.deepEqual(out.attachments, []);
    assert.ok(!JSON.stringify(out).includes("hidden-value"));
  }
});

test("ZIP size, inventory digests, case collisions, ambiguous paths and invalid UTF-8 are checked", async () => {
  await assert.rejects(unpack(Buffer.alloc(ZIP_LIMIT)), { code: "invalid_package" });
  await assert.rejects(unpack(Buffer.alloc(ZIP_LIMIT + 1)), { code: "package_too_large" });
  const bytes = archive(),
    { manifest } = await unpack(bytes);
  const files = manifest.files.map((file, i) => (i ? file : { ...file, sha256: "0".repeat(64) }));
  await assert.rejects(unpack(archive(1, { files })), /Invalid inventory/);
  await assert.rejects(unpack(archive(1, { skills: ["agent.md"] })), /skill entrypoint/);
  await assert.rejects(unpack(archive(1, { agent: "raw.md" }, { "raw.md": Buffer.from([255]) })), {
    code: "invalid_package",
  });
  await assert.rejects(unpack(archive(1, {}, { "AGENT.MD": "collision" })), { code: "invalid_package" });
  await assert.rejects(unpack(archive(1, {}, { "notes:a": "bad" })), /Invalid or duplicate/);
  const policy = {
    manifestSchema,
    maxAgentBytes: manifest.files.find((f) => f.path === "agent.md").size_bytes,
  };
  assert.equal((await unpack(bytes, policy)).manifest.agent, "agent.md");
  await assert.rejects(unpack(bytes, { ...policy, maxAgentBytes: policy.maxAgentBytes - 1 }), /exceed/);
});

async function evaluate(zip, write, ctrl = new AbortController()) {
  let last;
  const result = await execute(
    {
      async run(_, cwd) {
        last = cwd;
        await write(cwd, join(cwd, "output"));
        return { status: "succeeded" };
      },
    },
    zip,
    ctrl.signal,
    "unused",
  );
  await assert.rejects(stat(last), { code: "ENOENT" });
  return result;
}
test("outputs enforce cumulative bytes and file counts, discarding partial delivery", async () => {
  const zip = archive();
  const valid = await evaluate(zip, async (_, out) => {
    await mkdir(join(out, "files"));
    await writeFile(join(out, "files/payload.bin"), Buffer.alloc(OUTPUT_LIMIT, 5));
    for (let i = 1; i < 128; i++) await writeFile(join(out, String(i)), "");
  });
  assert.equal(valid.status, "succeeded");
  assert.equal(valid.attachments.length, 128);
  const nested = valid.attachments.find((f) => f.name === "files/payload.bin");
  assert.equal(nested.bytes.length, OUTPUT_LIMIT);
  assert.equal(nested.mime_type, "application/octet-stream");
  for (const write of [
    async (_, out) => {
      await writeFile(join(out, "a"), Buffer.alloc(OUTPUT_LIMIT));
      await writeFile(join(out, "b"), "x");
    },
    async (_, out) => {
      for (let i = 0; i < 129; i++) await writeFile(join(out, String(i)), "");
    },
    async (_, out) => {
      await writeFile(join(out, "a"), "x");
      await link(join(out, "a"), join(out, "b"));
    },
    async (_, out) => {
      await rm(out, { recursive: true });
      await writeFile(out, "file");
    },
    async (cwd, out) => {
      await writeFile(join(out, "a"), "part");
      await writeFile(join(cwd, "result.json"), "{");
    },
  ]) {
    const invalid = await evaluate(zip, write);
    assert.deepEqual(invalid, { status: "failed", error: "Invalid or oversized output", attachments: [] });
  }
});

test("output directory entries have a separate inclusive ceiling", async () => {
  const zip = archive();
  for (const n of [256, 257]) {
    const result = await evaluate(zip, async (_, out) => {
      for (let i = 0; i < n; i++) await mkdir(join(out, String(i)));
    });
    assert.equal(result.status, n === 256 ? "succeeded" : "failed");
    assert.deepEqual(result.attachments, []);
  }
});

test("a thrown or cancelled harness has a bounded diagnostic and no stale output", async () => {
  const zip = archive();
  const failure = await evaluate(zip, () => {
    throw new Error("x".repeat(513));
  });
  assert.equal(failure.status, "failed");
  assert.equal(failure.error, "x".repeat(512));
  const ctrl = new AbortController();
  const stop = await evaluate(
    zip,
    () => {
      ctrl.abort();
      throw "cancelled";
    },
    ctrl,
  );
  assert.equal(stop.status, "interrupted");
  assert.equal(stop.error, "Harness failed");
  await assert.rejects(execute({}, zip, ctrl.signal, "unused"), { name: "AbortError" });
});
