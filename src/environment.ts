import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  Problem,
  envName,
  envReference,
  type Manifest,
  type Outcome,
} from "./contract.js";

export function publicManifest(m: Manifest) {
  const redact = (value: string) => (envReference(value) ? value : null);
  return {
    ...m,
    ...(m.env && {
      env: Object.fromEntries(
        Object.entries(m.env).map(([k, v]) => [k, redact(v)]),
      ),
    }),
    ...(m.channels && {
      channels: Object.fromEntries(
        Object.entries(m.channels).map(([k, channel]) => [
          k,
          { ...channel, token: redact(channel.token) },
        ]),
      ),
    }),
  };
}

export function secretBindings(
  m: ReturnType<typeof publicManifest>,
): (string | null)[] {
  return [
    ...Object.values(m.env ?? {}),
    ...Object.values(m.channels ?? {}).map((c) => c.token),
  ];
}

export function runEnvironment(
  bindings: Manifest["env"],
  references: Record<string, string>,
) {
  return Object.fromEntries(
    Object.entries(bindings ?? {}).map(([name, binding]) => {
      const ref = envReference(binding);
      if (ref && !Object.hasOwn(references, ref))
        throw new Problem(
          409,
          "missing_variable",
          "Missing environment variable: " + ref,
        );
      return [
        name,
        ref
          ? references[ref]
          : binding.startsWith("$$")
            ? binding.slice(1)
            : binding,
      ];
    }),
  );
}

// Discard accidental verbatim echoes before the result enters the persistent outbox.
export function protectOutput(
  result: Outcome,
  env: Record<string, string>,
): Outcome {
  const secrets = Object.values(env).filter(Boolean);
  if (!secrets.length) return result;
  const contains = (s: unknown): boolean => {
    if (typeof s === "string") return secrets.some((v) => s.includes(v));
    if (s === null || typeof s !== "object") return false;
    return Object.entries(s).some(([k, v]) => contains(k) || contains(v));
  };
  const leak =
    contains(result.text) ||
    contains(result.error) ||
    contains(result.data) ||
    contains(result.usage) ||
    result.attachments.some(
      (a) =>
        contains(a.name) ||
        secrets.some((v) => a.bytes.includes(Buffer.from(v))),
    );
  return leak
    ? {
        status: "failed",
        error: "Mission output contained an environment value",
        attachments: [],
      }
    : result;
}

export class EnvironmentStore {
  private readonly base = new Map<string, string>();
  private readonly key?: Buffer;
  constructor(
    private db: DatabaseSync,
    private runner: string,
    config: {
      key?: string;
      container?: Record<string, string>;
    },
    validateName = envName,
  ) {
    for (const [name, value] of Object.entries(config.container ?? {})) {
      if (!validateName.safeParse(name).success)
        throw new Error("Reserved or invalid container variable: " + name);
      this.base.set(name, value);
    }
    if (config.key) {
      if (!/^[a-f0-9]{64}$/i.test(config.key))
        throw new Error("LRP_SECRETS_KEY requires 64 hexadecimal digits");
      this.key = Buffer.from(config.key, "hex");
    }
    db.exec(`CREATE TABLE IF NOT EXISTS env_overrides(name TEXT PRIMARY KEY, value BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS env_key_check(id INTEGER PRIMARY KEY CHECK(id=1), value BLOB NOT NULL)`);
    const check = db
      .prepare("SELECT value FROM env_key_check WHERE id=1")
      .get();
    if (check) this.open(check.value as Uint8Array, "key-check");
    else if (this.key)
      db.prepare("INSERT INTO env_key_check VALUES(1,?)").run(
        this.seal(Buffer.from("LRP"), "key-check"),
      );
  }
  seal(value: Buffer, context: string) {
    if (!this.key)
      throw new Problem(
        503,
        "secret_storage_unavailable",
        "Configure LRP_SECRETS_KEY on the runner",
      );
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([this.runner, context])));
    return Buffer.concat([
      iv,
      cipher.update(value),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  }
  open(bytes: Uint8Array, context: string) {
    if (!this.key)
      throw new Error("LRP_SECRETS_KEY required for stored secrets");
    const value = Buffer.from(bytes);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      value.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(JSON.stringify([this.runner, context])));
    decipher.setAuthTag(value.subarray(-16));
    return Buffer.concat([
      decipher.update(value.subarray(12, -16)),
      decipher.final(),
    ]);
  }
  set(name: string, value: string) {
    const sealed = this.seal(Buffer.from(value), "env:" + name);
    this.db
      .prepare(
        "INSERT INTO env_overrides VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
      )
      .run(name, sealed);
  }
  delete(name: string) {
    this.db.prepare("DELETE FROM env_overrides WHERE name=?").run(name);
  }
  list() {
    const names = new Map([...this.base.keys()].map((k) => [k, "container"]));
    for (const row of this.db.prepare("SELECT name FROM env_overrides").all())
      names.set(String(row.name), "override");
    return [...names.keys()]
      .sort()
      .map((name) => ({ name, source: names.get(name) }));
  }
  resolve(name: string) {
    const row = this.db
      .prepare("SELECT value FROM env_overrides WHERE name=?")
      .get(name);
    if (row)
      return this.open(row.value as Uint8Array, "env:" + name).toString("utf8");
    if (this.base.has(name)) return this.base.get(name)!;
    throw new Problem(
      409,
      "missing_variable",
      "Missing environment variable: " + name,
    );
  }
}
