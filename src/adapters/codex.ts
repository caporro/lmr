import { spawn } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { StringDecoder } from "node:string_decoder";
import { openMessageTool } from "./message-tool.js";
import { codexEnvironment, codexRpc, killGroup } from "./codex-rpc.js";
import { Problem, triggerInputHint, runnerPolicy, type Bundle, type Harness, type HarnessStatus, type Inspection,
  type Outcome, type SendTool } from "../contract.js";

const settings = z.strictObject({
  model: z.string().min(1).max(200),
  reasoning_effort: z.string().min(1).max(40).optional(),
  timeout_seconds: z.number().int().min(1).max(3600).default(600),
});
const modelSchema = z.object({
  model: z.string().min(1), isDefault: z.boolean().optional(),
  defaultReasoningEffort: z.string().optional(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })).default([]),
});
type Model = z.infer<typeof modelSchema>;

export function parseCodexLimits(input: any, runnerId: string) {
  const observed_at = new Date().toISOString();
  const source = input?.rateLimitsByLimitId && Object.keys(input.rateLimitsByLimitId).length
    ? Object.entries(input.rateLimitsByLimitId) : input?.rateLimits ? [[input.rateLimits.limitId ?? "codex", input.rateLimits]] : [];
  if (!source.length) throw new Problem(503, "limits_unavailable", "Codex account limits unavailable");
  return { limits: source.map(([name, report]: any) => ({
    provider: "openai", scope_id: runnerId + ":" + name, observed_at,
    windows: ["primary", "secondary"].flatMap(id => {
      const w = report?.[id];
      if (!w) return [];
      const result: Record<string, unknown> = { id };
      if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100)
        result.remaining_percent = 100 - w.usedPercent;
      if (Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0)
        result.duration_minutes = w.windowDurationMins;
      if (typeof w.resetsAt === "number" && w.resetsAt > 0 && w.resetsAt < 8640000000000)
        result.resets_at = new Date(w.resetsAt * 1000).toISOString();
      return [result];
    }),
  })) };
}

