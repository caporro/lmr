import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Problem, triggerInputHint, type Bundle, type Harness, type HarnessStatus, type SendTool } from "../contract.js";
import { messageTool, openRunTools } from "./message-tool.js";
import { piTools } from "./pi-tools.js";
import { readPiModels, runPiRpc } from "./pi-rpc.js";

const parameters = z.strictObject({
  model: z.string().min(1).max(200),
  timeout_seconds: z.int().min(1).max(3600).default(600),
});

function modelIds(value?: string) {
  return [...new Set((value || "").split(",").map(id => id.trim()).filter(Boolean))];
}

export class Pi implements Harness {
  private readonly modelFilter: Set<string>;
  private readonly gatewayModels: string[];
  private catalog?: { expires: number; result: Promise<string[]> };
  private readonly provider: string;
  private readonly api: "openai-responses" | "openai-completions";
  private readonly baseUrl?: string;
  constructor(private config = process.env, private bin = "pi") {
    this.modelFilter = new Set(modelIds(config.LRP_PI_MODELS));
    this.gatewayModels = modelIds(config.LRP_PI_GATEWAY_MODELS);
    this.baseUrl = config.LRP_PI_BASE_URL || undefined;
    if (this.baseUrl) z.url({ protocol: /^https?$/ }).parse(this.baseUrl);
    this.provider = this.baseUrl ? "gateway" : "openai";
    this.api = z.enum(["openai-responses", "openai-completions"])
      .parse(config.LRP_PI_API || (this.baseUrl ? "openai-completions" : "openai-responses"));
    if (!this.baseUrl && this.api !== "openai-responses")
      throw new Error("LRP_PI_API overrides require LRP_PI_BASE_URL");
  }
  describe() {
    return { harness: { type: "pi", version: this.config.LRP_PI_VERSION || null }, runUsage: true, accountLimits: false };
  }
  private async providerEnvironment(state: string): Promise<NodeJS.ProcessEnv> {
    const key = this.config.LRP_PI_API_KEY;
    if (!key) throw new Problem(503, "login_required", "Pi API key is missing");
    if (this.baseUrl) {
      if (!this.gatewayModels.length)
        throw new Problem(503, "models_unavailable", "Configure LRP_PI_GATEWAY_MODELS for the custom gateway");
      await writeFile(join(state, "models.json"), JSON.stringify({ providers: {
        gateway: { baseUrl: this.baseUrl, api: this.api, apiKey: "$OPENAI_API_KEY", authHeader: true,
          models: this.gatewayModels.map(id => ({ id })) },
      } }), { mode: 0o600 });
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, LANG: process.env.LANG, HOME: state, PI_CODING_AGENT_DIR: state,
      OPENAI_API_KEY: key, PI_OFFLINE: "1",
    };
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"])
      if (this.config[name]) env[name] = this.config[name];
    return env;
  }
  private async readCatalog() {
    const state = await mkdtemp(join(tmpdir(), "lrp-pi-catalog-"));
    try {
      const env = await this.providerEnvironment(state);
      const models = await readPiModels(this.bin, state, env, this.provider);
      const available = this.modelFilter.size ? models.filter(id => this.modelFilter.has(id)) : models;
      if (!available.length)
        throw new Problem(503, "models_unavailable", "No eligible models in the Pi catalog");
      return available;
    } catch (error) {
      if (error instanceof Problem) throw error;
      // RPC and process diagnostics can contain provider credentials.
      throw new Problem(503, "harness_unavailable", "Unable to read the Pi model catalog");
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  }
  private availableModels() {
    if (this.catalog && this.catalog.expires > Date.now()) return this.catalog.result;
    const result = this.readCatalog().catch(error => {
      if (this.catalog?.result === result) this.catalog = undefined;
      throw error;
    });
    this.catalog = { expires: Date.now() + 60000, result };
    return result;
  }
  async health(): Promise<HarnessStatus> {
    try {
      await this.availableModels();
      return "ready";
    } catch (error) {
      return error instanceof Problem && error.code === "login_required" ? "login_required" : "unavailable";
    }
  }
  async inspect() {
    const models = await this.availableModels();
    return { ...this.describe(), parameters: {
      model: { type: "string", required: true, options: models, default: models[0] },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, default: 600 },
    } };
  }
  async validate(input: Record<string, unknown>) {
    const { model } = parameters.parse(input);
    if (!(await this.availableModels()).includes(model))
      throw new Problem(422, "unknown_model", "Model not enabled on this runner");
  }
  async run({ manifest: m, files, triggered }: Bundle, workspace: string, signal: AbortSignal,
    env: Record<string, string>, messages?: SendTool) {
    const { model, timeout_seconds } = parameters.parse(m.parameters);
    await this.validate(m.parameters);
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, AbortSignal.timeout(timeout_seconds * 1000), lifetime.signal]);
    const root = await realpath(workspace);
    const state = await mkdtemp(join(tmpdir(), "lrp-pi-"));
    let endpoint: Awaited<ReturnType<typeof openRunTools>> | undefined;
    try {
      const tools = piTools(root, env);
      if (messages) tools.push(messageTool(messages));
      endpoint = await openRunTools(tools, active, 2 * 1024 * 1024);
      const config = endpoint.config;
      const agentFile = join(state, "agent.md");
      await writeFile(agentFile, files.get(m.agent)!, { mode: 0o600 });
      await writeFile(join(state, "mcp.json"), JSON.stringify({ mcpServers: { lrp: {
        type: "http", url: config.serverUrl, headers: config.headers, exposure: "direct",
      } } }), { mode: 0o600 });
      return await runPiRpc({
        bin: this.bin, cwd: state, env: await this.providerEnvironment(state), provider: this.provider, model, stop: signal, active,
        pricingRef: !this.baseUrl && this.config.LRP_PI_VERSION ? "pi-model-catalog@" + this.config.LRP_PI_VERSION : undefined,
        args: ["--mode", "rpc", "--no-session", "--offline", "--no-approve", "--no-skills",
          "--no-context-files", "--no-prompt-templates", "--provider", this.provider, "--model", model,
          "--append-system-prompt", agentFile, "--tools", "mcp__lrp__*"],
        prompt: [
          "Execute the installed mission below using the lrp workspace tools. All tool paths are relative to the mission workspace.",
          ...(triggered ? [triggerInputHint] : []),
          "Package references are relative to package/. Read applicable skill instructions and their relative resources.",
          "Skills: " + JSON.stringify(m.skills.map(path => "package/" + path)),
          "Assets: " + JSON.stringify(m.assets.map(path => "package/" + path)),
          "Use run_script for packaged scripts and scripts you create in scripts/. The script receives the mission environment.",
          m.workspace === "persistent" ? "Keep reusable scripts and data in the persistent workspace." : "This workspace is temporary.",
          "Return final text, put attachments in output/, and optionally write structured data to result.json. Use tmp/ for scratch.",
          "Mission (" + m.mission + "):", files.get(m.mission)!.toString("utf8"),
        ].join("\n"),
      });
    } finally {
      lifetime.abort();
      try { await endpoint?.close(); } finally { await rm(state, { recursive: true, force: true }); }
    }
  }
}
