import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const nonce = () => randomBytes(32).toString("base64url");
export const equal = (left: string, right: string) => timingSafeEqual(Buffer.from(hash(left), "hex"), Buffer.from(hash(right), "hex"));

export class GatewayStore {
  readonly db: DatabaseSync;
  private owner: DatabaseSync;
  private key: Buffer;
  constructor(dir: string, key: string) {
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("MCP_STORAGE_KEY requires 64 hexadecimal digits");
    this.key = Buffer.from(key, "hex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.owner = new DatabaseSync(join(dir, "owner.sqlite"));
    try { this.owner.exec("BEGIN IMMEDIATE"); }
    catch { this.owner.close(); throw new Error("Another gateway owns this data directory"); }
    this.db = new DatabaseSync(join(dir, "gateway.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS key_check(id INTEGER PRIMARY KEY,value BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY,metadata TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_sessions(id TEXT PRIMARY KEY,request TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_codes(id TEXT PRIMARY KEY,request TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS access_tokens(id TEXT PRIMARY KEY,client TEXT NOT NULL,scope TEXT NOT NULL,family TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refresh_tokens(id TEXT PRIMARY KEY,client TEXT NOT NULL,scope TEXT NOT NULL,family TEXT NOT NULL,expires INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS publications(runner TEXT,mission TEXT,version INTEGER,semantic TEXT NOT NULL,package BLOB NOT NULL,receipt TEXT,PRIMARY KEY(runner,mission,version));
      CREATE TABLE IF NOT EXISTS starts(runner TEXT,mission TEXT,request TEXT,receipt TEXT,PRIMARY KEY(runner,mission,request));
      CREATE TABLE IF NOT EXISTS deliveries(runner TEXT,run TEXT,result BLOB NOT NULL,acked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(runner,run));
      CREATE TABLE IF NOT EXISTS files(runner TEXT,run TEXT,id TEXT,bytes BLOB NOT NULL,PRIMARY KEY(runner,run,id));`);
    try {
      const check = this.db.prepare("SELECT value FROM key_check WHERE id=1").get();
      if (check) this.open(check.value as Uint8Array, "key-check");
      else this.db.prepare("INSERT INTO key_check VALUES(1,?)").run(this.seal(Buffer.from("LRP gateway"), "key-check"));
    } catch (e) { this.db.close(); this.owner.close(); throw e; }
  }
  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = work(); this.db.exec("COMMIT"); return value; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  seal(data: Buffer, context: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  }
  open(data: Uint8Array, context: string) {
    const b = Buffer.from(data);
    const cipher = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    cipher.setAAD(Buffer.from(context)); cipher.setAuthTag(b.subarray(-16));
    return Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]);
  }
  signature(runner: string, run: string, file: string, expires: number) {
    return createHmac("sha256", this.key).update(JSON.stringify(["download-v1", runner, run, file, expires])).digest("base64url");
  }
  close() { this.db.close(); this.owner.close(); }
}
