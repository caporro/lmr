import { scrypt, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import { Storage, type User, fail, now, sha, token } from "./db.js";
const derive = promisify(scrypt);
const credentials = z.object({
  name: z.string().trim().min(2).max(80),
  password: z.string().min(12).max(256),
});
const dummySalt = randomBytes(16).toString("hex");
export class Accounts {
  constructor(readonly db: Storage) {}
  async create(input: unknown, setupCode?: string) {
    const { name, password } = credentials.parse(input);
    const salt = randomBytes(16).toString("hex"),
      hash = (await derive(password, salt, 64)) as Buffer;
    const id = randomUUID();
    this.db.tx(() => {
      if (setupCode !== undefined) {
        if (this.db.one("SELECT id FROM users LIMIT 1"))
          fail(409, "The console is already configured.");
        if (
          sha(setupCode) !== sha(readFileSync(this.db.setupPath, "utf8").trim())
        )
          fail(403, "Invalid setup code.");
      }
      if (this.db.one("SELECT id FROM users WHERE name=?", name))
        fail(409, "Username already taken.");
      this.db.run(
        "INSERT INTO users VALUES(?,?,?,?)",
        id,
        name,
        salt + ":" + hash.toString("hex"),
        Number(setupCode !== undefined),
      );
    });
    if (setupCode !== undefined) rmSync(this.db.setupPath, { force: true });
    return { id, name };
  }
  async login(name: string, password: string) {
    const user = this.db.one("SELECT * FROM users WHERE name=?", name);
    const [salt, expected] = String(
      user?.pass ?? dummySalt + ":" + Buffer.alloc(64).toString("hex"),
    ).split(":");
    const computed = (await derive(password, salt, 64)) as Buffer;
    if (!timingSafeEqual(computed, Buffer.from(expected, "hex")) || !user)
      return fail(401, "Invalid credentials.");
    const raw = token();
    this.db.run("DELETE FROM sessions WHERE expires<=?", Date.now());
    this.db.run(
      "INSERT INTO sessions VALUES(?,?,?)",
      sha(raw),
      user.id,
      Date.now() + 7 * 86400000,
    );
    return raw;
  }
  localOwner(): User {
    const owner = this.db.one(
      "SELECT id,name,admin FROM users WHERE admin=1 AND (SELECT count(*) FROM users)=1",
    );
    if (!owner)
      return fail(403, "Local access requires one existing administrator. Disable LOCAL_NO_LOGIN to sign in or configure the console.");
    return owner as User;
  }
  session(cookie = "") {
    const raw =
      /(?:^|;\s*)lmc_session=([A-Za-z0-9_-]+)(?:;|$)/.exec(cookie)?.[1] ?? "";
    const user = this.db.one(
      "SELECT u.id,u.name,u.admin FROM users u JOIN sessions s ON s.owner=u.id WHERE s.hash=? AND s.expires>?",
      sha(raw),
      Date.now(),
    );
    if (!user) return fail(401, "Sign in to the console.");
    return { user: user as User, hash: sha(raw) };
  }
  issue(user: User, name: string, scope: "read" | "write") {
    const raw = "lmc_" + token(),
      id = randomUUID();
    this.db.run(
      "INSERT INTO tokens VALUES(?,?,?,?,?,?)",
      id,
      user.id,
      name,
      scope,
      sha(raw),
      now(),
    );
    return { id, token: raw };
  }
  bearer(header = "") {
    const raw = /^Bearer (lmc_[A-Za-z0-9_-]+)$/.exec(header)?.[1] ?? "";
    const result = this.db.one(
      "SELECT u.id,u.name,u.admin,t.scope FROM users u JOIN tokens t ON t.owner=u.id WHERE t.hash=?",
      sha(raw),
    );
    if (!result) return fail(401, "Invalid MCP bearer token.");
    return { user: result as User, write: result.scope === "write" };
  }
}
