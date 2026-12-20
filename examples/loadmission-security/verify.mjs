// Exercise LRP unpacking, env bindings, persistent workspace and delivery offline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dist = resolve(process.argv[3] || "dist");
const { unpack } = await import(pathToFileURL(join(dist, "bundle.js")));
const { execute } = await import(pathToFileURL(join(dist, "execution.js")));
const zip = await readFile(process.argv[2]);
const { manifest } = await unpack(zip);
assert.equal(manifest.enabled, false);
assert.equal(manifest.workspace, "persistent");
assert.deepEqual(manifest.schedule, {cron: "5 9 * * *", timezone: "Europe/Rome"});
assert.ok(!manifest.channels && !manifest.allowed_destinations);
assert.deepEqual(manifest.files.map(f => f.path), ["agent.md", "findings.py", "mission.md", "scan.py"]);
const root = await mkdtemp(join(tmpdir(), "audit-lrp-"));
const refs = {
  LM_AUDIT_TARGET: JSON.stringify({
    host: "demo", service: "demo", repository: "demo/example", image: "demo/example",
    browser: "test/browser",
    known: {date: "2026-01-01", version: "v1.0.0", commit: "a".repeat(40), digest: "sha256:" + "b".repeat(64)}
  }),
  LM_AUDIT_CONTENTS: "", LM_AUDIT_GHCR_TOKEN: "", LM_AUDIT_GHCR_USER: "dummy-account"
};
try {
  const agent = {
    async run(bundle, cwd, signal, env) {
      const proc = spawnSync("python3", ["package/scan.py"], {
        cwd, signal, env: {PATH: process.env.PATH, ...env}, encoding: "utf8", timeout: 15000
      });
      assert.equal(proc.status, 2, proc.stderr);
      return { status: "succeeded", text: "Valutazione AI simulata" };
    }
  };
  for (let i = 0; i < 2; i++) {
    const run = await execute(agent, zip, new AbortController().signal, root, refs);
    assert.equal(run.status, "succeeded", run.error);
    assert.equal(run.data.coverage, "incompleta");
    assert.equal(run.data.basis, "ghcr");
    assert.equal(run.data.selected, null);
    assert.equal(Object.keys(run.data.scans).length, 4);
    assert.ok(Object.values(run.data.scans).every(s => s.status === "mancante"));
    assert.deepEqual(run.attachments.map(a => a.name).sort(), ["findings.json", "report.md"]);
  }
  console.log("LRP 1.0 · ZIP, due esecuzioni simulate senza credenziali, esito parziale e allegati verificati");
} finally {
  await rm(root, {recursive: true, force: true});
}
