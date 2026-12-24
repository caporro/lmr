import { existsSync, renameSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import { enumerate } from "./operators.mjs";
import { activate, batch } from "./variants.mjs";
import {
  root,
  at,
  prepare,
  replace,
  read,
  write,
  suites,
  check,
  execute,
  cleanup,
  client,
  files,
  ui,
} from "./lab.mjs";

const out = process.argv[2];
// Run a relevant existing unittest first. A passing subset still requires the ordinary suite.
const pythonCase = (line) => {
  if ([36, 38, 55].includes(line)) return "name_and_read_limits";
  if ([168, 176].includes(line)) return "status_and_binary_limit";
  if ([185, 202, 211, 217].includes(line)) return "build_counts_and_invalid_versions";
  if ([228, 232].includes(line)) return "reject_bad_version_before_write";
  if ([279, 283].includes(line)) return "total_and_count_include_zero_byte_files";
  if ([313, 405].includes(line)) return "deadline_and_wait_zero_never_ack_active_runs";
  if (line === 396) return "full_page_does_not_stop_the_filtered_listing";
};
function pythonUnit(name) {
  const r = spawnSync("python3", ["-B", "test/client_boundaries.py", "ClientBoundaries.test_" + name], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: at("home"), TMPDIR: at("home") },
    timeout: 30000,
    encoding: "utf8",
  });
  const log = r.stderr ?? "";
  if (r.status === 0 && /Ran 1 test/.test(log) && /\bOK\b/.test(log)) return "pass";
  if (
    r.status === 1 &&
    /^(FAIL|ERROR): test_/m.test(log) &&
    /^(AssertionError|ValueError|lrp\.ApiError|StopIteration)(:|$)/m.test(log) &&
    !/Timeout|OSError|PermissionError|FileNotFound|ConnectionError|ENOSPC/.test(log)
  )
    return "failure";
  return "inconclusive";
}
const fingerprint = (paths) =>
  createHash("sha256")
    .update(JSON.stringify(paths.map((f) => [f, read(f)])))
    .digest("hex");
