import { Problem, digest, id, OUTPUT_LIMIT } from "../contract.js";
import { GatewayStore } from "./store.js";
import { missionPackage } from "./package.js";

export type RunnerConnection = { id: string; url: string; token: string; expectedId?: string };
export class RunnerClient {
  constructor(readonly config: RunnerConnection) {
    id.parse(config.id);
    const u = new URL(config.url);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error("Invalid configured runner URL");
  }
  async request(method: string, path: string, value?: unknown, binary = false) {
    if (!path.startsWith("/v1/") || path.split("/").includes("..") || path.includes("\\")) throw new Error("invalid_runner_path");
    const response = await fetch(this.config.url.replace(/\/$/, "") + path, { method, redirect: "error",
      headers: { Authorization: "Bearer " + this.config.token, ...(value !== undefined ? {
        "Content-Type": Buffer.isBuffer(value) ? "application/zip" : "application/json" } : {}) },
      body: value === undefined ? undefined : Buffer.isBuffer(value) ? new Uint8Array(value) : JSON.stringify(value),
      signal: AbortSignal.timeout(20000) });
    if (!response.ok) {
      let code = "runner_error";
      try { const body = await response.json() as any; if (/^[a-z_]{1,80}$/.test(body?.error?.code)) code = body.error.code; } catch {}
      throw new Problem(response.status, code, "The runner rejected this operation");
    }
    if (response.status === 204) return undefined;
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body!) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) throw new Problem(413, "response_too_large", "Runner response exceeded the gateway limit");
      parts.push(Buffer.from(chunk));
    }
    const body = Buffer.concat(parts);
    return binary ? body : JSON.parse(body.toString("utf8"));
  }
  async identity() {
    const info = await this.request("GET", "/v1/info");
    id.parse(info.id);
    if (this.config.expectedId && this.config.expectedId !== info.id) throw new Error("runner_identity_changed");
    return info;
  }
}

