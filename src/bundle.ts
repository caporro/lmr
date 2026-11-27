import { fromBufferPromise } from "yauzl";
import {
  CONTENT_LIMIT,
  ZIP_LIMIT,
  Problem,
  digest,
  defaultPolicy,
  nextDue,
  safePath,
  type Bundle,
} from "./contract.js";

export async function unpack(bytes: Buffer, policy = defaultPolicy): Promise<Bundle> {
  if (bytes.length > ZIP_LIMIT)
    throw new Problem(413, "package_too_large", "ZIP exceeds size limit");
  try {
    const zip = await fromBufferPromise(bytes, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
    const names = new Set<string>();
    const files = new Map<string, Buffer>();
    let expanded = 0;
    try {
      if (zip.entryCount > 1024) throw new Error("Too many ZIP entries");
      for await (const entry of zip.eachEntry()) {
        const directory = entry.fileName.endsWith("/");
        const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
        const key = name.normalize("NFC").toLowerCase();
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (
          !safePath(name) ||
          names.has(key) ||
          entry.generalPurposeBitFlag & 1 ||
          (type && type !== (directory ? 0o040000 : 0o100000))
        )
          throw new Error("Invalid or duplicate ZIP entry");
        names.add(key);
        if (directory) continue;
        if (expanded + entry.uncompressedSize > CONTENT_LIMIT)
          throw new Error("Expanded package exceeds limit");
        const chunks: Buffer[] = [];
        const input = await zip.openReadStreamPromise(entry);
        for await (const chunk of input) {
          expanded += chunk.length;
          if (expanded > CONTENT_LIMIT) {
            input.destroy();
            throw new Error("Expanded package exceeds limit");
          }
          chunks.push(chunk);
        }
        files.set(name, Buffer.concat(chunks));
      }
    } finally {
      zip.close();
    }
    let input: unknown;
    try {
      input = JSON.parse(files.get("manifest.json")?.toString("utf8") ?? "");
    } catch {
      // JSON.parse diagnostics may quote a fragment containing an inline secret.
      throw new Error("Missing or malformed manifest.json");
    }
    const manifest = policy.manifestSchema.parse(input);
    files.delete("manifest.json");
    if (manifest.files.length !== files.size)
      throw new Error("Incomplete file inventory");
    const inventory = new Set<string>();
    const fileKeys = new Set(
      [...files.keys()].map((n) => n.normalize("NFC").toLowerCase()),
    );
    for (const item of manifest.files) {
      const file = files.get(item.path);
      if (
        !file ||
        inventory.has(item.path) ||
        file.length !== item.size_bytes ||
        digest(file) !== item.sha256
      )
        throw new Error("Invalid inventory entry: " + item.path);
      inventory.add(item.path);
      const pieces = item.path.normalize("NFC").toLowerCase().split("/");
      while (pieces.length > 1) {
        pieces.pop();
        if (fileKeys.has(pieces.join("/")))
          throw new Error("File used as directory");
      }
    }
    for (const name of [
      manifest.mission,
      manifest.agent,
      ...manifest.skills,
      ...manifest.assets,
    ]) {
      if (!files.has(name)) throw new Error("Missing referenced file: " + name);
    }
    if (policy.maxAgentBytes !== undefined && files.get(manifest.agent)!.length > policy.maxAgentBytes)
      throw new Error(`Agent instructions exceed the harness limit of ${policy.maxAgentBytes} bytes`);
    for (const name of manifest.skills) {
      if (!name.endsWith("/SKILL.md"))
        throw new Error("Invalid skill entrypoint");
    }
    for (const name of [manifest.agent, manifest.mission, ...manifest.skills])
      new TextDecoder("utf-8", { fatal: true }).decode(files.get(name));
    nextDue(manifest.schedule, new Date());
    return { manifest, files };
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(
      422,
      "invalid_package",
      err instanceof Error ? err.message.slice(0, 512) : "Invalid ZIP",
    );
  }
}
