import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { affectedImages } from "../.github/scripts/runner-images.mjs";

const all = ["pi", "codex", "copilot"];

test("publishing selects affected adapters and shared inputs", () => {
  assert.deepEqual(affectedImages(["src/main-pi.ts", "src/adapters/pi-tools.ts"]), ["pi"]);
  assert.deepEqual(affectedImages(["src/main.ts", "docker/antigravity-releases.json", "src/adapters/antigravity-limits.ts",
    "docker/install-antigravity.mjs", "docker/import-antigravity-home.sh",
    ".github/workflows/publish-private-antigravity.yml", ".github/scripts/check-antigravity-package.sh"]), []);
  for (const path of ["docker/start-keyring.sh", "src/main-copilot.ts", "src/adapters/copilot.ts",
    "src/adapters/copilot-tools.ts", "docker/licenses/copilot/1.0.114/LICENSE"]) {
    assert.deepEqual(affectedImages([path]), ["copilot"], path);
  }
  assert.deepEqual(affectedImages(["src/adapters/workspace-tools.ts"]), ["pi", "copilot"]);
  assert.deepEqual(affectedImages(["docker/licenses/pi/1.6.0/LICENSE"]), ["pi"]);
  assert.deepEqual(affectedImages(["docker/licenses/codex/0.171.0/NOTICE"]), ["codex"]);
  for (const path of ["src/main-codex.ts", "src/adapters/codex-rpc.ts", "docker/start-codex.sh", "docker/healthcheck-codex.mjs"])
    assert.deepEqual(affectedImages([path]), ["codex"], path);
  for (const path of ["src/server.ts", "src/adapters/message-tool.ts", "package-lock.json", ".dockerignore",
    ".github/workflows/publish-runner-images.yml", "LICENSE", "src/new-runtime.ts"]) {
    assert.deepEqual(affectedImages([path]), all, path);
  }
  assert.deepEqual(affectedImages(["README.md", "load-mission-console/src/server.ts", "load-mission-console/Dockerfile", "docs/config.md", "test/pi.test.mjs",
    "examples/make-mission.mjs", "compose.yaml", "compose.pi.yaml", "Dockerfile.test", "Dockerfile.test.dockerignore", ".github/workflows/test-codex.yml"]), []);
});

test("Dockerfile changes follow FROM and COPY dependencies of each target", () => {
  const before = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.deepEqual(affectedImages(["Dockerfile"], before, before), []);
  for (const [line, expected] of [
    ["ARG CODEX_VERSION", ["codex"]],
    ["ENV LRP_PI_VERSION", ["pi"]], ["ENV COPILOT_VERSION", ["copilot"]],
    ["RUN node /tmp/lrp-install", []],
    ["ENV XDG_RUNTIME_DIR", ["copilot"]], ["RUN npm run build", all],
  ]) {
    const after = before.replace(line, "# fixture\n" + line);
    assert.notEqual(after, before, line);
    assert.deepEqual(affectedImages(["Dockerfile"], before, after), expected, line);
  }
});

test("selection uses the whole unpublished Git range, including both sides of a rename", t => {
  const cwd = mkdtempSync(join(tmpdir(), "lmr-image-selection-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
  function commit() {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  const script = fileURLToPath(new URL("../.github/scripts/runner-images.mjs", import.meta.url));
  function matrix(base, head) {
    const output = execFileSync(process.execPath, [script, base, head], { cwd, encoding: "utf8", stdio: "pipe" });
    return JSON.parse(output).include.map(row => row.target);
  }
  git("init", "-q");
  mkdirSync(join(cwd, "src/adapters"), { recursive: true });
  writeFileSync(join(cwd, "src/adapters/pi.ts"), "adapter");
  const first = commit();
  renameSync(join(cwd, "src/adapters/pi.ts"), join(cwd, "src/adapters/codex.ts"));
  const second = commit();
  writeFileSync(join(cwd, "README.md"), "documentation");
  const third = commit();
  assert.deepEqual(matrix(first, third), ["pi", "codex"]);
  assert.deepEqual(matrix(second, third), []);
  assert.deepEqual(matrix("", third), all);
  assert.deepEqual(matrix(third, "HEAD"), []);
  assert.throws(() => matrix(third, first), /precedes the last successful publication/);
  renameSync(join(cwd, "src/adapters/codex.ts"), join(cwd, "src/adapters/pi.ts"));
  const reverted = commit();
  assert.deepEqual(matrix(first, reverted), ["pi", "codex"]);
});
