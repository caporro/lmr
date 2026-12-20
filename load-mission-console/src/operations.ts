import { z } from "zod";
import { id } from "../../src/contract.js";
import { type Row, type User, fail, Storage } from "./db.js";
import {
  Missions,
  metadata,
  changes,
  filePath,
  decode,
  encode,
} from "./missions.js";
import { Fleet } from "./runners.js";

export const lanes = [
  "Bozze",
  "Backlog",
  "In attesa",
  "In coda",
  "In esecuzione",
  "Concluse",
  "Da rivedere",
  "Sospese",
] as const;
const rev = z.number().int().positive(),
  encoding = z.enum(["utf8", "base64"]);
const filters = {
  runner_id: z.string().optional(),
  status: z.string().optional(),
  search: z.string().optional(),
  mode: z.string().optional(),
  dirty: z.boolean().optional(),
  outcome: z.string().optional(),
};
// Older installations may have persisted these console-generated messages in SQLite.
const legacyErrors = new Map([
  [
    "Runner irraggiungibile o risposta scaduta.",
    "The runner is unreachable or the request timed out.",
  ],
  [
    "Risposta runner oltre il limite.",
    "The runner response exceeds the size limit.",
  ],
  ["Risposta LRP non valida.", "Invalid LRP response."],
  ["Lista LRP non valida.", "Invalid LRP list."],
  ["Lista LRP troppo estesa.", "The LRP list exceeds the size limit."],
  ["Identità runner cambiata.", "The runner identity has changed."],
  [
    "Errore di comunicazione con il runner.",
    "Could not communicate with the runner.",
  ],
  ["Ricevuta LRP non valida.", "Invalid LRP receipt."],
  ["Errore runner", "Runner error"],
]);
function storedError(message: string | null) {
  return message && (legacyErrors.get(message) ?? message);
}
function mode(m: Row) {
  return !m.schedule
    ? "manual"
    : "cron" in m.schedule
      ? "cron"
      : "at" in m.schedule
        ? "at"
        : "immediate";
}
function lane(m: Row, runs: Row[], trigger: boolean) {
  if (runs.some((r) => r.status === "running")) return "In esecuzione";
  if (!m.enabled) return "Sospese";
  if (runs.some((r) => r.status === "queued")) return "In coda";
  if (m.next_due || trigger) return "In attesa";
  if (
    m.schedule?.at &&
    m.last_skipped &&
    m.last_skipped.scheduled_at === new Date(m.schedule.at).toISOString() &&
    (!runs.length || m.last_skipped.through > (runs[0].finished_at ?? ""))
  )
    return "Da rivedere";
  if (!runs.length) return "Backlog";
  return runs[0].status === "succeeded" ? "Concluse" : "Da rivedere";
}
function newest(a: Row, b: Row) {
  return String(
    b.finished_at ?? b.started_at ?? b.accepted_at ?? "",
  ).localeCompare(String(a.finished_at ?? a.started_at ?? a.accepted_at ?? ""));
}
export type Op = {
  doc: string;
  write: boolean;
  schema: z.ZodObject;
  invoke: (u: User, data: unknown) => Promise<any>;
};
export class Operations {
  tools: Record<string, Op> = {};
  constructor(
    readonly db: Storage,
    readonly missions = new Missions(db),
    readonly fleet = new Fleet(db, missions),
  ) {
    const add = <T extends z.ZodRawShape>(
      name: string,
      doc: string,
      write: boolean,
      shape: T,
      fn: (u: User, a: z.infer<z.ZodObject<T>>) => any,
    ) => {
      const schema = z.strictObject(shape);
      this.tools[name] = {
        doc,
        write,
        schema,
        invoke: async (u, data) => fn(u, schema.parse(data)),
      };
    };
    add(
      "list_runners",
      "List available runners and their last observed status.",
      false,
      { refresh: z.boolean().optional() },
      async (u, a) => {
        if (a.refresh)
          await Promise.all(
            fleet.list(u.id).map((r) => fleet.refresh(u.id, r.id)),
          );
        return fleet.list(u.id).map((r) => this.runnerView(u.id, r.id));
      },
    );
    add(
      "get_runner",
      "Get runner details, models, capabilities and limits.",
      false,
      {
        runner_id: id,
        refresh: z.boolean().optional(),
        limits: z.boolean().optional(),
      },
      async (u, a) => {
        if (a.refresh || a.limits)
          await fleet.refresh(u.id, a.runner_id, a.limits);
        return this.runnerView(u.id, a.runner_id);
      },
    );
    add(
      "list_missions",
      "List mission cards filtered by runner, column, start mode, outcome and draft changes.",
      false,
      filters,
      (u, a) =>
        this.cards(u.id).filter(
          (c) =>
            (!a.runner_id || a.runner_id === (c.runner_id ?? "unassigned")) &&
            (!a.status || c.status === a.status) &&
            (!a.mode ||
              (a.mode === "api_trigger" ? c.trigger : c.mode === a.mode)) &&
            (a.dirty === undefined || c.dirty === a.dirty) &&
            (!a.outcome || c.last_outcome === a.outcome) &&
            (!a.search ||
              c.title.toLowerCase().includes(a.search.toLowerCase())),
        ),
    );
    add(
      "get_mission",
      "Get the draft, installations, publication attempts, changes, versions and manifest preview.",
      false,
      {
        mission_id: id,
        runner_id: id.optional(),
        compare_version: rev.optional(),
      },
      (u, a) => this.detail(u.id, a.mission_id, a.runner_id, a.compare_version),
    );
    add(
      "create_mission",
      "Create a draft and return its mission_id and revision.",
      true,
      {
        title: metadata.shape.title,
        description: metadata.shape.description,
        mission_id: id.optional(),
      },
      (u, a) => missions.create(u.id, a.title, a.description, a.mission_id),
    );
    add(
      "update_mission",
      "Update metadata using the current draft revision.",
      true,
      { mission_id: id, revision: rev, changes },
      (u, a) => missions.save(u.id, a.mission_id, a.revision, a.changes),
    );
    add(
      "list_mission_files",
      "List files in the draft or an immutable version.",
      false,
      { mission_id: id, version: rev.optional() },
      (u, a) =>
        a.version
          ? JSON.parse(
              missions.version(u.id, a.mission_id, a.version).inventory,
            )
          : missions.get(u.id, a.mission_id).inventory,
    );
    add(
      "read_mission_file",
      "Read a complete file as UTF-8 or base64.",
      false,
      {
        mission_id: id,
        path: filePath,
        encoding: encoding.default("utf8"),
        version: rev.optional(),
      },
      async (u, a) => ({
        path: a.path,
        encoding: a.encoding,
        content: encode(
          await missions.file(u.id, a.mission_id, a.path, a.version),
          a.encoding,
        ),
      }),
    );
    add(
      "put_mission_file",
      "Add or replace a complete file in the draft.",
      true,
      {
        mission_id: id,
        revision: rev,
        path: filePath,
        encoding: encoding.default("utf8"),
        content: z.string(),
      },
      (u, a) =>
        missions.save(
          u.id,
          a.mission_id,
          a.revision,
          {},
          { path: a.path, bytes: decode(a.content, a.encoding) },
        ),
    );
    add(
      "delete_mission_file",
      "Delete a file from the draft.",
      true,
      { mission_id: id, revision: rev, path: filePath },
      (u, a) =>
        missions.save(
          u.id,
          a.mission_id,
          a.revision,
          {},
          { path: a.path, bytes: null },
        ),
    );
    add(
      "validate_mission",
      "Validate the LRP inputs for a revision and check compatibility with the selected runner.",
      false,
      { mission_id: id, revision: rev, runner_id: id.optional() },
      (u, a) => fleet.validate(u.id, a.mission_id, a.revision, a.runner_id),
    );
    add(
      "publish_mission",
      "Install the draft revision or an archived version. An immediate mission starts a run. To resolve a conflict after explicit confirmation, set after_version to the observed version.",
      true,
      {
        mission_id: id,
        runner_id: id,
        revision: rev.optional(),
        version: rev.optional(),
        after_version: rev.optional(),
      },
      (u, a) =>
        fleet.publish(
          u.id,
          a.mission_id,
          a.runner_id,
          a.revision,
          a.version,
          a.after_version,
        ),
    );
    add(
      "start_mission",
      "Start the installed mission. Reuse request_id to retry the same start request.",
      true,
      { mission_id: id, runner_id: id, request_id: id },
      (u, a) => fleet.start(u.id, a.runner_id, a.mission_id, a.request_id),
    );
    add(
      "set_mission_enabled",
      "Suspend or re-enable the mission on the selected runner.",
      true,
      { mission_id: id, runner_id: id, enabled: z.boolean() },
      (u, a) => fleet.enable(u.id, a.runner_id, a.mission_id, a.enabled),
    );
    add(
      "list_runs",
      "List runs and show which results are available in the console.",
      false,
      {
        runner_id: id.optional(),
        mission_id: id.optional(),
        version: rev.optional(),
        status: z.string().optional(),
      },
      (u, a) =>
        this.runs(u.id).filter(
          (r) =>
            (!a.runner_id || r.runner_id === a.runner_id) &&
            (!a.mission_id || r.mission_id === a.mission_id) &&
            (!a.version || r.mission_version === a.version) &&
            (!a.status || r.status === a.status),
        ),
    );
    add(
      "get_run",
      "Read run details and structured output. The result stays available for collection.",
      false,
      { runner_id: id, run_id: id },
      (u, a) => fleet.getRun(u.id, a.runner_id, a.run_id),
    );
    add(
      "collect_run_result",
      "Save the result and verified attachments, then acknowledge collection on the runner.",
      true,
      { runner_id: id, run_id: id },
      (u, a) => fleet.collect(u.id, a.runner_id, a.run_id),
    );
    add(
      "read_run_attachment",
      "Read an attachment previously collected by the console.",
      false,
      {
        runner_id: id,
        run_id: id,
        attachment_id: id,
        encoding: encoding.default("base64"),
      },
      (u, a) => {
        const f = fleet.attachment(
          u.id,
          a.runner_id,
          a.run_id,
          a.attachment_id,
        );
        return {
          name: f.name,
          encoding: a.encoding,
          content: encode(f.bytes, a.encoding),
        };
      },
    );
  }
  runnerView(owner: string, id: string) {
    const r = this.fleet.runner(owner, id);
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      remote_id: r.remote_id,
      seen: r.seen,
      error: storedError(r.error),
      info: r.snapshot.info,
      health: r.snapshot.health,
      parameters: r.snapshot.parameters,
      limits: r.snapshot.limits,
      active: r.snapshot.runs.filter((x) => x.status === "running").length,
      missions: r.snapshot.missions.length,
    };
  }
  cards(owner: string): Row[] {
    const drafts = this.db.all(
      "SELECT * FROM missions WHERE owner=? ORDER BY updated DESC",
      owner,
    );
    const cards: Row[] = [];
    const installed = new Set<string>();
    for (const r of this.fleet.list(owner)) {
      const confirmed = new Map(
        this.db
          .all(
            "SELECT mission,MAX(version) AS version FROM publications WHERE runner=? AND receipt IS NOT NULL GROUP BY mission",
            r.id,
          )
          .map((x) => [x.mission, x.version]),
      );
      const ready = new Set(r.snapshot.outbox);
      for (const result of this.db.all(
        "SELECT run FROM results WHERE runner=? AND acked=1",
        r.id,
      ))
        ready.delete(result.run);
      for (const m of r.snapshot.missions) {
        const mid = m.mission_id;
        installed.add(mid);
        const d = drafts.find((x) => x.id === mid);
        const runs = r.snapshot.runs
          .filter((x) => x.mission_id === mid)
          .sort(newest);
        const v = this.db.one(
          "SELECT meta,fingerprint FROM versions WHERE owner=? AND mission=? AND version=?",
          owner,
          mid,
          m.version,
        );
        const tracked = this.db.one(
          "SELECT receipt FROM publications WHERE runner=? AND mission=? AND version=? AND receipt IS NOT NULL",
          r.id,
          mid,
          m.version,
        );
        const pending = this.db.one(
          "SELECT version FROM publications WHERE runner=? AND mission=? AND state='pending' ORDER BY version DESC LIMIT 1",
          r.id,
          mid,
        );
        const trigger = this.db.one(
          "SELECT enabled FROM known_triggers WHERE runner=? AND mission=?",
          r.id,
          mid,
        )?.enabled;
        cards.push({
          id: mid,
          title: m.title,
          description: v
            ? JSON.parse(v.meta).description
            : d
              ? JSON.parse(d.meta).description
              : "",
          status: lane(m, runs, !!trigger),
          runner_id: r.id,
          runner: r.name,
          version: m.version,
          dirty: !!(d && v && tracked && d.fingerprint !== v.fingerprint),
          confirmed_version: confirmed.get(mid),
          observed_only: !tracked,
          remote_only: !d,
          mode: mode(m),
          trigger: !!trigger,
          enabled: m.enabled,
          last_outcome: runs.find((x) => x.finished_at)?.status,
          queued: runs.filter((x) => x.status === "queued").length,
          outbox: runs.filter((x) => ready.has(x.run_id)).length,
          next_due: m.next_due,
          last_skipped: m.last_skipped,
          seen: r.seen,
          offline: !!r.error,
          pending: pending?.version,
        });
      }
    }
    for (const d of drafts.filter((x) => !installed.has(x.id))) {
      const m = JSON.parse(d.meta);
      const pending = this.db.one(
        "SELECT p.version FROM publications p JOIN runners r ON r.id=p.runner WHERE r.owner=? AND p.mission=? AND p.state='pending' LIMIT 1",
        owner,
        d.id,
      );
      cards.push({
        id: d.id,
        title: m.title,
        description: m.description,
        status: "Bozze",
        runner_id: null,
        dirty: false,
        mode: mode(m),
        pending: pending?.version,
        updated: d.updated,
      });
    }
    return cards;
  }
  detail(
    owner: string,
    mission: string,
    rid?: string,
    compareVersion?: number,
  ) {
    const cards = this.cards(owner).filter((c) => c.id === mission);
    const installs = cards.filter((c) => c.runner_id);
    const selected = rid
      ? installs.find((c) => c.runner_id === rid)
      : installs[0];
    const runs = this.runs(owner).filter(
      (r) => r.mission_id === mission && (!rid || r.runner_id === rid),
    );
    if (
      !this.db.one(
        "SELECT id FROM missions WHERE owner=? AND id=?",
        owner,
        mission,
      )
    ) {
      if (!selected) return fail(404, "Mission not found.");
      return {
        mission_id: mission,
        remote_only: true,
        installations: installs,
        runs,
        meta: { title: selected.title, description: selected.description },
      };
    }
    const { d, manifest } = this.missions.preview(owner, mission);
    const versions = this.missions.listVersions(owner, mission);
    const base = compareVersion ?? selected?.version ?? versions[0]?.version;
    const v = versions.find((x) => x.version === base);
    if (compareVersion && !v) fail(404, "Version not found.");
    return {
      mission_id: mission,
      revision: d.revision,
      meta: d.meta,
      files: d.inventory,
      manifest,
      versions,
      installations: installs,
      runs,
      comparison_version: v?.version,
      diff: v
        ? this.missions.diff(d, this.missions.version(owner, mission, base))
        : null,
      attempts: this.db
        .all(
          "SELECT p.*,r.name AS runner_name FROM publications p JOIN runners r ON r.id=p.runner WHERE r.owner=? AND p.mission=? ORDER BY p.updated DESC",
          owner,
          mission,
        )
        .map((row) => ({ ...row, error: storedError(row.error) })),
      starts: this.db.all(
        "SELECT s.* FROM starts s JOIN runners r ON r.id=s.runner WHERE r.owner=? AND s.mission=? AND s.state='pending'",
        owner,
        mission,
      ),
    };
  }
  runs(owner: string): Row[] {
    const result: Row[] = [];
    for (const r of this.fleet.list(owner)) {
      const saved = this.db.all(
        "SELECT run,acked,result FROM results WHERE runner=?",
        r.id,
      );
      const runs = new Map(r.snapshot.runs.map((x) => [x.run_id, x]));
      for (const s of saved) runs.set(s.run, JSON.parse(s.result));
      for (const x of runs.values()) {
        const archived = saved.find((s) => s.run === x.run_id);
        result.push({
          run_id: x.run_id,
          runner_id: r.id,
          runner: r.name,
          mission_id: x.mission_id,
          mission_version: x.mission_version,
          title:
            r.snapshot.missions.find((m) => m.mission_id === x.mission_id)
              ?.title ?? x.mission_id,
          status: x.status,
          started_at: x.started_at,
          finished_at: x.finished_at,
          accepted_at: x.accepted_at,
          origin: x.origin,
          collected: !!archived,
          acked: !!archived?.acked,
          outbox: !archived?.acked && r.snapshot.outbox.includes(x.run_id),
        });
      }
    }
    return result.sort(newest);
  }
}
