import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { id, Problem } from "../../src/contract.js";
import {
  type Row,
  Storage,
  type User,
  fail,
  now,
  sha,
  writeOnce,
} from "./db.js";
import { Missions } from "./missions.js";

type Snapshot = {
  info: Row;
  health: Row;
  parameters: Row;
  limits?: Row;
  missions: Row[];
  runs: Row[];
  outbox: string[];
};
type Runner = {
  id: string;
  url: string;
  name: string;
  remote_id: string;
  snapshot: Snapshot;
  seen: string;
  error: string | null;
  secret: string;
};
const pathFor = (m: string) =>
  "/v1/missions/" + encodeURIComponent(id.parse(m));
function base(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail(422, "Invalid runner URL.");
  }
  if (
    !["https:", "http:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    return fail(
      422,
      "Enter an HTTP or HTTPS URL without embedded credentials.",
    );
  return u.href.replace(/\/+$/, "");
}
export class RemoteError extends Problem {}
async function request(
  url: string,
  credential: string,
  path: string,
  method = "GET",
  body?: Buffer | Row,
  binary = false,
): Promise<any> {
  const headers: Record<string, string> = {
    authorization: "Bearer " + credential,
  };
  if (body)
    headers["content-type"] = Buffer.isBuffer(body)
      ? "application/zip"
      : "application/json";
  let response: Response;
  try {
    response = await fetch(url + path, {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      body: Buffer.isBuffer(body)
        ? new Uint8Array(body)
        : body
          ? JSON.stringify(body)
          : undefined,
    });
  } catch {
    return fail(502, "The runner is unreachable or the request timed out.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of response.body ?? []) {
    size += part.byteLength;
    if (size > 20 * 1024 * 1024)
      return fail(502, "The runner response exceeds the size limit.");
    chunks.push(Buffer.from(part));
  }
  const bytes = Buffer.concat(chunks);
  if (!response.ok) {
    let error;
    try {
      error = JSON.parse(bytes.toString()).error;
    } catch {}
    throw new RemoteError(
      response.status,
      error?.code ?? "runner_error",
      "Runner HTTP " +
        response.status +
        (error?.code ? " · " + String(error.code).slice(0, 80) : ""),
    );
  }
  if (binary) return bytes;
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString());
  } catch {
    return fail(502, "Invalid LRP response.");
  }
}
async function pages(get: (p: string) => Promise<any>, path: string) {
  const result: Row[] = [];
  for (let offset = 0; offset < 100000; offset += 100) {
    const page = await get(path + "?limit=100&offset=" + offset);
    if (!Array.isArray(page.items) || page.items.length > 100)
      return fail(502, "Invalid LRP list.");
    result.push(...page.items);
    if (page.items.length < 100) return result;
  }
  return fail(502, "The LRP list exceeds the size limit.");
}
export class Fleet {
  private pending = new Map<string, Promise<unknown>>();
  constructor(
    readonly db: Storage,
    readonly missions: Missions,
  ) {}
  runner(owner: string, rid: string): Runner {
    const r =
      this.db.one("SELECT * FROM runners WHERE owner=? AND id=?", owner, rid) ??
      fail(404, "Runner not found.");
    return { ...r, snapshot: JSON.parse(r.snapshot) } as Runner;
  }
  list(owner: string): Omit<Runner, "secret">[] {
    return this.db
      .all(
        "SELECT id,name,remote_id,url,snapshot,seen,error FROM runners WHERE owner=? ORDER BY name",
        owner,
      )
      .map(
        (r) =>
          ({ ...r, snapshot: JSON.parse(r.snapshot) }) as Omit<
            Runner,
            "secret"
          >,
      );
  }
  private credential(r: Runner) {
    return this.db.open(r.secret, r.id);
  }
  private call(
    r: Runner,
    path: string,
    method = "GET",
    body?: Buffer | Row,
    binary = false,
  ) {
    return request(r.url, this.credential(r), path, method, body, binary);
  }
  allowOrigin(url: string) {
    const origin = new URL(base(url)).origin;
    this.db.run("INSERT OR IGNORE INTO origins VALUES(?)", origin);
    return { origin };
  }
  async register(
    user: User,
    raw: string,
    token: string,
    name: string,
    existing?: string,
  ) {
    const url = base(raw);
    if (
      !user.admin &&
      !this.db.one(
        "SELECT origin FROM origins WHERE origin=?",
        new URL(url).origin,
      )
    )
      fail(403, "Ask an administrator to allow this runner origin.");
    const previous = existing ? this.runner(user.id, existing) : undefined;
    const info = await request(url, token, "/v1/info");
    if (
      !id.safeParse(info.id).success ||
      info.protocolVersion !== "1.0" ||
      !info.harness?.type
    )
      fail(422, "This service does not expose an LRP v1 runner.");
    if (previous && previous.remote_id !== info.id)
      fail(409, "This address identifies a different runner.");
    const rid = previous?.id ?? randomUUID();
    const taken = this.db.one(
      "SELECT id FROM runners WHERE (url=? OR remote_id=?) AND id<>?",
      url,
      info.id,
      rid,
    );
    if (taken) fail(409, "This runner is already registered.");
    const snapshot = previous?.snapshot ?? {
      info,
      health: {},
      parameters: {},
      missions: [],
      runs: [],
      outbox: [],
    };
    snapshot.info = info;
    this.db.run(
      `INSERT INTO runners VALUES(?,?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET url=excluded.url,name=excluded.name,
      secret=excluded.secret,snapshot=excluded.snapshot,seen=excluded.seen,error=NULL`,
      rid,
      user.id,
      url,
      info.id,
      name || info.name || info.id,
      this.db.seal(token, rid),
      JSON.stringify(snapshot),
      now(),
    );
    await this.refresh(user.id, rid);
    return { runner_id: rid };
  }
  async refresh(owner: string, rid: string, limits = false) {
    const r = this.runner(owner, rid),
      key = rid + (limits ? ":limits" : "");
    if (this.pending.has(key)) return this.pending.get(key);
    const task = this.sync(owner, r, limits).finally(() =>
      this.pending.delete(key),
    );
    this.pending.set(key, task);
    return task;
  }
  private async sync(owner: string, r: Runner, limits: boolean) {
    try {
      const get = (p: string) => this.call(r, p);
      const info = await get("/v1/info");
      if (info.id !== r.remote_id)
        fail(409, "The runner identity has changed.");
      const [health, parameters, list, runs, outbox] = await Promise.all([
        get("/v1/health"),
        get("/v1/parameters").catch(() => ({ parameters: {} })),
        pages(get, "/v1/missions"),
        pages(get, "/v1/runs"),
        pages(get, "/v1/outbox"),
      ]);
      const missions: Row[] = [];
      for (let i = 0; i < list.length; i += 8)
        missions.push(
          ...(await Promise.all(
            list.slice(i, i + 8).map((m) => get(pathFor(m.id))),
          )),
        );
      const quota =
        limits && info.capabilities?.accountLimits
          ? await get("/v1/usage/limits").catch(() => ({ unavailable: true }))
          : undefined;
      const snapshot: Snapshot = {
        info,
        health,
        parameters: parameters.parameters ?? {},
        missions,
        runs,
        outbox: outbox.map((o) => o.run_id),
        limits: quota ?? this.runner(owner, r.id).snapshot.limits,
      };
      this.db.run(
        "UPDATE runners SET snapshot=?,seen=?,error=NULL WHERE owner=? AND id=?",
        JSON.stringify(snapshot),
        now(),
        owner,
        r.id,
      );
      return { runner_id: r.id, online: true };
    } catch (e) {
      const error =
        e instanceof Problem
          ? e.message
          : "Could not communicate with the runner.";
      this.db.run(
        "UPDATE runners SET error=? WHERE owner=? AND id=?",
        error,
        owner,
        r.id,
      );
      return { runner_id: r.id, online: false, error };
    }
  }
  async validate(
    owner: string,
    mission: string,
    revision: number,
    rid?: string,
  ) {
    const { manifest } = await this.missions.package(owner, mission, revision);
    if (rid) await this.compatible(this.runner(owner, rid), manifest);
    return { valid: true, manifest };
  }
  private async compatible(r: Runner, meta: Row) {
    const mode = !meta.schedule
      ? "manual"
      : "at" in meta.schedule
        ? "at"
        : "cron" in meta.schedule
          ? "cron"
          : "immediate";
    const caps = r.snapshot.info.capabilities;
    if (
      !caps?.workspaceModes?.includes(meta.workspace) ||
      !caps?.startModes?.includes(mode)
    )
      fail(422, "The runner does not support this workspace or start mode.");
    const model = meta.parameters.model;
    const query =
      typeof model === "string" ? "?model=" + encodeURIComponent(model) : "";
    const schema = (await this.call(r, "/v1/parameters" + query)).parameters;
    if (!schema || typeof schema !== "object")
      fail(502, "Parameter schema unavailable.");
    for (const [name, def] of Object.entries(schema) as [string, Row][]) {
      const value = meta.parameters[name];
      if (value === undefined && !def.required) continue;
      if (
        value === undefined ||
        (def.options && !def.options.includes(value)) ||
        (def.type === "integer" &&
          (!Number.isInteger(value) ||
            value < def.minimum ||
            value > def.maximum)) ||
        (["string", "boolean", "number"].includes(def.type) &&
          typeof value !== def.type)
      )
        fail(422, "Invalid runner parameter: " + name);
    }
    for (const name of Object.keys(meta.parameters))
      if (!Object.hasOwn(schema, name))
        fail(422, "Unsupported parameter: " + name);
  }
  async publish(
    owner: string,
    mission: string,
    rid: string,
    revision?: number,
    version?: number,
    afterVersion?: number,
  ) {
    const r = this.runner(owner, rid);
    if (
      (revision === undefined) === (version === undefined) ||
      (afterVersion !== undefined && revision === undefined)
    )
      fail(422, "Specify a draft revision or an archived version.");
    const archived =
      version !== undefined
        ? this.missions.version(owner, mission, version)
        : undefined;
    const draft = archived
      ? undefined
      : this.missions.preview(owner, mission, afterVersion);
    if (draft && draft.d.revision !== revision)
      fail(409, "The draft revision is out of date.");
    const targetVersion = archived?.version ?? draft!.manifest.version;
    const key = [rid, mission, targetVersion] as const;
    const previous = this.db.one(
      "SELECT * FROM publications WHERE runner=? AND mission=? AND version=?",
      ...key,
    );
    if (!previous || previous.state === "rejected")
      await this.compatible(
        r,
        archived ? JSON.parse(archived.meta) : draft!.d.meta,
      );
    let method = previous?.method;
    if (!method || previous?.state === "rejected") {
      try {
        const observed = await this.call(r, pathFor(mission));
        if (afterVersion !== undefined && observed.version !== afterVersion)
          fail(
            409,
            "The installed version has changed. Refresh before confirming.",
          );
        method = "PUT";
      } catch (e) {
        if (
          e instanceof RemoteError &&
          e.status === 404 &&
          afterVersion === undefined
        )
          method = "POST";
        else throw e;
      }
    }
    const v =
      archived ??
      (await this.missions.freeze(owner, mission, revision!, afterVersion));
    if (v.version !== targetVersion)
      fail(409, "The version changed while the package was being prepared.");
    this.db.run(
      `INSERT INTO publications VALUES(?,?,?,'pending',?,NULL,NULL,?) ON CONFLICT(runner,mission,version)
      DO UPDATE SET state='pending',method=excluded.method,error=NULL,updated=excluded.updated`,
      ...key,
      method,
      now(),
    );
    try {
      const receipt = await this.call(
        r,
        method === "POST" ? "/v1/missions" : pathFor(mission),
        method,
        readFileSync(this.missions.archive(owner, v.ziphash)),
      );
      if (receipt.mission_id !== mission || receipt.version !== v.version)
        fail(502, "Invalid LRP receipt.");
      this.db.run(
        "UPDATE publications SET state='confirmed',receipt=?,error=NULL,updated=? WHERE runner=? AND mission=? AND version=?",
        JSON.stringify(receipt),
        now(),
        ...key,
      );
      await this.refresh(owner, rid);
      return receipt;
    } catch (e) {
      const state =
        e instanceof RemoteError && e.status < 500 ? "rejected" : "pending";
      this.db.run(
        "UPDATE publications SET state=?,error=?,updated=? WHERE runner=? AND mission=? AND version=?",
        state,
        e instanceof Error ? e.message : "Runner error",
        now(),
        ...key,
      );
      if (e instanceof RemoteError && e.status === 409)
        await this.refresh(owner, rid);
      throw e;
    }
  }
  async start(owner: string, rid: string, mission: string, requestId: string) {
    const r = this.runner(owner, rid);
    this.db.run(
      "INSERT OR IGNORE INTO starts VALUES(?,?,?,'pending',NULL)",
      rid,
      mission,
      requestId,
    );
    const old = this.db.one(
      "SELECT * FROM starts WHERE runner=? AND request=?",
      rid,
      requestId,
    )!;
    if (old.mission !== mission)
      fail(409, "This request ID is already in use for another mission.");
    if (old.receipt) return JSON.parse(old.receipt);
    try {
      const receipt = await this.call(r, pathFor(mission) + "/run", "POST", {
        request_id: requestId,
      });
      if (!id.safeParse(receipt.run_id).success)
        fail(502, "Invalid run receipt.");
      this.db.run(
        "UPDATE starts SET state='confirmed',receipt=? WHERE runner=? AND request=?",
        JSON.stringify(receipt),
        rid,
        requestId,
      );
      await this.refresh(owner, rid);
      return receipt;
    } catch (e) {
      if (e instanceof RemoteError && e.status < 500)
        this.db.run(
          "UPDATE starts SET state='rejected' WHERE runner=? AND request=?",
          rid,
          requestId,
        );
      throw e;
    }
  }
  async enable(owner: string, rid: string, mission: string, enabled: boolean) {
    const r = this.runner(owner, rid);
    await this.call(r, pathFor(mission), "PATCH", { enabled });
    await this.refresh(owner, rid);
    return { enabled };
  }
  async triggerToken(
    owner: string,
    rid: string,
    mission: string,
    enabled: boolean,
  ) {
    const r = this.runner(owner, rid);
    const value = await this.call(
      r,
      pathFor(mission) + "/trigger-token",
      enabled ? "POST" : "DELETE",
    );
    this.db.run(
      "INSERT OR REPLACE INTO known_triggers VALUES(?,?,?)",
      rid,
      mission,
      Number(enabled),
    );
    return { url: r.url + pathFor(mission) + "/trigger", token: value.token };
  }
  private stored(owner: string, rid: string, run: string) {
    this.runner(owner, rid);
    return this.db.one(
      "SELECT * FROM results WHERE runner=? AND run=?",
      rid,
      run,
    );
  }
  async getRun(owner: string, rid: string, run: string) {
    const r = this.runner(owner, rid),
      stored = this.stored(owner, rid, run);
    if (stored)
      return {
        ...JSON.parse(stored.result),
        collected: true,
        acked: !!stored.acked,
      };
    try {
      return await this.call(r, "/v1/runs/" + id.parse(run));
    } catch (error) {
      const cached = r.snapshot.runs.find((x) => x.run_id === run);
      if (!(error instanceof Problem) || error.status < 500 || !cached)
        throw error;
      return { ...cached, offline: true, seen: r.seen };
    }
  }
  async collect(owner: string, rid: string, run: string) {
    this.runner(owner, rid);
    const key = rid + ":collect:" + run;
    if (this.pending.has(key)) return this.pending.get(key);
    const request = this.collectResult(owner, rid, run).finally(() =>
      this.pending.delete(key),
    );
    this.pending.set(key, request);
    return request;
  }
  private async collectResult(owner: string, rid: string, run: string) {
    const r = this.runner(owner, rid);
    const stored = this.stored(owner, rid, run);
    if (!stored) {
      const result = await this.call(r, "/v1/runs/" + id.parse(run));
      if (!["succeeded", "failed", "interrupted"].includes(result.status))
        fail(409, "The run is still active.");
      if (
        result.run_id !== run ||
        result.runner_id !== r.remote_id ||
        !Array.isArray(result.attachments)
      )
        fail(502, "Invalid LRP result.");
      if (result.attachments.length > 128) fail(502, "Too many attachments.");
      let total = 0;
      for (const a of result.attachments) {
        if (
          !/^[0-9a-f]{64}$/.test(a.sha256) ||
          !Number.isSafeInteger(a.size_bytes) ||
          a.size_bytes < 0 ||
          (total += a.size_bytes) > 8 * 1024 * 1024
        )
          fail(502, "Invalid attachment inventory.");
        const data = await this.call(
          r,
          "/v1/outbox/" + run + "/attachments/" + id.parse(a.id),
          "GET",
          undefined,
          true,
        );
        if (data.length !== a.size_bytes || sha(data) !== a.sha256)
          fail(502, "Attachment verification failed.");
        writeOnce(join(this.db.root, owner, "outputs", a.sha256), data);
      }
      this.db.run(
        "INSERT OR IGNORE INTO results(runner,run,result,collected) VALUES(?,?,?,?)",
        rid,
        run,
        JSON.stringify(result),
        now(),
      );
    }
    if (!stored?.acked) {
      await this.call(r, "/v1/outbox/ack", "POST", { run_id: run });
      this.db.run(
        "UPDATE results SET acked=1 WHERE runner=? AND run=?",
        rid,
        run,
      );
    }
    return this.getRun(owner, rid, run);
  }
  attachment(owner: string, rid: string, run: string, key: string) {
    const s =
      this.stored(owner, rid, run) ?? fail(404, "Collect the result first.");
    const a =
      JSON.parse(s.result).attachments.find((a: Row) => a.id === key) ??
      fail(404, "Attachment not found.");
    return {
      name: String(a.name),
      bytes: readFileSync(join(this.db.root, owner, "outputs", a.sha256)),
    };
  }
}
