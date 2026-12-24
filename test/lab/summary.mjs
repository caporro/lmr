import fs from "node:fs";
import assert from "node:assert/strict";
const [cov, mut, subset] = process.argv.slice(2).map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
const group = (f) =>
  f.endsWith(".py")
    ? "Client Python"
    : f.endsWith("/console.js")
      ? "Console UI"
      : f.startsWith("load-")
        ? "Console backend"
        : f.includes("adapters/")
          ? "Adattatori"
          : f.match(/\/(main.*|runtime)\.js$/)
            ? "Avvio"
            : "Runner";
const critical = (f) =>
  ["Runner", "Client Python"].includes(group(f)) ||
  /\/(auth|db|missions|operations|runners|server|message-tool|workspace-tools|pi-tools|copilot-tools)\.js$/.test(
    f,
  );
const pct = (n, d) => (d ? n + "/" + d + " (" + ((100 * n) / d).toFixed(2) + "%)" : "—");
const rows = {
  ...Object.groupBy(Object.keys(cov), group),
  Totale: Object.keys(cov),
  Critici: Object.keys(cov).filter(critical),
};
// These thresholds describe the frozen 2026-12-24 builds. Fail closed if sources or tool output drift.
assert.equal(rows.Totale.length, 34, "Unexpected files in coverage");
for (const [files, lines, branches] of [
  [rows.Totale, 3187, 2346],
  [rows.Critici, 2031, 1246],
]) {
  for (const [metric, total] of [
    ["lines", lines],
    ["branches", branches],
  ]) {
    assert.equal(
      files.reduce((sum, f) => sum + cov[f][metric].total, 0),
      total,
      metric + " denominator changed",
    );
  }
}
const statuses = ["killed", "survived", "uncovered", "timeout", "error", "equivalent", "invalid", undefined];
const byId = new Map(mut.sites.map((m) => [m.id, m]));
assert.equal(byId.size, mut.sites.length, "Duplicate mutation ID");
for (const site of mut.sites) {
  assert.ok(cov[site.f], "Source missing from coverage");
  assert.ok(statuses.includes(site.result), "Unknown outcome");
}
const sites = subset
  ? subset.sites.map((before) => {
      const after = byId.get(before.id);
      assert.ok(after && after.key === before.key && after.change === before.change, "Mutation sets differ");
      return after;
    })
  : mut.sites;
const sample = sites.length === 53;
assert.equal(new Set(sites.map((m) => m.id)).size, sample ? 53 : 265);
assert.equal(sites.filter((m) => critical(m.f)).length, sample ? 45 : 181);
console.log(sample ? "Mutation sample (53 sites)" : "Full mutation set (265 sites)");
console.log(
  "| Component | Lines | Branches | Killed | Survived | Uncovered | Timeout | Error | Equivalent | Invalid | Pending |",
);
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const [name, files] of Object.entries(rows)) {
  const ms = sites.filter((m) => files.includes(m.f));
  const sum = (k, v) => files.reduce((t, f) => t + cov[f][k][v], 0);
  const score = (k) => pct(sum(k, "covered"), sum(k, "total"));
  const count = (v) => ms.filter((m) => m.result === v).length;
  console.log(
    "|",
    [
      name,
      score("lines"),
      score("branches"),
      count(undefined) ? "incomplete" : pct(count("killed"), ms.length),
      ...statuses.slice(1).map(count),
    ].join(" | "),
    "|",
  );
}
if (sites.some((m) => !m.result)) process.exitCode = 1;
