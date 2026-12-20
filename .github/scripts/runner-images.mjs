import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const targets = ["pi", "codex", "copilot"];

function owners(path) {
  if (/^(test|docs|examples|load-mission-console)\//.test(path) || /^[^/]+\.md$/i.test(path) ||
      /^compose(?:\.[\w-]+)?\.ya?ml$/.test(path) || path === ".gitignore") return [];
  if (["docker/start-codex.sh", "docker/healthcheck-codex.mjs"].includes(path)) return ["codex"];
  if (["Dockerfile.test", "Dockerfile.test.dockerignore", ".github/workflows/test-codex.yml",
    ".github/workflows/publish-private-antigravity.yml", ".github/scripts/check-antigravity-package.sh"].includes(path)) return [];
  if (path === "src/adapters/workspace-tools.ts") return ["pi", "copilot"];
  if (path === "docker/start-keyring.sh") return ["copilot"];
  if (["src/main.ts", "docker/antigravity-releases.json", "docker/import-antigravity-home.sh",
    "docker/install-antigravity.mjs"].includes(path) || /^src\/adapters\/antigravity[.-]/.test(path)) return [];
  for (const target of targets) {
    if (path === `src/main-${target}.ts` || path === `src/adapters/${target}.ts` ||
        path.startsWith(`src/adapters/${target}-`) || path.startsWith(`docker/licenses/${target}/`)) return [target];
  }
  // Common runtime, dependency manifests, publishing logic and unknown inputs.
  return targets;
}

// The Dockerfile consists of named stages. Compare each target together with its
// FROM/COPY dependencies. Unsupported stage references trigger a full rebuild.
function dockerInputs(file, target) {
  const [header, ...sections] = ("\n" + file).split(/^(?=[ \t]*FROM[ \t])/im);
  const stages = new Map();
  for (const section of sections) {
    const from = /^[ \t]*FROM[ \t]+(\S+)[ \t]+AS[ \t]+([\w.-]+)[ \t]*$/im.exec(section);
    if (!from || stages.has(from[2]) || /--mount=|--from\s/i.test(section)) return file;
    const refs = [from[1], ...Array.from(section.matchAll(/--from=([^\s]+)/gi), m => m[1])];
    if (refs.some(ref => /[$"'\\]/.test(ref) || /^\d+$/.test(ref))) return file;
    stages.set(from[2], { section, refs });
  }
  if (!stages.has(target)) return file;
  const used = new Set();
  function visit(name) {
    if (!stages.has(name) || used.has(name)) return;
    used.add(name);
    stages.get(name).refs.forEach(visit);
  }
  visit(target);
  return header + [...stages].filter(([name]) => used.has(name)).map(([, s]) => s.section).join("");
}

export function affectedImages(paths, beforeDockerfile, afterDockerfile) {
  const affected = new Set();
  for (const path of paths) {
    const selected = path === "Dockerfile" ? targets.filter(target =>
      !beforeDockerfile || !afterDockerfile ||
      dockerInputs(beforeDockerfile, target) !== dockerInputs(afterDockerfile, target)) : owners(path);
    selected.forEach(target => affected.add(target));
  }
  return targets.filter(target => affected.has(target));
}

function select(base, head) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const ancestor = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b]).status === 0;
  if (!base) return targets;
  // A rerun of an old workflow must not roll back the moving GHCR tags.
  if (base === git("rev-parse", head).trim()) return [];
  if (ancestor(head, base)) throw new Error("Release precedes the last successful publication");
  if (!ancestor(base, head)) return targets;
  function dockerfileAt(ref) {
    const result = spawnSync("git", ["show", ref + ":Dockerfile"], { encoding: "utf8" });
    return result.status === 0 ? result.stdout : undefined;
  }
  // A failed run can already have pushed some tags. Include intermediate changes
  // even if a later commit reverted them to the last successful revision.
  const revisions = git("rev-list", "--first-parent", "--reverse", base + ".." + head).trim();
  const affected = new Set();
  let previous = base;
  for (const revision of revisions.split("\n").filter(Boolean)) {
    const paths = git("diff", "--name-only", "--no-renames", "-z", previous, revision, "--").split("\0").filter(Boolean);
    const selected = paths.includes("Dockerfile")
      ? affectedImages(paths, dockerfileAt(previous), dockerfileAt(revision))
      : affectedImages(paths);
    selected.forEach(target => affected.add(target));
    if (affected.size === targets.length) return targets;
    previous = revision;
  }
  return targets.filter(target => affected.has(target));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base, head] = process.argv.slice(2);
  const selected = select(base, head);
  console.log(JSON.stringify({ include: selected.map(target => ({ target })) }));
}
