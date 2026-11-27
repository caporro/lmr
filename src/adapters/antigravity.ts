import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectDirectory } from "../execution.js";
import { openMessageTool } from "./message-tool.js";
import { parseAccountLimits } from "./antigravity-limits.js";
import { z } from "zod";
import {
  Problem,
  triggerInputHint,
  type Bundle,
  type Harness,
  type HarnessStatus,
  type Inspection,
  type Outcome,
  type SendTool,
} from "../contract.js";

const exec = promisify(execFile);
const sandboxModes = z.enum(["antigravity", "container"]);
const settings = z.strictObject({
  model: z.string().min(1).max(200),
  timeout_seconds: z.number().int().min(1).max(3600).default(600),
});
function environment() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "LANG",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
  ])
    if (process.env[key]) env[key] = process.env[key];
  return env;
}
function collect(
  bin: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  missionEnv: Record<string, string>,
): Promise<{ body: string; code: number | null }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: { ...environment(), ...missionEnv },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let bytes = 0,
      tooLarge = false;
    const chunks: Buffer[] = [];
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    };
    signal.addEventListener("abort", kill, { once: true });
    const release = () => signal.removeEventListener("abort", kill);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) {
        tooLarge = true;
        kill();
      } else chunks.push(chunk);
    });
    child.stderr.resume(); // Diagnostics can include prompts, tokens or local account details.
    child.once("error", (error) => {
      release();
      reject(error);
    });
    child.once("exit", kill);
    child.once("close", (code) => {
      release();
      if (signal.aborted) reject(signal.reason);
      else if (tooLarge)
        reject(new Error("Antigravity response exceeded 4 MiB"));
      else resolve({ body: Buffer.concat(chunks).toString("utf8"), code });
    });
  });
}
export class Antigravity implements Harness {
  private cache?: { expires: number; models: string[] };
  private quotaCache?: {
    runnerId: string;
    expires: number;
    report: Promise<ReturnType<typeof parseAccountLimits>>;
  };
  constructor(
    private bin = process.env.AGY_BIN || "agy",
    private sandbox = sandboxModes.parse(process.env.AGY_SANDBOX_MODE ?? "antigravity"),
  ) {}
  private async models(fresh = false): Promise<string[]> {
    if (!fresh && this.cache && this.cache.expires > Date.now())
      return this.cache.models;
    let stdout: string;
    try {
      ({ stdout } = await exec(this.bin, ["models"], {
        env: environment(),
        timeout: 20000,
        maxBuffer: 1024 * 1024,
      }));
    } catch (error) {
      this.cache = undefined;
      const failure = error as {
        stderr?: string;
        stdout?: string;
        code?: string;
        signal?: string;
      };
      const diagnostic = [failure.stderr, failure.stdout]
        .filter(Boolean)
        .join("\n");
      if (
        /please sign in to view available models|(?:^|\n)\s*(?:error:\s*)?(?:authentication required|not signed in|you must (?:sign|log) in)\b/i.test(
          diagnostic,
        )
      )
        throw new Problem(
          503,
          "login_required",
          "Antigravity requires sign-in",
        );
      if (
        failure.signal ||
        [
          "ENOENT",
          "EACCES",
          "ETIMEDOUT",
          "ECONNREFUSED",
          "ENETUNREACH",
        ].includes(failure.code ?? "") ||
        /timed? ?out|timeout|connection refused|network is unreachable|no such host|connection reset|unavailable|could not resolve|network error|failed to connect/i.test(
          diagnostic,
        )
      )
        throw new Problem(
          503,
          "harness_unavailable",
          "Antigravity is unavailable",
        );
      throw new Problem(
        503,
        "harness_unknown",
        "Unable to determine Antigravity state",
      );
    }
    this.cache = undefined;
    const allowed = (process.env.AGY_MODELS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    const models = [
      ...new Set(
        stdout.split(/\r?\n/).flatMap((line) => {
          const match = /^([A-Za-z0-9][A-Za-z0-9._/-]*)\t+(.+)$/.exec(
            line.trim(),
          );
          if (!match) return [];
          const model = match[1];
          return !allowed.length || allowed.includes(model) ? [model] : [];
        }),
      ),
    ];
    if (!models.length)
      throw new Problem(
        503,
        "models_unavailable",
        "No eligible Antigravity models",
      );
    this.cache = { expires: Date.now() + 60000, models };
    return models;
  }
  async health(): Promise<HarnessStatus> {
    try {
      await this.models(true);
      return "ready";
    } catch (err) {
      if (err instanceof Problem) {
        if (err.code === "login_required") return "login_required";
        if (
          err.code === "harness_unavailable" ||
          err.code === "models_unavailable"
        )
          return "unavailable";
      }
      return "unknown";
    }
  }
  describe() {
    return {
      harness: {
        type: "antigravity",
        version: process.env.AGY_VERSION || null,
        sandbox: this.sandbox,
      },
      accountLimits: true,
      runUsage: true,
    };
  }
  async limits(runnerId: string) {
    const cached = this.quotaCache;
    if (cached && cached.runnerId === runnerId && cached.expires > Date.now())
      return cached.report;
    const report = exec(this.bin, ["--print", "/usage", "--output-format", "json", "--print-timeout", "15s"], {
      env: environment(),
      timeout: 20000,
      maxBuffer: 1024 * 1024,
    })
      .then(({ stdout }) => parseAccountLimits(stdout, runnerId))
      .catch(() => {
        if (this.quotaCache?.report === report) this.quotaCache = undefined;
        throw new Problem(503, "limits_unavailable", "Unable to read Antigravity account limits");
      });
    this.quotaCache = { runnerId, expires: Date.now() + 60000, report };
    return report;
  }
  async inspect(): Promise<Inspection> {
    const models = await this.models();
    return {
      ...this.describe(),
      parameters: {
        model: {
          type: "string",
          required: true,
          options: models,
          default: models[0],
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          default: 600,
        },
      },
    };
  }
  async validate(input: Record<string, unknown>) {
    const p = settings.parse(input),
      models = await this.models();
    if (!models.includes(p.model))
      throw new Problem(
        422,
        "unknown_model",
        "Model not available on this runner",
      );
  }
  async run(
    { manifest: m, files, triggered }: Bundle,
    workspace: string,
    signal: AbortSignal,
    env: Record<string, string>,
    messages?: SendTool,
  ): Promise<Omit<Outcome, "attachments">> {
    const p = settings.parse(m.parameters),
      model = p.model;
    const agents = await projectDirectory(join(workspace, ".agents"));
    const def = await projectDirectory(join(agents, "agents"));
    const definition = join(def, "lrp-mission.md");
    const timeout = AbortSignal.timeout(p.timeout_seconds * 1000);
    const active = AbortSignal.any([signal, timeout]);
    const tool = messages && await openMessageTool(messages, active);
    try {
      await rm(definition, { force: true });
      const front = [
        "---",
        "name: lrp-mission",
        "description: Installed LRP mission agent",
        "mainAgent: true",
        "subagent: false",
        "inheritCustomizations: false",
        ...(tool ? ["mcpServers: " + JSON.stringify([{ name: "lrp", ...tool.config }])] : []),
        "tools: [view_file, list_dir, find_by_name, grep_search, write_to_file, replace_file_content, multi_replace_file_content, run_command, manage_task]",
        "---",
        "",
      ];
      await writeFile(
        definition,
        front.join("\n") + files.get(m.agent)!.toString("utf8"),
        { flag: "wx", mode: 0o600 },
      );
      const prompt = [
        "Execute the installed mission using its assigned agent instructions.",
        ...(triggered ? [triggerInputHint] : []),
        "Read package/" +
          m.mission +
          " for the task. Paths in the package are relative to package/.",
        "Available skill entrypoints: " +
          JSON.stringify(m.skills) +
          ". Read relevant skills and their relative resources.",
        "Use run_command to execute mission scripts with their interpreter from the workspace. Declared environment variables are available to the process. Keep their values out of commands, messages, files and results.",
        ...(this.sandbox === "container"
          ? ["Launch the interpreter from the workspace root followed by the package/ or scripts/ path, for example python3 package/sync_jira.py or node scripts/check.mjs. Avoid shell wrappers and cd prefixes."]
          : []),
        "Input assets: " + JSON.stringify(m.assets) + ".",
        m.workspace === "persistent"
          ? "This is the same project across runs. Keep reusable scripts and databases in project paths such as scripts/ and data/."
          : "This workspace is temporary and is discarded after this run.",
        "package/ is refreshed from the published inputs. Use tmp/ for scratch files. tmp/ and output/ are reset each run.",
        "Return a final textual result. Put deliverable files in output/. Optionally write structured result data as result.json in the run root.",
      ].join("\n");
      const toolHint = tool ? "\nUse the invia_messaggio MCP tool for outbound Telegram messages. Supply destinazione and testo." : "";
      const container = this.sandbox === "container";
      const allow = [
        ...(container ? ["command(regex:(python3|node|sh|bash) (package|scripts)/.+)"] : []),
        ...(tool ? ["mcp(lrp/invia_messaggio)"] : []),
      ];
      const { body, code } = await collect(
        this.bin,
        [
          "-p",
          prompt + toolHint,
          "--agent",
          "lrp-mission",
          "--model",
          model,
          "--output-format",
          "json",
          ...(container ? [] : ["--sandbox"]),
          "--settings",
          JSON.stringify({
            enableTerminalSandbox: !container,
            toolPermission: container ? "request-review" : "proceed-in-sandbox",
            ...(allow.length && { permissions: { allow } }),
          }),
          "--mode",
          "accept-edits",
          "--disable-slash-commands",
          "--print-timeout",
          p.timeout_seconds + "s",
        ],
        workspace,
        active,
        env,
      );
      const result = z
        .object({
          status: z.string(),
          response: z.string().optional(),
          error: z.unknown().optional(),
          usage: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(JSON.parse(body));
      const ok = code === 0 && result.status === "SUCCESS";
      const item: Record<string, unknown> = { provider: "google", model };
      for (const field of [
        "input_tokens",
        "output_tokens",
        "thinking_tokens",
        "cache_read_tokens",
        "total_tokens",
      ]) {
        const n = result.usage?.[field];
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
          item[field] = n;
      }
      return {
        status: ok ? "succeeded" : "failed",
        text: result.response,
        ...(!ok
          ? { error: "Antigravity returned " + result.status.slice(0, 80) }
          : {}),
        ...(Object.keys(item).length > 2
          ? { usage: { coverage: "complete", items: [item] } }
          : {}),
      };
    } finally {
      if (tool) {
        await tool.close();
        await rm(definition, { force: true });
      }
    }
  }
}