export class Codex implements Harness {
  readonly policy = runnerPolicy({ reservedEnvPrefixes: ["CODEX_"], maxAgentBytes: 32 * 1024 });
  private catalog?: { expires: number; promise: Promise<Model[]> };
  private quota?: { runner: string; expires: number; promise: Promise<ReturnType<typeof parseCodexLimits>> };
  constructor(private bin = process.env.CODEX_BIN || "codex",
    private sandbox: "container" | "workspace-write" = process.env.CODEX_SANDBOX_MODE === "container" ? "container" : "workspace-write") {
    if (process.env.CODEX_SANDBOX_MODE && !["container", "workspace-write"].includes(process.env.CODEX_SANDBOX_MODE))
      throw new Error("Invalid CODEX_SANDBOX_MODE");
  }
  private async account() {
    const value = await codexRpc(this.bin, "account/read", { refreshToken: true });
    if (!value?.account || value.account.type !== "chatgpt")
      throw new Problem(503, "login_required", "Codex requires a ChatGPT sign-in");
  }
  private models(): Promise<Model[]> {
    if (this.catalog && this.catalog.expires > Date.now()) return this.catalog.promise;
    const promise = (async () => {
      await this.account();
      const found: Model[] = [];
      let cursor: string | null = null;
      for (let n = 0; n < 20; n++) {
        const page = await codexRpc(this.bin, "model/list", { limit: 100, includeHidden: false, cursor });
        found.push(...z.array(modelSchema).parse(page.data));
        cursor = page.nextCursor ?? null;
        if (!cursor) break;
        if (n === 19) throw new Error("Model catalog too large");
      }
      const allowed = (process.env.CODEX_MODELS ?? "").split(",").map(s => s.trim()).filter(Boolean);
      const models = found.filter(m => !allowed.length || allowed.includes(m.model));
      if (!models.length) throw new Problem(503, "models_unavailable", "No eligible Codex models");
      return models;
    })().catch(error => {
      this.catalog = undefined;
      if (error instanceof Problem) throw error;
      throw new Problem(503, "harness_unknown", "Invalid Codex model catalog");
    });
    this.catalog = { expires: Date.now() + 60000, promise };
    return promise;
  }
  describe() {
    return { harness: { type: "codex", version: process.env.CODEX_VERSION || null, sandbox: this.sandbox },
      accountLimits: true, runUsage: true };
  }
  async health(): Promise<HarnessStatus> {
    try { await this.account(); await this.models(); return "ready"; }
    catch (err) {
      if (err instanceof Problem) {
        if (err.code === "login_required") return "login_required";
        if (["harness_unavailable", "models_unavailable"].includes(err.code)) return "unavailable";
      }
      return "unknown";
    }
  }
  async inspect(context: Record<string, string> = {}): Promise<Inspection> {
    const models = await this.models();
    const model = context.model ? models.find(m => m.model === context.model) : models.find(m => m.isDefault) ?? models[0];
    if (!model) throw new Problem(422, "unknown_model", "Model not available on this runner");
    const efforts = model.supportedReasoningEfforts.map(e => e.reasoningEffort);
    return { ...this.describe(), parameters: {
      model: { type: "string", required: true, options: models.map(m => m.model), default: model.model },
      ...(efforts.length ? { reasoning_effort: { type: "string", options: efforts, default: model.defaultReasoningEffort ?? efforts[0] } } : {}),
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, default: 600 },
    } };
  }
  async validate(input: Record<string, unknown>) {
    const p = settings.parse(input);
    const m = (await this.models()).find(m => m.model === p.model);
    if (!m) throw new Problem(422, "unknown_model", "Model not available on this runner");
    if (p.reasoning_effort && !m.supportedReasoningEfforts.some(e => e.reasoningEffort === p.reasoning_effort))
      throw new Problem(422, "invalid_effort", "Reasoning effort not supported by selected model");
  }
  async limits(runnerId: string) {
    if (this.quota && this.quota.runner === runnerId && this.quota.expires > Date.now()) return this.quota.promise;
    const promise = codexRpc(this.bin, "account/rateLimits/read").then(v => parseCodexLimits(v, runnerId)).catch(() => {
      this.quota = undefined;
      throw new Problem(503, "limits_unavailable", "Codex account limits unavailable");
    });
    this.quota = { runner: runnerId, expires: Date.now() + 60000, promise };
    return promise;
  }
  async run({ manifest: m, files, triggered }: Bundle, workspace: string, signal: AbortSignal,
    missionEnv: Record<string, string>, messages?: SendTool): Promise<Omit<Outcome, "attachments">> {
    const p = settings.parse(m.parameters);
    const timeout = AbortSignal.timeout(p.timeout_seconds * 1000);
    const active = AbortSignal.any([signal, timeout]);
    active.throwIfAborted();
    const tool = messages?.destinations().length ? await openMessageTool(messages, active) : undefined;
    const args = ["-a", "never", "-c", 'forced_login_method="chatgpt"', "-c", 'shell_environment_policy.inherit="all"',
      "-c", "project_root_markers=[]", "-c", "project_doc_max_bytes=" + this.policy.maxAgentBytes];
    if (tool) {
      args.push("-c", 'mcp_servers.lrp.url=' + JSON.stringify(tool.config.serverUrl),
        "-c", 'mcp_servers.lrp.http_headers={Authorization=' + JSON.stringify(tool.config.headers.Authorization) + '}',
        "-c", 'mcp_servers.lrp.required=true');
    }
    if (p.reasoning_effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(p.reasoning_effort));
    args.push("exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral", "--json",
      "--sandbox", this.sandbox === "container" ? "danger-full-access" : "workspace-write", "--model", p.model, "-");
    const instructions = join(workspace, "AGENTS.override.md");
    try {
      await rm(instructions, { force: true });
      await writeFile(instructions, files.get(m.agent)!, { flag: "wx", mode: 0o600 });
      const prompt = ["Execute this LRP mission autonomously. Do not ask a human to run or approve steps.",
        ...(triggered ? [triggerInputHint] : []),
        "Read package/" + m.mission + ". Package-relative references resolve inside package/.",
        "Skill entrypoints: " + JSON.stringify(m.skills) + ". Read relevant skill resources.",
        "Input assets: " + JSON.stringify(m.assets) + ".",
        m.workspace === "persistent" ? "Keep reusable scripts and databases in scripts/ and data/ between runs." : "This is a temporary workspace.",
        "Use tmp/ for scratch work. Deliver files in output/. Optionally write structured data to result.json in the workspace root.",
        "Declared mission environment variables are available to scripts. Never copy their values to prompts, logs or deliverables.",
        ...(tool ? ["Use the invia_messaggio MCP tool for outbound messages to granted destinations."] : []),
        "Finish with a final textual result. Do not modify the installed package."].join("\n");
      return await this.collect(args, prompt, workspace, active, timeout, missionEnv, p.model);
    } finally {
      if (tool) await tool.close();
    }
  }
  private collect(args: string[], prompt: string, cwd: string, signal: AbortSignal,
    timeout: AbortSignal, missionEnv: Record<string, string>, model: string): Promise<Omit<Outcome, "attachments">> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(this.bin, args, { cwd, env: { ...codexEnvironment(), ...missionEnv },
        stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      let buffer = "", bytes = 0, oversized = false, invalid = false, completed = false, text: string | undefined;
      const totals: Record<string, number> = {};
      const decoder = new StringDecoder("utf8");
      let measured = false;
      const kill = () => killGroup(child);
      signal.addEventListener("abort", kill, { once: true });
      if (signal.aborted) kill();
      child.stdin.on("error", () => { /* the close/error event determines the result */ });
      child.stderr.resume();
      const event = (line: string) => {
        if (!line.trim()) return;
        let e: any;
        try { e = JSON.parse(line); } catch { invalid = true; kill(); return; }
        if (e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") text = e.item.text;
        if (e.type === "turn.completed") {
          completed = true;
          for (const key of ["input_tokens", "output_tokens", "cached_input_tokens"])
            if (Number.isSafeInteger(e.usage?.[key]) && e.usage[key] >= 0) {
              totals[key] = (totals[key] ?? 0) + e.usage[key]; measured = true;
            }
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) { oversized = true; kill(); return; }
        buffer += decoder.write(chunk);
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          event(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        }
      });
      child.once("error", () => { signal.removeEventListener("abort", kill); reject(new Error("Codex executable unavailable")); });
      child.once("exit", kill);
      child.once("close", code => {
        signal.removeEventListener("abort", kill);
        event(buffer + decoder.end());
        const interrupted = signal.aborted && !timeout.aborted;
        const ok = code === 0 && completed && !signal.aborted && !oversized && !invalid;
        resolve({ status: interrupted ? "interrupted" : ok ? "succeeded" : "failed", text,
          ...(!ok ? { error: timeout.aborted ? "Codex execution timed out" : oversized ? "Codex output exceeded limit" :
            interrupted ? "Codex execution interrupted" : invalid ? "Invalid Codex response" : "Codex execution failed" } : {}),
          ...(measured ? { usage: { coverage: ok ? "complete" : "partial", items: [{ provider: "openai", model, ...totals }] } } : {}),
        });
      });
      child.stdin.end(prompt);
    });
  }
}
