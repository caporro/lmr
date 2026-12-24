import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Python client enforces transport, storage, pagination and deadline boundaries", () => {
  const r = spawnSync("python3", ["-B", fileURLToPath(new URL("./client_boundaries.py", import.meta.url))], {
    encoding: "utf8",
    timeout: 60000,
  });
  if (r.error) throw r.error;
  if (r.signal) throw Error("Python exited on signal " + r.signal);
  if (r.status !== 0 && !/^(FAIL|ERROR): test_/m.test(r.stderr)) throw Error(r.stderr);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Ran [1-9]\d* tests/);
});
