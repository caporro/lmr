import { DatabaseSync } from "node:sqlite";
import {
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import {
  openSync,
  closeSync,
  fsyncSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Problem } from "../../src/contract.js";

export { Problem };
export const fail = (
  status: number,
  message: string,
  code = "console_error",
): never => {
  throw new Problem(status, code, message);
};
export const now = () => new Date().toISOString();
export const sha = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
export const token = () => randomBytes(32).toString("base64url");
export type User = { id: string; name: string; admin: number };
export type Row = Record<string, any>;

export function writeOnce(file: string, data: Buffer | string) {
  const firstNewDirectory = mkdirSync(dirname(file), {
    recursive: true,
    mode: 0o700,
  });
  const tmp = file + "." + token() + ".tmp";
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx", flush: true });
  try {
    linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    unlinkSync(tmp);
  }
  const last = firstNewDirectory ? dirname(firstNewDirectory) : dirname(file);
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (directory === last || dirname(directory) === directory) break;
  }
}
export class Storage {
  sql: DatabaseSync;
  private key: Buffer;
  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.sql = new DatabaseSync(join(root, "console.sqlite"));
    this.sql.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,pass TEXT NOT NULL,admin INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,scope TEXT NOT NULL,hash TEXT NOT NULL UNIQUE,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS origins(origin TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS runners(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),url TEXT NOT NULL UNIQUE,remote_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,secret TEXT NOT NULL,snapshot TEXT NOT NULL,seen TEXT NOT NULL,error TEXT);
      CREATE TABLE IF NOT EXISTS runner_accounts(runner TEXT PRIMARY KEY REFERENCES runners(id) ON DELETE CASCADE,
        url TEXT NOT NULL,email TEXT NOT NULL,plan TEXT,verified_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS known_triggers(runner TEXT REFERENCES runners(id),mission TEXT,enabled INTEGER NOT NULL,PRIMARY KEY(runner,mission));
      CREATE TABLE IF NOT EXISTS missions(owner TEXT NOT NULL REFERENCES users(id),id TEXT NOT NULL,revision INTEGER NOT NULL,folder TEXT NOT NULL,
        meta TEXT NOT NULL,inventory TEXT NOT NULL,fingerprint TEXT NOT NULL,updated TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS versions(owner TEXT NOT NULL,mission TEXT NOT NULL,version INTEGER NOT NULL,meta TEXT NOT NULL,inventory TEXT NOT NULL,
        fingerprint TEXT NOT NULL,ziphash TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(owner,mission,version),
        FOREIGN KEY(owner,mission) REFERENCES missions(owner,id));
      CREATE TABLE IF NOT EXISTS publications(runner TEXT NOT NULL REFERENCES runners(id),mission TEXT NOT NULL,version INTEGER NOT NULL,
        state TEXT NOT NULL,method TEXT NOT NULL,receipt TEXT,error TEXT,updated TEXT NOT NULL,PRIMARY KEY(runner,mission,version));
      CREATE TABLE IF NOT EXISTS starts(runner TEXT NOT NULL REFERENCES runners(id),mission TEXT NOT NULL,request TEXT NOT NULL,state TEXT NOT NULL,
        receipt TEXT, PRIMARY KEY(runner,request));
      CREATE TABLE IF NOT EXISTS results(runner TEXT NOT NULL REFERENCES runners(id),run TEXT NOT NULL,result TEXT NOT NULL,acked INTEGER NOT NULL DEFAULT 0,
        collected TEXT NOT NULL,PRIMARY KEY(runner,run));
    `);
    const keyPath = join(root, "storage.key");
    if (!existsSync(keyPath)) writeOnce(keyPath, randomBytes(32));
    this.key = readFileSync(keyPath);
    if (this.key.length !== 32) throw new Error("Invalid local storage key");
    if (
      !this.one("SELECT id FROM users LIMIT 1") &&
      !existsSync(this.setupPath)
    )
      writeOnce(this.setupPath, token());
  }
  get setupPath() {
    return join(this.root, "setup-code");
  }
  one(query: string, ...args: (string | number | null)[]): Row | undefined {
    return this.sql.prepare(query).get(...args);
  }
  all(query: string, ...args: (string | number | null)[]): Row[] {
    return this.sql.prepare(query).all(...args);
  }
  run(query: string, ...args: (string | number | null)[]) {
    return this.sql.prepare(query).run(...args);
  }
  tx<T>(fn: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.sql.exec("COMMIT");
      return result;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }
  seal(value: string, id: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([
      iv,
      cipher.update(value, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64");
  }
  open(value: string, id: string) {
    const b = Buffer.from(value, "base64"),
      decipher = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(b.subarray(-16));
    return Buffer.concat([
      decipher.update(b.subarray(12, -16)),
      decipher.final(),
    ]).toString();
  }
}
