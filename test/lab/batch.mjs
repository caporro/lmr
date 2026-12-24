import { enumerate } from "./operators.mjs";
import { write, prepare, cleanup } from "./lab.mjs";
import { activate, batch } from "./variants.mjs";
const controls = [
  [
    "load-mission-console/test/local-access.test.mjs",
    "direct local access",
    [200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211],
  ],
  ["test/lifecycle.test.mjs", "health separates", [5, 6, 7, 115, 116, 117]],
  ["test/copilot.test.mjs", "Copilot distinguishes", [43, 45, 46, 47, 48]],
  [
    "test/runner.test.mjs",
    "validates the immutable",
    [81, 82, 83, 84, 85, 86, 87, 88, 89, 94, 95, 96, 97, 98, 99, 100, 101],
  ],
  ["test/runner.test.mjs", "persistent scheduling|waking a live scheduler", [129, 133, 134, 135, 136]],
  ["test/environment.test.mjs", "missing scheduled variables", [137, 138]],
  ["test/lifecycle.test.mjs", "one-shot deadline", [92, 93, 126, 127, 131, 132]],
];
const out = process.argv[2];
try {
  const { sites, probes } = enumerate();
  prepare();
  activate(sites, probes);
  const results = controls.flatMap(([file, pattern, ids]) => batch(file, pattern, ids, sites));
  write(out, JSON.stringify({ sites: results }, null, 2));
} finally {
  cleanup();
}
