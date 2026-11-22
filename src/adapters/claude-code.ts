import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { openMessageTool } from "./message-tool.js";
import { Problem, type Bundle, type Harness, type HarnessStatus, type Inspection, type Outcome, type SendTool } from "../contract.js";

const exec = promisify(execFile);
const settings = z.strictObject({ model: z.string().min(1).max(200),
  reasoning_effort: z.enum(["low", "medium", "high"]).optional(),
  timeout_seconds: z.number().int().min(1).max(3600).default(600) });

function environment(): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "CLAUDE_CONFIG_DIR",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"])
    if (process.env[name]) result[name] = process.env[name];
  result.DISABLE_AUTOUPDATER = "1";
  result.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  return result;
}
function kill(child: ReturnType<typeof spawn>) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* already stopped */ }
}

export function claudeUsage(value: Record<string, any>, selected: string, complete: boolean) {
  const items: Record<string, unknown>[] = [];
  const mapping = { inputTokens: "input_tokens", outputTokens: "output_tokens",
    cacheReadInputTokens: "cache_read_tokens", cacheCreationInputTokens: "cache_creation_tokens" };
  if (value.modelUsage && typeof value.modelUsage === "object") {
    for (const [model, usage] of Object.entries(value.modelUsage) as [string, any][]) {
      const item: Record<string, unknown> = { provider: "anthropic", model };
      for (const [from, to] of Object.entries(mapping))
        if (Number.isSafeInteger(usage?.[from]) && usage[from] >= 0) item[to] = usage[from];
      if (Object.keys(item).length > 2) items.push(item);
    }
  }
  if (!items.length && value.usage && typeof value.usage === "object") {
    const item: Record<string, unknown> = { provider: "anthropic", model: selected };
    for (const [from, to] of Object.entries({ input_tokens: "input_tokens", output_tokens: "output_tokens",
      cache_read_input_tokens: "cache_read_tokens", cache_creation_input_tokens: "cache_creation_tokens" }))
      if (Number.isSafeInteger(value.usage[from]) && value.usage[from] >= 0) item[to] = value.usage[from];
    if (Object.keys(item).length > 2) items.push(item);
  }
  // CLI USD totals are estimates, not subscription charges. Do not report them as cost.
  return items.length ? { coverage: complete ? "complete" : "partial", items } : undefined;
}

