import { digest, ZIP_LIMIT } from "../contract.js";
import { unpack } from "../bundle.js";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("non_json_value");
  return encoded;
}
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  let n = i;
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(b: Buffer) {
  let n = 0xffffffff;
  for (const byte of b) n = table[(n ^ byte) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}
export async function missionPackage(manifest: Record<string, unknown>, input: { path: string; content: string; encoding?: "utf8" | "base64" }[]) {
  const files = new Map<string, Buffer>();
  let size = 0;
  for (const f of input) {
    if (f.path === "manifest.json" || files.has(f.path)) throw new Error("invalid_file_list");
    const b = Buffer.from(f.content, f.encoding ?? "utf8");
    if (f.encoding === "base64" && b.toString("base64") !== f.content) throw new Error("invalid_base64");
    size += b.length;
    if (size > ZIP_LIMIT) throw new Error("package_too_large");
    files.set(f.path, b);
  }
  const sorted = [...files.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const m = { ...manifest, files: sorted.map(([path, b]) => ({ path, size_bytes: b.length, sha256: digest(b) })) };
  const entries: [string, Buffer][] = [["manifest.json", Buffer.from(canonical(m))], ...sorted];
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [path, body] of entries) {
    const name = Buffer.from(path), crc = crc32(body);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(33, 12); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18); header.writeUInt32LE(body.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, body);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8); directory.writeUInt16LE(33, 14); directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(body.length, 20); directory.writeUInt32LE(body.length, 24);
    directory.writeUInt16LE(name.length, 28); directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + body.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...local, directory, end]);
  if (bytes.length > ZIP_LIMIT) throw new Error("package_too_large");
  const validated = await unpack(bytes);
  return { bytes, manifest: validated.manifest, hash: digest(bytes) };
}
