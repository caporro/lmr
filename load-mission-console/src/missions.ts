import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  copyFileSync,
  constants,
} from "node:fs";
import { dirname, join, basename } from "node:path";
import { zipSync } from "fflate";
import { z } from "zod";
import { unpack } from "../../src/bundle.js";
import {
  CONTENT_LIMIT,
  ZIP_LIMIT,
  manifestSchema,
  safePath,
  id,
  schedule,
} from "../../src/contract.js";
import { Storage, type Row, fail, now, sha, writeOnce } from "./db.js";

export const filePath = z
  .string()
  .refine(
    (p) =>
      safePath(p) &&
      p.toLowerCase() !== "manifest.json" &&
      !p.toLowerCase().startsWith("manifest.json/") &&
      p
        .split("/")
        .every((n) => !["__proto__", "prototype", "constructor"].includes(n)),
    "Invalid file path.",
  );
export const metadata = z.strictObject({
  title: z.string().trim().min(1).max(500),
  description: z.string().trim().max(2000),
  mission: filePath,
  agent: filePath,
  skills: z.array(filePath),
  assets: z.array(filePath),
  enabled: z.boolean(),
  workspace: z.enum(["temporary", "persistent"]),
  schedule: schedule.nullable(),
  parameters: z.record(z.string(), z.unknown()),
  env: z.record(z.string(), z.string()).optional(),
  channels: z.record(z.string(), z.unknown()).optional(),
  allowed_destinations: z.array(id).optional(),
});
export const changes = metadata.partial().extend({
  env: metadata.shape.env.nullable(),
  channels: metadata.shape.channels.nullable(),
  allowed_destinations: metadata.shape.allowed_destinations.nullable(),
});
export type Meta = z.infer<typeof metadata>;
export type Entry = { path: string; size_bytes: number; sha256: string };
export const decode = (text: string, encoding: "utf8" | "base64") => {
  if (
    encoding === "base64" &&
    (text.length % 4 !== 0 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(text))
  )
    fail(422, "Invalid base64 content.");
  return Buffer.from(text, encoding);
};
export const encode = (b: Buffer, encoding: "utf8" | "base64") => {
  if (encoding === "utf8") {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(b);
    } catch {
      return fail(
        422,
        "This is a binary file. Select base64 or download the file.",
        "binary_file",
      );
    }
  }
  return b.toString("base64");
};
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
function sorted(entries: Entry[]) {
  return entries.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}