export class ClaudeCode implements Harness {
  private readonly models: string[];
  constructor(private bin = process.env.CLAUDE_BIN || "claude",
    private sandbox: "container" | "dontAsk" = process.env.CLAUDE_SANDBOX_MODE === "container" ? "container" : "dontAsk") {
    this.models = [...new Set((process.env.CLAUDE_MODELS ?? "sonnet,opus,haiku").split(",").map(s => s.trim()).filter(Boolean))];
    if (!this.models.length) throw new Error("CLAUDE_MODELS must contain at least one model");
    if (process.env.CLAUDE_SANDBOX_MODE && !["container", "dontAsk"].includes(process.env.CLAUDE_SANDBOX_MODE))
      throw new Error("Invalid CLAUDE_SANDBOX_MODE");
  }
  private async auth() {
    let stdout: string;
    try {
      ({ stdout } = await exec(this.bin, ["auth", "status", "--json"], { env: environment(), timeout: 15000, maxBuffer: 1024 * 1024 }));
    } catch (e) {
      try {
        if (JSON.parse((e as { stdout?: string }).stdout ?? "").loggedIn === false)
          throw new Problem(503, "login_required", "Claude Code requires sign-in");
      } catch (parsed) { if (parsed instanceof Problem) throw parsed; }
      throw new Problem(503, "harness_unavailable", "Claude Code authentication probe unavailable");
    }
    let status: any;
    try { status = JSON.parse(stdout); } catch { throw new Problem(503, "harness_unknown", "Invalid Claude Code auth response"); }
    if (status.loggedIn !== true || status.authMethod !== "claude.ai")
      throw new Problem(503, "login_required", "Sign in to Claude Code with your Claude subscription");
  }
  describe() { return { harness: { type: "claude-code", version: process.env.CLAUDE_VERSION || null, sandbox: this.sandbox },
    accountLimits: false, runUsage: true }; }
  async health(): Promise<HarnessStatus> {
    try { await this.auth(); return "ready"; }
    catch (e) {
      if (e instanceof Problem) return e.code === "login_required" ? "login_required" : e.code === "harness_unavailable" ? "unavailable" : "unknown";
      return "unknown";
    }
  }
  async inspect(): Promise<Inspection> {
    await this.auth();
    return { ...this.describe(), parameters: {
      model: { type: "string", required: true, options: this.models, default: this.models[0] },
      reasoning_effort: { type: "string", options: ["low", "medium", "high"], default: "medium" },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, default: 600 },
    } };
  }
  async validate(input: Record<string, unknown>) {
    const p = settings.parse(input);
    if (!this.models.includes(p.model)) throw new Problem(422, "unknown_model", "Model is outside CLAUDE_MODELS");
    await this.auth();
  }
  async run({ manifest: m, files }: Bundle, cwd: string, signal: AbortSignal,
    missionEnv: Record<string, string>, messages?: SendTool): Promise<Omit<Outcome, "attachments">> {
    const p = settings.parse(m.parameters);
    const timeout = AbortSignal.timeout(p.timeout_seconds * 1000);
    const active = AbortSignal.any([signal, timeout]);
    active.throwIfAborted();
    const tool = messages?.destinations().length ? await openMessageTool(messages, active) : undefined;
    const args = ["-p", "--output-format", "json", "--no-session-persistence", "--setting-sources", "",
      "--strict-mcp-config", "--no-chrome", "--disable-slash-commands", "--permission-prompts", "none",
      "--permission-mode", this.sandbox === "container" ? "bypassPermissions" : "dontAsk", "--model", p.model];
    if (p.reasoning_effort) args.push("--effort", p.reasoning_effort);
    if (tool) args.push("--mcp-config", JSON.stringify({ mcpServers: { lrp: {
      type: "http", url: tool.config.serverUrl, headers: tool.config.headers,
    } } }));
    try {
      const instructions = join(cwd, "CLAUDE.md");
      await rm(instructions, { force: true });
      await writeFile(instructions, files.get(m.agent)!, { flag: "wx", mode: 0o600 });
      const prompt = ["Execute this installed LRP mission autonomously without asking a human to run steps.",
        "Read CLAUDE.md for the assigned agent instructions, then package/" + m.mission + ".",
        "Package-relative references resolve inside package/. Skill entrypoints: " + JSON.stringify(m.skills) + ".",
        "Input assets: " + JSON.stringify(m.assets) + ". Work only inside this workspace.",
        "Use tmp/ for scratch files, output/ for deliverables and result.json in the workspace root for optional structured data.",
        m.workspace === "persistent" ? "Keep reusable scripts and databases in scripts/ and data/ between runs." : "This is a temporary workspace.",
        "Declared mission variables are available to scripts. Do not reveal environment values or read credentials.",
        ...(tool ? ["Use the invia_messaggio MCP tool only for the granted destinations."] : []),
        "Finish with a final textual result."].join("\n");
      return await new Promise((resolve, reject) => {
        const child = spawn(this.bin, args, { cwd, env: { ...environment(), ...missionEnv },
          stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
        const stop = () => kill(child);
        active.addEventListener("abort", stop, { once: true });
        if (active.aborted) stop();
        let bytes = 0, oversized = false, body = "";
        const decoder = new StringDecoder("utf8");
        child.stderr.resume();
        child.stdin.on("error", () => {});
        child.stdout.on("data", (b: Buffer) => {
          bytes += b.length;
          if (bytes > 4 * 1024 * 1024) { oversized = true; stop(); }
          else body += decoder.write(b);
        });
        child.once("error", () => { active.removeEventListener("abort", stop); reject(new Error("Claude Code executable unavailable")); });
        child.once("exit", stop);
        child.once("close", code => {
          active.removeEventListener("abort", stop);
          const timedOut = active.aborted && active.reason === timeout.reason;
          const interrupted = active.aborted && !timedOut;
          let value: any;
          try { value = JSON.parse(body + decoder.end()); } catch {}
          const ok = code === 0 && !active.aborted && !oversized && value?.type === "result" && value.is_error === false;
          const usage = value && claudeUsage(value, p.model, ok);
          resolve({ status: interrupted ? "interrupted" : ok ? "succeeded" : "failed",
            ...(typeof value?.result === "string" ? { text: value.result } : {}),
            ...(!ok ? { error: timedOut ? "Claude Code execution timed out" : interrupted ? "Claude Code execution interrupted" :
              oversized ? "Claude Code output exceeded limit" : !value ? "Invalid Claude Code response" : "Claude Code execution failed" } : {}),
            ...(usage ? { usage } : {}),
          });
        });
        child.stdin.end(prompt);
      });
    } finally { if (tool) await tool.close(); }
  }
}