export class GatewayBroker {
  private runners = new Map<string, RunnerClient>();
  private collecting = new Map<string, Promise<any>>();
  constructor(readonly store: GatewayStore, configs: RunnerConnection[], private origin: string) {
    for (const c of configs) {
      if (this.runners.has(c.id)) throw new Error("Duplicate gateway runner alias");
      this.runners.set(c.id, new RunnerClient(c));
    }
    if (!this.runners.size) throw new Error("Configure at least one runner");
  }
  aliases() { return [...this.runners.keys()]; }
  runner(alias: string) {
    const runner = this.runners.get(alias);
    if (!runner) throw new Problem(404, "unknown_runner", "Unknown configured runner");
    return runner;
  }
  async listRunners() {
    return Promise.all([...this.runners].map(async ([alias, c]) => {
      try { return { alias, ...(await c.identity()), health: await c.request("GET", "/v1/health") }; }
      catch { return { alias, status: "unavailable" }; }
    }));
  }
  async publish(alias: string, manifest: Record<string, unknown>, files: { path: string; content: string; encoding?: "utf8" | "base64" }[], update: boolean) {
    const r = this.runner(alias), identity = await r.identity();
    const p = await missionPackage(manifest, files), m = p.manifest;
    const key = JSON.stringify([identity.id, m.mission_id, m.version]);
    let saved = this.store.db.prepare("SELECT * FROM publications WHERE runner=? AND mission=? AND version=?")
      .get(identity.id, m.mission_id, m.version);
    if (saved && saved.semantic !== p.hash) throw new Problem(409, "version_conflict", "This mission version already has different content");
    if (saved?.receipt) return JSON.parse(String(saved.receipt));
    if (!saved) this.store.db.prepare("INSERT INTO publications VALUES(?,?,?,?,?,NULL)")
      .run(identity.id, m.mission_id, m.version, p.hash, this.store.seal(p.bytes, "package:" + key));
    saved = this.store.db.prepare("SELECT * FROM publications WHERE runner=? AND mission=? AND version=?")
      .get(identity.id, m.mission_id, m.version)!;
    const bytes = this.store.open(saved.package as Uint8Array, "package:" + key);
    const receipt = await r.request(update ? "PUT" : "POST", update ? "/v1/missions/" + m.mission_id : "/v1/missions", bytes);
    this.store.db.prepare("UPDATE publications SET receipt=? WHERE runner=? AND mission=? AND version=?")
      .run(JSON.stringify(receipt), identity.id, m.mission_id, m.version);
    return receipt;
  }
  async start(alias: string, mission: string, request: string) {
    id.parse(mission); id.parse(request);
    const r = this.runner(alias), identity = await r.identity();
    const saved = this.store.db.prepare("SELECT receipt FROM starts WHERE runner=? AND mission=? AND request=?")
      .get(identity.id, mission, request);
    if (saved?.receipt) return JSON.parse(String(saved.receipt));
    if (saved) {
      // A lost response is reconciled by GET only, never retried as a new POST.
      const receipt = await r.request("GET", `/v1/missions/${mission}/requests/${request}`);
      this.store.db.prepare("UPDATE starts SET receipt=? WHERE runner=? AND mission=? AND request=?")
        .run(JSON.stringify(receipt), identity.id, mission, request);
      return receipt;
    }
    this.store.db.prepare("INSERT INTO starts VALUES(?,?,?,NULL)").run(identity.id, mission, request);
    const receipt = await r.request("POST", `/v1/missions/${mission}/run`, { request_id: request });
    this.store.db.prepare("UPDATE starts SET receipt=? WHERE runner=? AND mission=? AND request=?")
      .run(JSON.stringify(receipt), identity.id, mission, request);
    return receipt;
  }
  collect(alias: string, run: string): Promise<any> {
    id.parse(alias); id.parse(run);
    const key = JSON.stringify([alias, run]);
    const previous = this.collecting.get(key);
    if (previous) return previous;
    const pending = this.collectOne(alias, run).finally(() => this.collecting.delete(key));
    this.collecting.set(key, pending);
    return pending;
  }
  private async collectOne(alias: string, run: string) {
    id.parse(run);
    const r = this.runner(alias), identity = await r.identity(), key = JSON.stringify([identity.id, run]);
    const saved = this.store.db.prepare("SELECT * FROM deliveries WHERE runner=? AND run=?").get(identity.id, run);
    if (!saved) {
      const result = await r.request("GET", "/v1/runs/" + run);
      if (!["succeeded", "failed", "interrupted"].includes(result.status)) return { run_id: run, status: result.status };
      if (result.run_id !== run || (result.runner_id && result.runner_id !== identity.id) || !Array.isArray(result.attachments))
        throw new Error("invalid_delivery_identity");
      const files: { id: string; bytes: Buffer }[] = [];
      let size = 0;
      const names = new Set<string>();
      for (const a of result.attachments) {
        id.parse(a.id);
        if (names.has(a.id) || a.download_path !== `/v1/outbox/${run}/attachments/${a.id}`)
          throw new Error("invalid_attachment_path");
        names.add(a.id);
        if (!Number.isSafeInteger(a.size_bytes) || a.size_bytes < 0 || !/^[a-f0-9]{64}$/.test(a.sha256))
          throw new Error("invalid_attachment_metadata");
        size += a.size_bytes;
        if (size > OUTPUT_LIMIT || files.length >= 128) throw new Error("delivery_too_large");
        const bytes = await r.request("GET", a.download_path, undefined, true) as Buffer;
        if (bytes.length !== a.size_bytes || digest(bytes) !== a.sha256) throw new Error("attachment_integrity_failed");
        files.push({ id: a.id, bytes });
      }
      this.store.transaction(() => {
        this.store.db.prepare("INSERT INTO deliveries VALUES(?,?,?,0)")
          .run(identity.id, run, this.store.seal(Buffer.from(JSON.stringify(result)), "result:" + key));
        for (const file of files) this.store.db.prepare("INSERT INTO files VALUES(?,?,?,?)")
          .run(identity.id, run, file.id, this.store.seal(file.bytes, "file:" + JSON.stringify([identity.id, run, file.id])));
      });
    }
    // The gateway's durable inbox, rather than the phone, assumes custody before ACK.
    for (const file of this.archived(identity.id, run).attachments) {
      const bytes = this.file(identity.id, run, file.id);
      if (bytes.length !== file.size_bytes || digest(bytes) !== file.sha256) throw new Error("stored_attachment_integrity_failed");
    }
    const row = this.store.db.prepare("SELECT acked FROM deliveries WHERE runner=? AND run=?").get(identity.id, run)!;
    if (!row.acked) {
      await r.request("POST", "/v1/outbox/ack", { run_id: run });
      this.store.db.prepare("UPDATE deliveries SET acked=1 WHERE runner=? AND run=?").run(identity.id, run);
    }
    return this.result(identity.id, run);
  }
  archived(runner: string, run: string) {
    const saved = this.store.db.prepare("SELECT result FROM deliveries WHERE runner=? AND run=?").get(runner, run);
    if (!saved) throw new Problem(404, "not_collected", "Collect this result into the gateway inbox first");
    return JSON.parse(this.store.open(saved.result as Uint8Array, "result:" + JSON.stringify([runner, run])).toString("utf8"));
  }
  file(runner: string, run: string, file: string) {
    const saved = this.store.db.prepare("SELECT bytes FROM files WHERE runner=? AND run=? AND id=?").get(runner, run, file);
    if (!saved) throw new Problem(404, "not_found", "Archived attachment unavailable");
    return this.store.open(saved.bytes as Uint8Array, "file:" + JSON.stringify([runner, run, file]));
  }
  result(runner: string, run: string) {
    const result = this.archived(runner, run), expires = Math.floor(Date.now() / 1000) + 3600;
    return { ...result, attachments: result.attachments.map((a: any) => ({ ...a,
      download_url: this.origin + `/files/${runner}/${run}/${a.id}?expires=${expires}&signature=` + this.store.signature(runner, run, a.id, expires),
    })) };
  }
  async resultFor(alias: string, run: string) {
    id.parse(run);
    const r = this.runner(alias);
    return this.result(r.config.expectedId ?? (await r.identity()).id, run);
  }
}