export class Missions {
  constructor(readonly db: Storage) {}
  get(owner: string, mission: string) {
    const r = this.db.one(
      "SELECT * FROM missions WHERE owner=? AND id=?",
      owner,
      mission,
    );
    if (!r) return fail(404, "Mission not found in your collection.");
    return {
      ...r,
      id: r.id as string,
      revision: Number(r.revision),
      folder: r.folder as string,
      fingerprint: r.fingerprint as string,
      meta: JSON.parse(r.meta) as Meta,
      inventory: JSON.parse(r.inventory) as Entry[],
    };
  }
  listVersions(owner: string, mission: string) {
    return this.db.all(
      "SELECT version,created,fingerprint,ziphash,json_extract(meta,'$.schedule.immediate') AS immediate FROM versions WHERE owner=? AND mission=? ORDER BY version DESC",
      owner,
      mission,
    );
  }
  version(owner: string, mission: string, v: number) {
    return (
      this.db.one(
        "SELECT * FROM versions WHERE owner=? AND mission=? AND version=?",
        owner,
        mission,
        v,
      ) ?? fail(404, "Version not found.")
    );
  }
  dir(owner: string, mission: string, folder: string) {
    return join(this.db.root, owner, "drafts", mission, folder);
  }
  archive(owner: string, hash: string) {
    return join(this.db.root, owner, "packages", hash + ".zip");
  }
  private newFolder(owner: string, mission: string) {
    const root = this.dir(owner, mission, "");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return mkdtempSync(join(root, "rev-"));
  }
  create(
    owner: string,
    title: string,
    description: string,
    mission: string = randomUUID(),
  ) {
    id.parse(mission);
    if (
      this.db.one(
        "SELECT id FROM missions WHERE owner=? AND id=?",
        owner,
        mission,
      )
    )
      fail(409, "This ID is already in use.");
    const meta = metadata.parse({
      title,
      description,
      enabled: true,
      schedule: null,
      workspace: "temporary",
      parameters: {},
      mission: "mission.md",
      agent: "agent.md",
      skills: [],
      assets: [],
    });
    const path = this.newFolder(owner, mission);
    this.db.run(
      "INSERT INTO missions VALUES(?,?,?,?,?,?,?,?)",
      owner,
      mission,
      1,
      basename(path),
      JSON.stringify(meta),
      "[]",
      sha(canonical([meta, []])),
      now(),
    );
    return { mission_id: mission, revision: 1 };
  }
  save(
    owner: string,
    mission: string,
    revision: number,
    patch: z.infer<typeof changes>,
    file?: { path: string; bytes: Buffer | null },
  ) {
    const d = this.get(owner, mission);
    if (d.revision !== revision)
      fail(409, "The draft has changed. Reopen it before saving.");
    const merged = { ...d.meta, ...patch };
    for (const key of ["env", "channels", "allowed_destinations"] as const)
      if (merged[key] === null) delete merged[key];
    const meta = metadata.parse(merged);
    let inventory = d.inventory,
      folder = d.folder;
    if (file) {
      const path = filePath.parse(file.path);
      const previous = inventory.find((e) => e.path === path);
      if (!previous && file.bytes === null) fail(404, "File not found.");
      inventory = inventory.filter((e) => e.path !== path);
      if (file.bytes !== null)
        inventory.push({
          path,
          size_bytes: file.bytes.length,
          sha256: sha(file.bytes),
        });
      sorted(inventory);
      if (
        inventory.length > 512 ||
        inventory.reduce((sum, e) => sum + e.size_bytes, 0) > CONTENT_LIMIT
      )
        fail(413, "The draft exceeds the LRP limits.");
      const names = new Set(
        inventory.map((e) => e.path.normalize("NFC").toLowerCase()),
      );
      if (
        names.size !== inventory.length ||
        [...names].some((p) =>
          p
            .split("/")
            .slice(0, -1)
            .some((_, i) =>
              names.has(
                p
                  .split("/")
                  .slice(0, i + 1)
                  .join("/"),
              ),
            ),
        )
      )
        fail(422, "Conflicting file paths in the draft.");
      const dest = this.newFolder(owner, mission);
      try {
        for (const entry of inventory) {
          const target = join(dest, entry.path);
          mkdirSync(dirname(target), { recursive: true });
          if (entry.path === path && file.bytes !== null)
            writeFileSync(target, file.bytes, { mode: 0o600, flush: true });
          else
            copyFileSync(
              join(this.dir(owner, mission, d.folder), entry.path),
              target,
              constants.COPYFILE_FICLONE,
            );
        }
        folder = basename(dest);
      } catch (err) {
        rmSync(dest, { recursive: true, force: true });
        throw err;
      }
    }
    const fingerprint = sha(canonical([meta, inventory]));
    const update = this.db.run(
      "UPDATE missions SET revision=revision+1,folder=?,meta=?,inventory=?,fingerprint=?,updated=? WHERE owner=? AND id=? AND revision=?",
      folder,
      JSON.stringify(meta),
      JSON.stringify(inventory),
      fingerprint,
      now(),
      owner,
      mission,
      revision,
    );
    if (!update.changes) fail(409, "The draft has changed.");
    if (file && folder !== d.folder)
      rmSync(this.dir(owner, mission, d.folder), {
        recursive: true,
        force: true,
      });
    return { mission_id: mission, revision: revision + 1, fingerprint };
  }
  async file(owner: string, mission: string, path: string, version?: number) {
    filePath.parse(path);
    if (version !== undefined) {
      const v = this.version(owner, mission, version);
      const bundle = await unpack(readFileSync(this.archive(owner, v.ziphash)));
      return bundle.files.get(path) ?? fail(404, "File not found.");
    }
    const d = this.get(owner, mission);
    if (!d.inventory.some((f) => f.path === path))
      return fail(404, "File not found.");
    return readFileSync(join(this.dir(owner, mission, d.folder), path));
  }
  preview(owner: string, mission: string, afterVersion = 0) {
    const d = this.get(owner, mission);
    const { description, ...fields } = d.meta;
    const latest = this.listVersions(owner, mission)[0];
    const version =
      latest?.fingerprint === d.fingerprint && latest.version > afterVersion
        ? Number(latest.version)
        : Math.max(Number(latest?.version ?? 0), afterVersion) + 1;
    const manifest = {
      format_version: "1.0",
      mission_id: mission,
      version,
      ...fields,
      files: d.inventory,
    };
    return { d, manifest, description };
  }
  async package(
    owner: string,
    mission: string,
    revision: number,
    afterVersion = 0,
  ) {
    const { d, manifest, description } = this.preview(
      owner,
      mission,
      afterVersion,
    );
    if (d.revision !== revision)
      fail(409, "The draft revision is out of date.");
    if (!description) fail(422, "Enter a short description.");
    manifestSchema.parse(manifest);
    const files: Record<string, Uint8Array> = Object.create(null);
    files["manifest.json"] = Buffer.from(JSON.stringify(manifest));
    for (const e of d.inventory)
      files[e.path] = readFileSync(
        join(this.dir(owner, mission, d.folder), e.path),
      );
    const zip = Buffer.from(
      zipSync(files, { level: 6, mtime: new Date(2000, 0, 1) }),
    );
    if (zip.length > ZIP_LIMIT) fail(413, "The ZIP exceeds 16 MiB.");
    await unpack(zip);
    return { d, manifest, zip };
  }
  async freeze(
    owner: string,
    mission: string,
    revision: number,
    afterVersion = 0,
  ) {
    const current = this.get(owner, mission);
    if (current.revision !== revision)
      fail(409, "The draft revision is out of date.");
    const archived = this.listVersions(owner, mission)[0];
    if (
      archived?.fingerprint === current.fingerprint &&
      archived.version > afterVersion
    )
      return this.version(owner, mission, archived.version);
    const { d, manifest, zip } = await this.package(
      owner,
      mission,
      revision,
      afterVersion,
    );
    return this.db.tx(() => {
      if (this.get(owner, mission).revision !== revision)
        return fail(409, "The draft revision is out of date.");
      const latest = this.listVersions(owner, mission)[0];
      if (
        latest?.fingerprint === d.fingerprint &&
        latest.version > afterVersion
      )
        return this.version(owner, mission, latest.version);
      if (
        Math.max(Number(latest?.version ?? 0), afterVersion) + 1 !==
        manifest.version
      )
        return fail(409, "The available versions have changed. Try again.");
      return this.storeVersion(owner, mission, manifest.version, d, zip);
    });
  }
  private storeVersion(
    owner: string,
    mission: string,
    v: number,
    d: ReturnType<Missions["get"]>,
    zip: Buffer,
  ) {
    const hash = sha(zip);
    writeOnce(this.archive(owner, hash), zip);
    this.db.run(
      "INSERT INTO versions VALUES(?,?,?,?,?,?,?,?)",
      owner,
      mission,
      v,
      JSON.stringify(d.meta),
      JSON.stringify(d.inventory),
      d.fingerprint,
      hash,
      now(),
    );
    return this.version(owner, mission, v);
  }
  async importZip(owner: string, zip: Buffer, description: string) {
    const { manifest: m, files } = await unpack(zip);
    const {
      format_version,
      mission_id,
      version,
      files: inventory,
      ...meta
    } = m;
    for (const path of files.keys()) filePath.parse(path);
    return this.db.tx(() => {
      this.create(owner, m.title, description, mission_id);
      const d = this.get(owner, mission_id);
      const root = this.dir(owner, mission_id, d.folder);
      for (const [path, data] of files) {
        const target = join(root, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data, { mode: 0o600 });
      }
      const fields = metadata.parse({ ...meta, description }),
        index = sorted(inventory);
      this.db.run(
        "UPDATE missions SET meta=?,inventory=?,fingerprint=? WHERE owner=? AND id=?",
        JSON.stringify(fields),
        JSON.stringify(index),
        sha(canonical([fields, index])),
        owner,
        mission_id,
      );
      this.storeVersion(
        owner,
        mission_id,
        version,
        this.get(owner, mission_id),
        zip,
      );
      return { mission_id, revision: 1, version };
    });
  }
  diff(d: ReturnType<Missions["get"]>, v: Row) {
    const old: Entry[] = JSON.parse(v.inventory),
      meta = JSON.parse(v.meta);
    const previous = new Map(old.map((f) => [f.path, f.sha256])),
      current = new Map(d.inventory.map((f) => [f.path, f.sha256]));
    return {
      added: d.inventory
        .filter((f) => !previous.has(f.path))
        .map((f) => f.path),
      changed: d.inventory
        .filter(
          (f) => previous.has(f.path) && previous.get(f.path) !== f.sha256,
        )
        .map((f) => f.path),
      removed: old.filter((f) => !current.has(f.path)).map((f) => f.path),
      fields: [
        ...new Set([...Object.keys(d.meta), ...Object.keys(meta)]),
      ].filter((k) => canonical(meta[k]) !== canonical((d.meta as Row)[k])),
    };
  }
}
