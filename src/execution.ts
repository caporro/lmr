import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  open,
  rm,
  lstat,
} from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, extname } from "node:path";
import { tmpdir } from "node:os";
import { unpack } from "./bundle.js";
import { runEnvironment, protectOutput } from "./environment.js";
import {
  type Harness,
  type SendTool,
  type Manifest,
  type Outcome,
  OUTPUT_LIMIT,
  safePath,
  digest,
} from "./contract.js";

async function regularFile(path: string, limit: number) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit)
      throw new Error("Invalid or oversized output file");
    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buf.length) {
      const read = await fd.read(buf, offset, buf.length - offset, offset);
      if (!read.bytesRead) throw new Error("Output changed while reading");
      offset += read.bytesRead;
    }
    return buf;
  } finally {
    await fd.close();
  }
}
async function outputs(workspace: string) {
  const attachments: Outcome["attachments"] = [];
  const root = join(workspace, "output");
  if (!(await lstat(root)).isDirectory())
    throw new Error("Invalid output directory");
  let total = 0,
    entries = 0;
  const types: Record<string, string> = {
    ".csv": "text/csv",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
  };
  async function visit(dir: string, prefix: string) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + file.name,
        path = join(dir, file.name);
      if (!safePath(name) || ++entries > 256)
        throw new Error("Invalid output file list");
      if (file.isDirectory()) {
        await visit(path, name + "/");
        continue;
      }
      if (!file.isFile() || attachments.length >= 128)
        throw new Error("Invalid output entry");
      const bytes = await regularFile(path, OUTPUT_LIMIT - total);
      total += bytes.length;
      attachments.push({
        name,
        mime_type:
          types[extname(name).toLowerCase()] ?? "application/octet-stream",
        bytes,
      });
    }
  }
  await visit(root, "");
  let data: unknown;
  try {
    data = JSON.parse(
      (await regularFile(join(workspace, "result.json"), 1024 * 1024)).toString(
        "utf8",
      ),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { attachments, data };
}
// Check each managed path segment before using it as a parent directory.
export async function projectDirectory(dir: string) {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  if (!(await lstat(dir)).isDirectory())
    throw new Error("Invalid project directory");
  return dir;
}
export async function execute(
  harness: Harness,
  zip: Buffer,
  signal: AbortSignal,
  projects: string,
  references: Record<string, string> = {},
  makeTool?: (manifest: Manifest) => SendTool | undefined,
  eventJson?: string,
): Promise<Outcome> {
  signal.throwIfAborted();
  const bundle = await unpack(zip, harness.policy);
  const env = runEnvironment(bundle.manifest.env, references);
  const messages = makeTool?.(bundle.manifest);
  // Only the runner-side sender may access channel bindings and physical recipients.
  const { channels, allowed_destinations, ...agentManifest } = bundle.manifest;
  const agentBundle = { manifest: agentManifest, files: bundle.files, triggered: eventJson !== undefined };
  const persistent = bundle.manifest.workspace === "persistent";
  let workspace: string;
  if (persistent) {
    const parent = await projectDirectory(projects);
    workspace = await projectDirectory(
      join(parent, digest(Buffer.from(bundle.manifest.mission_id))),
    );
    for (const reserved of ["package", "output", "tmp", "result.json"])
      await rm(join(workspace, reserved), { recursive: true, force: true });
  } else {
    workspace = await mkdtemp(join(tmpdir(), "lrp-run-"));
  }
  try {
    for (const [name, bytes] of bundle.files) {
      const dest = join(workspace, "package", name);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes, { flag: "wx", mode: 0o600 });
    }
    await mkdir(join(workspace, "output"));
    await mkdir(join(workspace, "tmp"));
    if (eventJson !== undefined)
      await writeFile(join(workspace, "tmp/event.json"), eventJson, { flag: "wx", mode: 0o600 });
    let result: Omit<Outcome, "attachments">;
    try {
      result = await harness.run(agentBundle, workspace, signal, env, messages);
    } catch (err) {
      result = {
        status: signal.aborted ? "interrupted" : "failed",
        error:
          err instanceof Error ? err.message.slice(0, 512) : "Harness failed",
      };
    }
    try {
      return protectOutput({ ...result, ...(await outputs(workspace)) }, env);
    } catch {
      return protectOutput({ ...result, status: "failed", error: "Invalid or oversized output", attachments: [] }, env);
    }
  } finally {
    if (!persistent) await rm(workspace, { recursive: true, force: true });
  }
}