function classify(r) {
  if (r.ok) return "survived";
  const diagnostics = r.log.split("failing tests:").at(-1);
  if (
    r.timeout ||
    /ERR_TEST_TIMEOUT|TimeoutError|timed out|Test timeout|timeout:|due to timeout|did not finish|did not reach|timeout of \d+ms/i.test(
      diagnostics,
    )
  )
    return "timeout";
  if (/ENOSPC|EACCES|EADDRINUSE|ECONNREFUSED|ERR_MODULE_NOT_FOUND|EAGAIN|EMFILE|EPERM/.test(diagnostics))
    return "error";
  if (
    r.status === 1 &&
    /ERR_ASSERTION|AssertionError|Error: expect\(|FAILED \(failures=|code: '(invalid_package|package_too_large|invalid_schedule|capacity|suspended|missing_variable)'/.test(
      diagnostics,
    )
  )
    return "killed";
  return "error";
}
function run() {
  const { sites, probes } = enumerate();
  prepare();
  const sha = fingerprint([
    ...files,
    client,
    "test/helpers.mjs",
    "test/fixture-agy.mjs",
    "test/fixture-codex.mjs",
    "package-lock.json",
    "load-mission-console/package-lock.json",
  ]);
  const data = existsSync(out) ? JSON.parse(read(out)) : { sha, suites: {}, sites };
  if (
    data.sha !== sha ||
    sites.length !== data.sites.length ||
    sites.some((s, i) => s.key !== data.sites[i].key || s.change !== data.sites[i].change)
  )
    throw Error("Use a new report after changing sources");
  if (process.argv.includes("--rerun-ui")) {
    for (const site of data.sites) if (site.f === ui) delete site.runs;
  }
  const save = () => {
    write(out + ".tmp", JSON.stringify(data, null, 2));
    renameSync(out + ".tmp", out);
  };
  for (const [f, source] of Object.entries(probes)) replace(f, source);
  write(
    at("trace.mjs"),
    `import {appendFileSync} from "node:fs";
    process.on("exit",()=>{if(globalThis.__lrpProbes)appendFileSync(process.env.LAB_TRACE,[...globalThis.__lrpProbes].join("\\n")+"\\n")});`,
  );
  const suiteHash = (s) =>
    fingerprint([
      s,
      ...(read(s).includes('from "./fake-fleet.mjs"')
        ? ["load-mission-console/test/fake-fleet.mjs"]
        : s.endsWith("client-boundaries.test.mjs")
          ? ["test/client_boundaries.py"]
          : []),
    ]);
  for (const s of Object.keys(data.suites)) {
    if (!suites.includes(s) || data.suites[s].sha !== suiteHash(s)) {
      delete data.suites[s];
      for (const m of data.sites) m.runs = m.runs?.filter(([name]) => name !== s);
    }
  }
  for (const site of data.sites) delete site.result;
  save();
  for (const s of suites) {
    if (data.suites[s]) continue;
    const trace = at("sites");
    write(trace, "");
    try {
      const ms = check(s, { NODE_OPTIONS: "--import=" + at("trace.mjs"), LAB_TRACE: trace });
      data.suites[s] = { sha: suiteHash(s), ms, hits: [...new Set(read(trace).trim().split("\n"))] };
      save();
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
  }
  if (process.exitCode) throw Error("Control failed. Resolve, then resume.");
  const reached = (m, s) => data.suites[s].hits.some((h) => h === m.key + " 0" || h === m.key + " 1");
  const affected = (m, s) => reached(m, s) && (!m.boundary || data.suites[s].hits.includes(m.key + " 1"));
  // Removing the final path component checks only "" against keys that all passed safePath.
  // Keep the proven equivalent in the denominator, even when skipping redundant reruns.
  const equivalent = (m) =>
    m.f === "dist/bundle.js" &&
    m.change === ">=" &&
    read(m.f).slice(m.pos - 14, m.pos + 3) === "pieces.length > 1" &&
    read(m.f).includes("!safePath(name)") &&
    read(m.f).includes("fileKeys.has(pieces.join(") &&
    read("dist/contract.js").includes("path.length > 0");
  const pending = (m, s) =>
    !equivalent(m) && affected(m, s) && !m.runs?.some(([name, status]) => name === s || status === "killed");
  const record = (m, s, status) => {
    (m.runs ??= []).push([s, status]);
    save();
  };
  // Fast, single-process tests get a fresh import per variant with bracketing controls.
  activate(sites, probes);
  // A focused subset can prove a kill. A pass there never substitutes for the entire affected suite.
  function grouped(s, pattern = ".", include = () => true) {
    if (!suites.includes(s)) return;
    const ids = data.sites
      .filter((m) => pending(m, s) && m.f !== client && m.f !== ui && include(m))
      .map((m) => m.id);
    while (ids.length) {
      const selected = ids.splice(0, 12);
      try {
        for (const m of batch(s, pattern, selected, sites)) {
          if (m.result === "killed" || (m.result === "survived" && pattern === "."))
            record(data.sites[m.id - 1], s, m.result);
        }
      } catch (e) {
        console.error("Retrying isolated variants:", e.message.slice(0, 200));
      }
    }
  }
  const conTests = "load-mission-console/test/";
  const archive = conTests + "archive-edges.test.mjs";
  const transport = conTests + "transport-edges.test.mjs";
  for (const s of [
    "test/provider-state.test.mjs",
    "test/protocol-edges.test.mjs",
    conTests + "board-state.test.mjs",
  ])
    grouped(s);
  for (const [pattern, range] of [
    ["ZIP entry limit", [81, 88]],
    ["imported draft admits", [151, 152]],
    ["draft content limits", [153, 154]],
    ["archived versions accept", [155, 162, 180, 181, 182, 183]],
  ])
    grouped(archive, pattern, (m) =>
      range.length === 2 ? m.id >= range[0] && m.id <= range[1] : range.includes(m.id),
    );
  for (const [pattern, ids] of [
    ["20 MiB", [172, 173]],
    ["full thousand", [174]],
    ["128 empty", [194, 195, 196, 197]],
  ])
    grouped(transport, pattern, (m) => ids.includes(m.id));
  const rpc = "test/rpc-records.test.mjs";
  for (const [pattern, from, to] of [
    ["Antigravity preserves", 1, 15],
    ["Codex distinguishes", 16, 40],
    ["Pi streams", 55, 61],
    ["Pi session counters", 62, 67],
  ])
    grouped(rpc, pattern, (m) => m.id >= from && m.id <= to);
  for (const s of suites.filter((s) =>
    /\/(api-guards|limits|state-transitions|adapter-boundaries|fleet|console-boundaries)\.test\.mjs$/.test(s),
  ))
    grouped(s);
  for (const f of Object.keys(probes)) replace(f, read(f));
  const cliSuite = "test/client-boundaries.test.mjs";
  for (const m of data.sites) {
    const { id, f, pos, op, change } = m;
    const tests = suites.filter((s) => pending(m, s)).sort((a, b) => data.suites[a].ms - data.suites[b].ms);
    const original = read(f);
    if (original.slice(pos, pos + op.length) !== op) throw Error("Site drift");
    const mutated = original.slice(0, pos) + change + original.slice(pos + op.length);
    if (f !== client) parse(mutated, { sourceType: "module" });
    const unit = f === client && tests.includes(cliSuite) && pythonCase(m.line);
    if (unit && pythonUnit(unit) === "pass") {
      let result;
      replace(f, mutated);
      try {
        result = pythonUnit(unit);
      } finally {
        replace(f, original);
      }
      if (result === "failure" && pythonUnit(unit) === "pass") {
        console.log(id, cliSuite, unit, "killed");
        record(m, cliSuite, "killed");
        tests.length = 0;
      }
    }
    replace(f, mutated);
    try {
      for (const s of tests) {
        const r = execute(s, {}, Math.max(30000, Math.min(180000, 3 * data.suites[s].ms)));
        const status = classify(r);
        record(m, s, status);
        if (status !== "survived")
          console.log(id, s, status, r.log.split("failing tests:").at(-1).slice(0, 400));
        if (status === "killed") break;
      }
    } finally {
      replace(f, original);
    }
    m.result = equivalent(m)
      ? "equivalent"
      : (["killed", "timeout", "error"].find((k) => m.runs?.some(([, r]) => r === k)) ??
        (suites.some((s) => reached(m, s)) ? "survived" : "uncovered"));
    console.log(id, f, m.line, op, change, m.result);
    save();
  }
}
try {
  run();
} finally {
  cleanup();
}
