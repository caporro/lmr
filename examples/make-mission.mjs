import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";

const [model, destination] = process.argv.slice(2);
if (!model || !destination)
  throw new Error("Usage: node examples/make-mission.mjs MODEL output.zip");
const dir = mkdtempSync(join(tmpdir(), "lrp-example-"));
try {
  const contents = {
    "mission.md":
      "Leggi input.txt. Scrivi quel testo in output/receipt.txt e rispondi con lo stesso testo.",
    "agent.md":
      "Completa il compito usando solo i file della missione. Rispondi in modo conciso.",
    "input.txt": "LRP_OK",
  };
  for (const [name, value] of Object.entries(contents))
    writeFileSync(join(dir, name), value);
  const manifest = {
    format_version: "1.0",
    mission_id: "example",
    version: 1,
    title: "Verifica consegna",
    enabled: true,
    schedule: null,
    parameters: { model, timeout_seconds: 120 },
    mission: "mission.md",
    agent: "agent.md",
    skills: [],
    assets: ["input.txt"],
    files: Object.entries(contents).map(([path, value]) => ({
      path,
      size_bytes: Buffer.byteLength(value),
      sha256: createHash("sha256").update(value).digest("hex"),
    })),
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(
    resolve(destination),
    execFileSync(
      "zip",
      ["-q", "-", "manifest.json", ...Object.keys(contents)],
      { cwd: dir },
    ),
    { flag: "wx" },
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
