import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";

export const ui = "load-mission-console/public/console.js";
export const client = "skills/loadmission-runner-client/scripts/lrp.py";
export const shared = ["dist/bundle.js", "dist/contract.js"];
export const con = "load-mission-console";
export const files = [
  ...fs.globSync("dist/**/*.js"),
  ...fs.globSync(con + "/dist/load-mission-console/src/*.js"),
  ui,
].sort();
export const read = (path) => fs.readFileSync(path, "utf8");
export const write = fs.writeFileSync;
export const root = fs.mkdtempSync(join(tmpdir(), "lmr-lab-"));
export const at = (file) => join(root, file);
export function replace(file, code) {
  write(at(file), code);
  if (shared.includes(file)) write(at(con + "/dist/src/" + basename(file)), code);
}
export function prepare() {
  if (!process.argv[2]) throw Error("Provide an external JSON report path");
  if (
    files.length !== 33 ||
    !files.includes("dist/server.js") ||
    !files.includes(con + "/dist/load-mission-console/src/server.js")
  )
    throw Error("Expected both clean builds from the frozen source tree");
  for (const dir of [
    "package.json",
    "dist",
    "skills/loadmission-runner-client",
    "test",
    "Dockerfile",
    ".github/scripts",
    con + "/dist",
    con + "/public",
    con + "/package.json",
    con + "/test",
  ]) {
    fs.cpSync(dir, at(dir), {
      recursive: true,
      filter: (f) => !["node_modules", "test-results", "__pycache__", ".cache"].includes(basename(f)),
    });
  }
  for (const path of ["node_modules", con + "/node_modules", "test/lab/node_modules"]) {
    if (fs.existsSync(path)) fs.symlinkSync(resolve(path), at(path), "dir");
  }
  fs.mkdirSync(at("home"));
}
export const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
export const suites = [
  ...fs.globSync("test/*.test.mjs"),
  "test/loadmission-runner-client.mjs",
  ...fs.globSync(con + "/test/*.test.mjs"),
  ...fs.globSync("test/lab/*.spec.mjs"),
].sort();
export function execute(suite, extra = {}, timeout = 240000) {
  const pw = suite.endsWith(".spec.mjs");
  const args = pw
    ? [
        "test/lab/node_modules/@playwright/test/cli.js",
        "test",
        suite,
        "--workers=1",
        "--reporter=line",
        "--output=" + at("out"),
      ]
    : ["--test", "--test-concurrency=1", "--test-isolation=none", suite];
  const { PATH, LRP_TEST_PI_BIN, PLAYWRIGHT_BROWSERS_PATH, PYTHONPATH } = process.env;
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    env: {
      PATH,
      LRP_TEST_PI_BIN,
      PLAYWRIGHT_BROWSERS_PATH,
      PYTHONPATH,
      PI_OFFLINE: "1",
      HOME: at("home"),
      TMPDIR: at("home"),
      GIT_CONFIG_NOSYSTEM: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      ...extra,
    },
    timeout,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const log = (r.stdout ?? "") + (r.stderr ?? "");
  const ok =
    r.status === 0 &&
    (pw
      ? /\d+ passed/.test(log) && !/[1-9]\d* skipped/.test(log)
      : /pass [1-9]/.test(log) && /skipped 0/.test(log));
  return { ok, log, timeout: r.error?.code === "ETIMEDOUT", status: r.status };
}
export function check(suite, extra) {
  const before = Date.now();
  const r = execute(suite, extra);
  if (!r.ok) throw Error(suite + " control failed\n" + r.log.slice(-2600));
  const ms = Date.now() - before;
  console.log(suite, ms + "ms");
  return ms;
}
