import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { EnvironmentStore, publicManifest, secretBindings } from "./environment.js";
import { TelegramCatalog } from "./telegram.js";
import {
  LRP_VERSION,
  Problem,
  digest,
  defaultPolicy,
  envReference,
  nextDue,
  type Manifest,
  type Outcome,
  type Schedule,
} from "./contract.js";

type Mission = {
  id: string;
  version: number;
  hash: string;
  zip: Uint8Array;
  manifest: string;
  enabled: number;
  schedule: string;
  due: number | null;
  deleted: number;
  immediate_run: string | null;
};
type Run = {
  id: string;
  mission: string;
  version: number;
  started: string;
  state: string;
  result: string | null;
  ack: number;
};
type RunPackage = Pick<Mission, "id" | "manifest" | "zip" | "version">;
export type Launch = {
  run_id: string;
  zip: Buffer;
  references: Record<string, string>;
  eventJson?: string;
};

// JSON objects compare by their fields; array order and an absent payload are significant.
function encodeEvent(eventId: string, payload: unknown) {
  try {
    return JSON.stringify({ event_id: eventId, payload }, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new Problem(422, "invalid_input", "Event numbers must be finite");
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  } catch (err) {
    if (err instanceof RangeError) throw new Problem(422, "invalid_input", "Event exceeds JSON nesting limit");
    throw err;
  }
}
export class Store {
  readonly environment: EnvironmentStore;
  readonly telegram: TelegramCatalog;
  private readonly db: DatabaseSync;
  private readonly owner: DatabaseSync;
  constructor(
    dir: string,
    readonly runnerId: string,
    config: { key?: string; container?: Record<string, string> } = {},
    policy = defaultPolicy,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.owner = new DatabaseSync(join(dir, "owner.sqlite"));
    try {
      this.owner.exec("BEGIN IMMEDIATE");
    } catch {
      this.owner.close();
      throw new Error("Another runner owns this data directory");
    }
    let opened: DatabaseSync | undefined;
    try {
      opened = new DatabaseSync(join(dir, "runner.sqlite"));
      this.db = opened;
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS identity(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS missions(id TEXT PRIMARY KEY, version INTEGER NOT NULL, hash TEXT NOT NULL,
          zip BLOB NOT NULL, manifest TEXT NOT NULL, enabled INTEGER NOT NULL, schedule TEXT NOT NULL, due INTEGER, deleted INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, mission TEXT NOT NULL, version INTEGER NOT NULL,
          started TEXT NOT NULL, state TEXT NOT NULL, result TEXT, ack INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX IF NOT EXISTS active_run ON runs(mission) WHERE state='running';
        CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, mission TEXT NOT NULL, run TEXT NOT NULL, disposition TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS attachments(run TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, mime TEXT NOT NULL,
          bytes BLOB NOT NULL, PRIMARY KEY(run,id));
        CREATE TABLE IF NOT EXISTS skips(mission TEXT NOT NULL, due INTEGER NOT NULL, until_time INTEGER NOT NULL,
          reason TEXT NOT NULL, PRIMARY KEY(mission,due));
        CREATE TABLE IF NOT EXISTS trigger_tokens(mission TEXT PRIMARY KEY REFERENCES missions(id), hash TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS trigger_packages(id TEXT NOT NULL, version INTEGER NOT NULL,
          zip BLOB NOT NULL, manifest TEXT NOT NULL, PRIMARY KEY(id,version));
        CREATE TABLE IF NOT EXISTS trigger_events(seq INTEGER PRIMARY KEY, mission TEXT NOT NULL, event_id TEXT NOT NULL,
          run TEXT NOT NULL UNIQUE REFERENCES runs(id), accepted TEXT NOT NULL, hash TEXT NOT NULL, body TEXT,
          UNIQUE(mission,event_id));
        CREATE INDEX IF NOT EXISTS pending_events ON trigger_events(seq) WHERE body IS NOT NULL;
        CREATE INDEX IF NOT EXISTS queued_versions ON runs(mission,version) WHERE state='queued';
      `);
      if (
        !this.db
          .prepare("PRAGMA table_info(missions)")
          .all()
          .some((c) => c.name === "immediate_run")
      )
        this.db.exec("ALTER TABLE missions ADD COLUMN immediate_run TEXT");
      const owner = this.db.prepare("SELECT id FROM identity").get();
      if (owner && owner.id !== runnerId)
        throw new Error("Persisted runner_id differs from RUNNER_ID");
      if (!owner)
        this.db.prepare("INSERT INTO identity VALUES(?)").run(runnerId);
      this.environment = new EnvironmentStore(this.db, runnerId, config, policy.envName);
      this.telegram = new TelegramCatalog(this.db, this.environment, policy.telegramToken);
      this.tx(() => {
        this.db
          .prepare(
            `UPDATE missions SET enabled=0, due=NULL
             WHERE deleted=0 AND (enabled=1 OR due IS NOT NULL)
             AND json_extract(manifest, '$.format_version') IS NOT ?`,
          )
          .run(LRP_VERSION);
        for (const run of this.db
          .prepare("SELECT id FROM runs WHERE state='running'")
          .all())
          this.finishInner(String(run.id), {
            status: "interrupted",
            error: "Runner restarted before completion",
            attachments: [],
          });
        const now = Date.now();
        for (const m of this.due(now)) this.advance(m, now, "runner_offline");
      });
    } catch (error) {
      opened?.close();
      this.owner.close();
      throw error;
    }
  }
  close() {
    this.db.close();
    this.owner.close();
  }
  private tx<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private find(id: string) {
    return this.db.prepare("SELECT * FROM missions WHERE id=?").get(id) as
      Mission | undefined;
  }
  private present(id: string) {
    const m = this.find(id);
    if (!m || m.deleted)
      throw new Problem(404, "not_found", "Mission not installed");
    return m;
  }
  receipt(m: Manifest, hash: string, initial: boolean) {
    const current = this.find(m.mission_id);
    if (!current) {
      if (!initial)
        throw new Problem(404, "not_found", "Create the mission first");
      return;
    }
    if (
      current.version > m.version ||
      (current.deleted && m.version <= current.version)
    )
      throw new Problem(
        409,
        "superseded",
        "Installed or removed version is newer",
      );
    if (current.version === m.version) {
      if (current.hash !== hash)
        throw new Problem(
          409,
          "version_conflict",
          "Version already has different bytes",
        );
      return {
        mission_id: m.mission_id,
        version: m.version,
        ...(current.immediate_run ? { run_id: current.immediate_run } : {}),
      };
    }
    if (initial && !current.deleted)
      throw new Problem(
        409,
        "already_installed",
        "Use PUT to update this mission",
      );
    if (!initial && current.deleted)
      throw new Problem(
        404,
        "not_found",
        "Recreate the removed mission with POST",
      );
  }
  publish(m: Manifest, bytes: Buffer, hash: string, initial: boolean, max = 1) {
    return this.tx(() => {
      const accepted = this.receipt(m, hash, initial);
      if (accepted) return { receipt: accepted, installed: false };
      const now = Date.now();
      const immediate = m.schedule && "immediate" in m.schedule;
      const metadata = publicManifest(m);
      this.telegram.validateSelection(m.allowed_destinations);
      const hasLiteral = secretBindings(metadata).includes(null);
      if (immediate && !m.enabled)
        throw new Problem(
          422,
          "suspended",
          "Immediate publication requires an enabled mission",
        );
      this.db
        .prepare(
          `INSERT INTO missions(id,version,hash,zip,manifest,enabled,schedule,due,deleted) VALUES(?,?,?,?,?,?,?,?,0)
        ON CONFLICT(id) DO UPDATE SET version=excluded.version,hash=excluded.hash,zip=excluded.zip,manifest=excluded.manifest,
          enabled=excluded.enabled,schedule=excluded.schedule,due=excluded.due,deleted=0,immediate_run=NULL`,
        )
        .run(
          m.mission_id,
          m.version,
          hash,
          hasLiteral ? this.environment.seal(bytes, "zip:" + m.mission_id + ":" + m.version) : bytes,
          JSON.stringify(metadata),
          Number(m.enabled),
          JSON.stringify(m.schedule),
          m.enabled ? nextDue(m.schedule, new Date(now)) : null,
        );
      if (
        m.enabled &&
        m.schedule &&
        "at" in m.schedule &&
        Date.parse(m.schedule.at) <= now
      )
        this.recordSkip(
          m.mission_id,
          Date.parse(m.schedule.at),
          now,
          "deadline_passed",
        );
      const receipt = { mission_id: m.mission_id, version: m.version };
      if (!immediate) return { receipt, installed: true };
      const run = this.start(m.mission_id, max);
      if (!run.zip)
        throw new Problem(
          409,
          "already_running",
          "Mission already has an active run",
        );
      this.db
        .prepare("UPDATE missions SET immediate_run=? WHERE id=?")
        .run(run.run_id, m.mission_id);
      return {
        receipt: { ...receipt, run_id: run.run_id },
        launch: run,
        installed: true,
      };
    });
  }
  mission(id: string) {
    const m = this.present(id);
    const skipped = this.db
      .prepare(
        "SELECT due,until_time,reason FROM skips WHERE mission=? ORDER BY due DESC LIMIT 1",
      )
      .get(id);
    return {
      workspace: "temporary",
      ...JSON.parse(m.manifest),
      enabled: !!m.enabled,
      schedule: JSON.parse(m.schedule),
      next_due: m.due === null ? null : new Date(m.due).toISOString(),
      last_skipped: skipped
        ? {
            scheduled_at: new Date(Number(skipped.due)).toISOString(),
            through: new Date(Number(skipped.until_time)).toISOString(),
            reason: skipped.reason,
          }
        : null,
    };
  }
  missions(limit: number, offset: number) {
    return this.db
      .prepare(
        "SELECT id,version,enabled,json_extract(manifest,'$.title') AS title FROM missions WHERE deleted=0 ORDER BY id LIMIT ? OFFSET ?",
      )
      .all(limit, offset)
      .map((m) => ({ ...m, enabled: !!m.enabled }));
  }
  change(id: string, patch: { enabled?: boolean; schedule?: Schedule | null }) {
    const m = this.present(id);
    const enabled = patch.enabled ?? Boolean(m.enabled);
    if (enabled && JSON.parse(m.manifest).format_version !== LRP_VERSION)
      throw new Problem(
        409,
        "unsupported_format",
        `Publish a new mission version with format_version "${LRP_VERSION}" before enabling it`,
      );
    const previous = JSON.parse(m.schedule) as Schedule | null;
    const s = patch.schedule === undefined ? previous : patch.schedule;
    const changed = JSON.stringify(s) !== m.schedule;
    if (changed && s && "immediate" in s)
      throw new Problem(
        422,
        "publication_required",
        "Immediate start requires publishing a version",
      );
    if (changed || enabled !== Boolean(m.enabled)) {
      const now = Date.now();
      const due = nextDue(s, new Date(now));
      this.tx(() => {
        this.db
          .prepare("UPDATE missions SET enabled=?,schedule=?,due=? WHERE id=?")
          .run(Number(enabled), JSON.stringify(s), enabled ? due : null, id);
        if (changed && enabled && s && "at" in s && due === null)
          this.recordSkip(id, Date.parse(s.at), now, "deadline_passed");
      });
    }
    return this.mission(id);
  }
  remove(id: string) {
    this.present(id);
    this.tx(() => {
      this.db.prepare("UPDATE missions SET deleted=1,enabled=0,due=NULL,zip=x'' WHERE id=?").run(id);
      this.revokeTrigger(id);
      for (const row of this.db.prepare("SELECT id FROM runs WHERE mission=? AND state='queued'").all(id))
        this.finishInner(String(row.id), { status: "interrupted", error: "Mission removed before execution", attachments: [] });
      this.db.prepare("UPDATE trigger_events SET body=NULL WHERE mission=? AND body IS NOT NULL").run(id);
      this.db.prepare("DELETE FROM trigger_packages WHERE id=?").run(id);
    });
  }
  private due(now: number) {
    return this.db
      .prepare(
        "SELECT id,due,schedule FROM missions WHERE deleted=0 AND enabled=1 AND due<=? ORDER BY due,id",
      )
      .all(now) as { id: string; due: number; schedule: string }[];
  }
  private recordSkip(id: string, due: number, until: number, reason: string) {
    this.db
      .prepare("INSERT OR REPLACE INTO skips VALUES(?,?,?,?)")
      .run(id, due, until, reason);
  }
  private advance(
    m: { id: string; due: number; schedule: string },
    now: number,
    reason?: string,
  ) {
    if (reason) this.recordSkip(m.id, m.due, now, reason);
    const due = nextDue(JSON.parse(m.schedule), new Date(now));
    this.db.prepare("UPDATE missions SET due=? WHERE id=?").run(due, m.id);
    return due;
  }
  activeRun(id: string) {
    return this.db
      .prepare("SELECT id FROM runs WHERE mission=? AND state='running'")
      .get(id);
  }
  private start(id: string, max: number) {
    const m = this.present(id);
    const active = this.activeRun(id);
    if (active)
      return { run_id: String(active.id), disposition: "already_running", zip: undefined };
    if (!m.enabled) throw new Problem(409, "suspended", "Mission is suspended");
    if (this.activeCount() >= max)
      throw new Problem(409, "capacity", "Runner at capacity");
    const inputs = this.inputs(m);
    const run_id = randomUUID();
    this.db
      .prepare("INSERT INTO runs(id,mission,version,started,state) VALUES(?,?,?,?,'running')")
      .run(run_id, id, m.version, new Date().toISOString());
    return { run_id, disposition: "started", ...inputs };
  }
  private inputs(m: RunPackage) {
    const metadata = JSON.parse(m.manifest) as ReturnType<typeof publicManifest>;
    const bindings = secretBindings(metadata);
    const references: Record<string, string> = Object.create(null);
    for (const binding of bindings) {
      const ref = binding === null ? undefined : envReference(binding);
      if (ref && !Object.hasOwn(references, ref)) references[ref] = this.environment.resolve(ref);
    }
    this.telegram.captureReferences(metadata.allowed_destinations ?? [], references);
    const zip = bindings.includes(null)
      ? this.environment.open(m.zip, "zip:" + m.id + ":" + m.version)
      : Buffer.from(m.zip);
    return { zip, references };
  }
  issueTrigger(id: string) {
    this.present(id);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT OR REPLACE INTO trigger_tokens(mission,hash) VALUES(?,?)")
      .run(id, digest(Buffer.from("Bearer " + token)));
    return token;
  }
  revokeTrigger(id: string) {
    this.db.prepare("DELETE FROM trigger_tokens WHERE mission=?").run(id);
  }
  acceptsTrigger(id: string, authorization: string) {
    const row = this.db.prepare("SELECT hash FROM trigger_tokens WHERE mission=?").get(id);
    return !!row && timingSafeEqual(Buffer.from(String(row.hash), "hex"), Buffer.from(digest(Buffer.from(authorization)), "hex"));
  }
  enqueue(id: string, eventId: string, payload: unknown) {
    const body = encodeEvent(eventId, payload);
    const hash = digest(Buffer.from(body));
    return this.tx(() => {
      const previous = this.db.prepare("SELECT run,hash FROM trigger_events WHERE mission=? AND event_id=?").get(id, eventId);
      if (previous) {
        if (previous.hash !== hash) throw new Problem(409, "event_conflict", "Event already accepted with different payload");
        return String(previous.run);
      }
      const m = this.db.prepare("SELECT version,enabled FROM missions WHERE id=? AND deleted=0").get(id);
      if (!m) throw new Problem(404, "not_found", "Mission not installed");
      if (!m.enabled) throw new Problem(409, "suspended", "Mission is suspended");
      const run = randomUUID();
      this.db.prepare(`INSERT OR IGNORE INTO trigger_packages(id,version,zip,manifest)
        SELECT id,version,zip,manifest FROM missions WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM trigger_packages p WHERE p.id=missions.id AND p.version=missions.version)`).run(id);
      this.db.prepare("INSERT INTO runs(id,mission,version,started,state) VALUES(?,?,?,'','queued')").run(run, id, m.version);
      this.db.prepare("INSERT INTO trigger_events(mission,event_id,run,accepted,hash,body) VALUES(?,?,?,?,?,?)")
        .run(id, eventId, run, new Date().toISOString(), hash, body);
      return run;
    });
  }
  takeQueued(max: number): Launch[] {
    return this.tx(() => {
      const launches: Launch[] = [];
      const next = this.db.prepare(`SELECT r.id AS run_id,p.id,p.version,p.zip,p.manifest,e.body
        FROM runs r JOIN missions m ON m.id=r.mission JOIN trigger_events e ON e.run=r.id
        JOIN trigger_packages p ON p.id=r.mission AND p.version=r.version
        WHERE e.body IS NOT NULL AND r.state='queued' AND m.enabled=1 AND m.deleted=0
        AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.mission=r.mission AND a.state='running')
        ORDER BY e.seq LIMIT 1`);
      const slots = max - this.activeCount();
      while (launches.length < slots) {
        const row = next.get() as (RunPackage & { run_id: string; body: string }) | undefined;
        if (!row) break;
        try {
          const inputs = this.inputs(row);
          this.db.prepare("UPDATE runs SET state='running',started=? WHERE id=?").run(new Date().toISOString(), row.run_id);
          launches.push({ ...inputs, run_id: row.run_id, eventJson: row.body });
        } catch (err) {
          if (!(err instanceof Problem)) throw err;
          this.finishInner(row.run_id, { status: "failed", error: err.message, attachments: [] });
        }
        this.db.prepare("UPDATE trigger_events SET body=NULL WHERE run=?").run(row.run_id);
        this.db.prepare(`DELETE FROM trigger_packages WHERE id=? AND version=?
          AND NOT EXISTS (SELECT 1 FROM runs WHERE mission=? AND version=? AND state='queued')`)
          .run(row.id, row.version, row.id, row.version);
      }
      return launches;
    });
  }
  lookupRequest(id: string, mission: string) {
    const row = this.db
      .prepare("SELECT mission,run,disposition FROM requests WHERE id=?")
      .get(id);
    if (row && row.mission !== mission)
      throw new Problem(
        409,
        "request_conflict",
        "Request already belongs to another mission",
      );
    return row
      ? { run_id: String(row.run), disposition: String(row.disposition) }
      : undefined;
  }
  manual(id: string, request: string, max: number) {
    return this.tx(() => {
      const previous = this.lookupRequest(request, id);
      if (previous) return { ...previous, zip: undefined };
      const r = this.start(id, max);
      this.db
        .prepare("INSERT INTO requests VALUES(?,?,?,?)")
        .run(request, id, r.run_id, r.disposition);
      return r;
    });
  }
  tick(now: number, max: number) {
    return this.tx(() => {
      const launches: { run_id: string; zip: Buffer; references: Record<string, string> }[] = [];
      const minute = Math.floor(now / 60000) * 60000;
      for (const row of this.due(now)) {
        let m = row;
        const schedule = JSON.parse(m.schedule) as Schedule;
        if ("at" in schedule && now - m.due >= 60000) {
          this.advance(m, now, "runner_offline");
          continue;
        }
        if ("cron" in schedule && m.due < minute) {
          const due = this.advance(m, minute - 1, "runner_offline");
          if (due === null || due > now) continue;
          m = { ...m, due };
        }
        let reason: string | undefined;
        try {
          const r = this.start(m.id, max);
          if (r.zip) launches.push({ run_id: r.run_id, zip: r.zip, references: r.references });
          else reason = r.disposition;
        } catch (err) {
          if (err instanceof Problem && err.code === "capacity")
            reason = err.code;
          else if (err instanceof Problem && err.code === "missing_variable")
            reason = err.message;
          else throw err;
        }
        this.advance(m, now, reason);
      }
      return launches;
    });
  }
  activeCount() {
    return Number(
      this.db
        .prepare("SELECT count(*) AS n FROM runs WHERE state='running'")
        .get()!.n,
    );
  }
  private finishInner(id: string, out: Outcome) {
    const run = this.db
      .prepare("SELECT * FROM runs WHERE id=? AND state IN ('running','queued')")
      .get(id) as Run | undefined;
    if (!run) return;
    const { attachments: payload, ...fields } = out;
    const attachments = payload.map((file) => {
      const { bytes } = file;
      const key = randomUUID();
      this.db
        .prepare("INSERT INTO attachments VALUES(?,?,?,?)")
        .run(id, key, file.mime_type, bytes);
      return {
        id: key,
        name: file.name,
        mime_type: file.mime_type,
        size_bytes: bytes.length,
        sha256: digest(bytes),
        download_path: "/v1/outbox/" + id + "/attachments/" + key,
      };
    });
    const result = {
      runner_id: this.runnerId,
      run_id: id,
      mission_id: run.mission,
      mission_version: run.version,
      started_at: run.started || null,
      ...this.triggerMetadata(id),
      finished_at: new Date().toISOString(),
      ...fields,
      attachments,
    };
    this.db
      .prepare("UPDATE runs SET state=?,result=? WHERE id=?")
      .run(out.status, JSON.stringify(result), id);
  }
  finish(id: string, out: Outcome) {
    this.tx(() => this.finishInner(id, out));
  }
  private triggerMetadata(run: string) {
    const event = this.db.prepare("SELECT event_id,accepted AS accepted_at FROM trigger_events WHERE run=?").get(run);
    return event ? { origin: "api_trigger", ...event } : {};
  }
  run(id: string) {
    const r = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id) as
      Run | undefined;
    if (!r) throw new Problem(404, "not_found", "Unknown run");
    return r.result
      ? JSON.parse(r.result)
      : {
          run_id: r.id,
          mission_id: r.mission,
          mission_version: r.version,
          started_at: r.started || null,
          ...this.triggerMetadata(id),
          status: r.state,
        };
  }
  runs(outbox: boolean, limit: number, offset: number) {
    const where = outbox ? "WHERE r.result IS NOT NULL AND r.ack=0" : "";
    return this.db
      .prepare(
        "SELECT r.id FROM runs r LEFT JOIN trigger_events e ON e.run=r.id " +
          where +
          " ORDER BY COALESCE(e.accepted,r.started),r.id LIMIT ? OFFSET ?",
      )
      .all(limit, offset)
      .map((r) => this.run(String(r.id)));
  }
  artifact(run: string, id: string) {
    const row = this.db
      .prepare("SELECT bytes,mime FROM attachments WHERE run=? AND id=?")
      .get(run, id);
    if (!row) throw new Problem(404, "not_found", "Attachment unavailable");
    return {
      bytes: Buffer.from(row.bytes as Uint8Array),
      mime: String(row.mime),
    };
  }
  ack(run: string) {
    this.tx(() => {
      const r = this.run(run);
      if (r.status === "running" || r.status === "queued")
        throw new Problem(409, r.status, "Run has not finished");
      this.db.prepare("UPDATE runs SET ack=1 WHERE id=?").run(run);
      this.db.prepare("DELETE FROM attachments WHERE run=?").run(run);
    });
  }
}
