import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { digest } from "../dist/contract.js";
export function archive(version = 1, opts = {}, extraFiles = {}) {
  const files = {
    "mission.md": "Read the provided CSV.",
    "agent.md": "You are a CSV reviewer.",
    "skills/triage/SKILL.md": "Follow references/rules.md.",
    "skills/triage/references/rules.md": "Report row count.",
    "assets/data.csv": "A,B\n1,2\n",
    ...extraFiles,
  };
  const m = {
    format_version: "1.0",
    mission_id: "triage",
    version,
    title: "Triage",
    enabled: true,
    schedule: null,
    parameters: { model: "gemini-flash-low", timeout_seconds: 20 },
    mission: "mission.md",
    agent: "agent.md",
    skills: ["skills/triage/SKILL.md"],
    assets: ["assets/data.csv"],
    files: Object.entries(files).map(([path, text]) => ({
      path,
      size_bytes: Buffer.byteLength(text),
      sha256: digest(Buffer.from(text)),
    })),
    ...opts,
  };
  const dir = mkdtempSync(join(tmpdir(), "lrp-zip-"));
  try {
    for (const [name, text] of Object.entries({
      ...files,
      "manifest.json": JSON.stringify(m),
    })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return execFileSync("zip", ["-q", "-r", "-", "."], { cwd: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
