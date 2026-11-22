#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("gemini-pro\tGemini Pro\ngemini-flash-low\tGemini Flash (Low)");
} else if (args[0] === "--print" && args[1] === "/usage") {
  assert.equal(args[args.indexOf("--output-format") + 1], "json");
  const groups = [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.625, reset_time: "2026-12-01T10:00:00Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0 },
    ] },
    { name: "Claude and GPT models", buckets: [{ id: "third-party", window: "other" }] },
  ];
  console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }));
} else {
  const sandbox = args.includes("--sandbox");
  const policy = JSON.parse(args[args.indexOf("--settings") + 1]);
  if (existsSync("package/expected-mode.txt"))
    assert.equal(sandbox ? "antigravity" : "container", readFileSync("package/expected-mode.txt", "utf8"));
  if (sandbox) assert.equal(policy.toolPermission, "proceed-in-sandbox");
  else {
    assert.equal(policy.enableTerminalSandbox, false);
    assert.equal(policy.toolPermission, "request-review");
    const commands = policy.permissions.allow.filter(rule => rule.startsWith("command("));
    assert.deepEqual(commands, ["command(regex:(python3|node|sh|bash) (package|scripts)/.+)"]);
  }
  assert(!args.includes("--dangerously-skip-permissions"));
  assert(args.includes("--agent"));
  assert.match(readFileSync(".agents/agents/lrp-mission.md", "utf8"), /\brun_command\b/);
  assert.equal(process.env.LRP_TOKEN, undefined);
  assert.match(
    readFileSync(".agents/agents/lrp-mission.md", "utf8"),
    /CSV reviewer/,
  );
  assert.equal(
    readFileSync("package/skills/triage/references/rules.md", "utf8"),
    "Report row count.",
  );
  const csv = readFileSync("package/assets/data.csv", "utf8");
  writeFileSync("output/report.csv", csv);
  writeFileSync("result.json", JSON.stringify({ rows: 1 }));
  if (existsSync("package/check.mjs"))
    execFileSync(process.execPath, ["package/check.mjs"], { stdio: "inherit" });
  if (existsSync("package/cron_probe.py"))
    execFileSync("python3", ["package/cron_probe.py"], { stdio: "inherit" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  console.log(
    JSON.stringify({
      status: "SUCCESS",
      response: "Report ready",
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    }),
  );
}
