import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CopilotClient,
  RuntimeConnection,
  type SessionEvent,
} from "@microsoft/copilot-sdk";
import { z } from "zod";
import {
  Problem,
  triggerInputHint,
  type Bundle,
  type Harness,
  type HarnessStatus,
  type Outcome,
  type SendTool,
} from "../contract.js";
import { openMessageTool } from "./message-tool.js";
import { missionPermissions, outputTool, scriptTool } from "./copilot-tools.js";

const settings = z.strictObject({
  model: z.string().min(1).max(200),
  timeout_seconds: z.number().int().min(1).max(3600).default(600),
});

function runtime(workspace?: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new CopilotClient({
    // Empty mode disables the OS keyring even with useLoggedInUser enabled.
    mode: "coding-agent",
    github: { useLoggedInUser: true },
    runtime: RuntimeConnection.forSpawnedStdio({
      workingDirectory: workspace,
      baseDirectory: process.env.COPILOT_HOME || join(homedir(), ".copilot"),
      env,
    }),
    observability: { logLevel: "none" },
  });
}

// Include startup and all RPCs in the deadline. In particular a lost transport
// or a cancelled run must release its worker even if no final event arrives.
async function withClient<T>(
  client: CopilotClient,
  signal: AbortSignal,
  work: () => Promise<T>,
) {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([
      interrupted,
      (async () => {
        await client.start();
        signal.throwIfAborted();
        return work();
      })(),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
    if (signal.aborted) await client.forceStop();
    else await client.stop();
  }
}

export class Copilot implements Harness {
  constructor(private createClient = runtime) {}

  describe() {
    return {
      harness: {
        type: "copilot",
        version: process.env.COPILOT_VERSION || null,
      },
      accountLimits: true,
      runUsage: true,
    };
  }

  private async models() {
    try {
      const client = this.createClient();
      return await withClient(client, AbortSignal.timeout(20000), async () => {
        if (!(await client.getAuthStatus()).isAuthenticated)
          throw new Problem(
            503,
            "login_required",
            "Copilot requires device login",
          );
        const models = (await client.listModels()).filter(
          (m) => m.policy?.state !== "disabled",
        );
        const ids = [...new Set(models.map((m) => m.id))];
        if (!ids.length)
          throw new Problem(
            503,
            "models_unavailable",
            "No eligible Copilot models",
          );
        return ids;
      });
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(
        503,
        "harness_unavailable",
        "Copilot runtime or model catalog unavailable",
      );
    }
  }

  async health(): Promise<HarnessStatus> {
    try {
      await this.models();
      return "ready";
    } catch (err) {
      return err instanceof Problem && err.code === "login_required"
        ? "login_required"
        : "unavailable";
    }
  }

  async inspect() {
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
    const { model } = settings.parse(input);
    if (!(await this.models()).includes(model))
      throw new Problem(
        422,
        "unknown_model",
        "Model not available on this runner",
      );
  }

  async limits(runnerId: string) {
    try {
      const client = this.createClient();
      return await withClient(client, AbortSignal.timeout(20000), async () => {
        const { quotaSnapshots } = await client.rpc.account.getQuota({});
        const observed_at = new Date().toISOString();
        return {
          limits: Object.entries(quotaSnapshots).flatMap(([id, quota]) => {
            if (!quota) return [];
            const pct = quota.remainingPercentage;
            return [
              {
                provider: "github",
                group: id,
                scope_id: runnerId + ":" + id,
                observed_at,
                windows: [
                  {
                    id,
                    ...(!quota.isUnlimitedEntitlement &&
                      Number.isFinite(pct) &&
                      pct >= 0 &&
                      pct <= 100 && { remaining_percent: pct }),
                    ...(quota.resetDate &&
                      Number.isFinite(Date.parse(quota.resetDate)) && {
                        resets_at: new Date(quota.resetDate).toISOString(),
                      }),
                  },
                ],
              },
            ];
          }),
        };
      });
    } catch {
      throw new Problem(
        503,
        "limits_unavailable",
        "Unable to read Copilot account limits",
      );
    }
  }

  async run(
    { manifest, files, triggered }: Bundle,
    workspace: string,
    signal: AbortSignal,
    env: Record<string, string>,
    messages?: SendTool,
  ): Promise<Omit<Outcome, "attachments">> {
    const { model, timeout_seconds } = settings.parse(manifest.parameters);
    const lifetime = new AbortController();
    const active = AbortSignal.any([
      signal,
      AbortSignal.timeout(timeout_seconds * 1000),
      lifetime.signal,
    ]);
    const root = await realpath(workspace);
    const state = await mkdtemp(join(tmpdir(), "lrp-copilot-session-"));
    let tool: Awaited<ReturnType<typeof openMessageTool>> | undefined;
    const usage = new Map<string, Record<string, number>>();
    let completed = false;
    let summary: string | undefined;
    const onEvent = (event: SessionEvent) => {
      if (event.type === "session.task_complete" && !event.agentId) {
        completed = true;
        summary = event.data.summary;
      }
      if (event.type !== "assistant.usage") return;
      const data = event.data;
      const counters = usage.get(data.model) ?? {};
      for (const [name, value] of Object.entries({
        input_tokens: data.inputTokens,
        output_tokens: data.outputTokens,
        thinking_tokens: data.reasoningTokens,
        cache_read_tokens: data.cacheReadTokens,
        cache_write_tokens: data.cacheWriteTokens,
      })) {
        if (
          typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= 0
        )
          counters[name] = (counters[name] ?? 0) + value;
      }
      if (Object.keys(counters).length) usage.set(data.model, counters);
    };
    let outcome: Omit<Outcome, "attachments">;
    try {
      tool = messages && (await openMessageTool(messages, active));
      const client = this.createClient(root);
      const text = await withClient(client, active, async () => {
        const telegram = tool?.config;
        const session = await client.createSession({
          model,
          workingDirectory: root,
          configDirectory: state,
          clientName: "lm-runner",
          enableConfigDiscovery: false,
          github: { telemetryEnabled: false },
          hooks: { enableRepositoryHooks: false },
          instructions: {
            skipCustomInstructions: true,
            onDemandDiscovery: false,
          },
          agents: { localDiscoveryOnly: true },
          skills: { enabled: false, includedBuiltinSkills: [] },
          git: { enableHostGitOperations: false, coauthorEnabled: false },
          experiments: { enableExperimentalMode: false },
          state: {
            enableCrossSessionStore: false,
            memory: { enabled: false },
            skipEmbeddingRetrieval: true,
            embeddingCacheStorage: "in-memory",
          },
          systemMessage: {
            mode: "customize",
            sections: { environment_context: { action: "remove" } },
            content: files.get(manifest.agent)!.toString("utf8"),
          },
          tools: {
            search: { enabled: false },
            manageScheduleEnabled: false,
            availableTools: [
              "builtin:view",
              "builtin:create",
              "builtin:edit",
              "builtin:grep",
              "builtin:glob",
              "builtin:task_complete",
              "custom:write_output",
              "custom:run_script",
              ...(telegram ? ["mcp:lrp-invia_messaggio"] : []),
            ],
            definitions: [outputTool(root, active), scriptTool(root, env, active)],
          },
          permissions: { onRequest: missionPermissions(root, !!telegram) },
          mcp: {
            oauthTokenStorage: "in-memory",
            servers: telegram
              ? {
                  lrp: {
                    type: "http",
                    url: telegram.serverUrl,
                    headers: telegram.headers,
                    tools: telegram.enabledTools,
                  },
                }
              : {},
          },
          events: { onEvent },
        });
        await session.rpc.options.update({ plugins: { installed: [] } });
        await session.rpc.mode.set({ mode: "autopilot" });
        active.throwIfAborted();
        const prompt = [
          "Your workspace is " +
            root +
            ". Use this exact directory when a file tool needs an absolute path.",
          "Use view to read " +
            join(root, "package", manifest.mission) +
            " and execute the assigned mission. Resolve its input paths under " +
            join(root, "package") +
            " and write deliverables under " +
            join(root, "output") +
            ".",
          ...(triggered ? [triggerInputHint] : []),
          "Available skill entrypoints: " +
            JSON.stringify(manifest.skills) +
            ". Read relevant skills and their relative resources.",
          "Input assets: " + JSON.stringify(manifest.assets) + ".",
          "To deliver a text attachment, call write_output with its name relative to output/ and its exact content. Read any requested source with view first.",
          "Use run_script only to execute an existing interpreter script in package/ or scripts/. It does not accept shell commands. Declared environment variables are available to scripts. Keep their values private.",
          manifest.workspace === "persistent"
            ? "Keep reusable scripts and data in the persistent workspace."
            : "This workspace is temporary.",
          "Use tmp/ for scratch files. Return a final text response, put deliverables in output/, and optionally write structured data in result.json.",
          "Finish the work with the available tools before calling task_complete. Include the requested final answer in its summary.",
          ...(telegram
            ? [
                "Use lrp-invia_messaggio with destinazione and testo for Telegram.",
              ]
            : []),
        ].join("\n");
        const result = await session.sendAndWait(
          prompt,
          timeout_seconds * 1000,
        );
        if (!completed)
          throw new Error("Copilot did not signal task completion");
        const content = summary?.trim() || result?.data.content;
        if (!content?.trim() || Buffer.byteLength(content) > 4 * 1024 * 1024)
          throw new Error("Invalid final response");
        return content;
      });
      outcome = { status: "succeeded", text };
    } catch {
      outcome = signal.aborted
        ? { status: "interrupted", error: "Copilot run interrupted" }
        : {
            status: "failed",
            error: active.aborted
              ? "Copilot run timed out"
              : "Copilot could not complete the mission",
          };
    } finally {
      lifetime.abort();
      try {
        await tool?.close();
      } finally {
        await rm(state, { recursive: true, force: true });
      }
    }
    if (usage.size) {
      outcome.usage = {
        coverage: "partial",
        items: Array.from(usage, ([model, counters]) => ({
          provider: "github",
          model,
          ...counters,
        })),
      };
    }
    return outcome;
  }
}
