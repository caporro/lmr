import { spawn } from "node:child_process";
import { once } from "node:events";
import { z } from "zod";
import type { Outcome } from "../contract.js";

const counters = z.object({
  input: z.int().nonnegative(), output: z.int().nonnegative(),
  cacheRead: z.int().nonnegative(), cacheWrite: z.int().nonnegative(),
});
const stats = z.object({ tokens: counters, cost: z.number().nonnegative() });
const assistant = z.object({
  role: z.literal("assistant"), stopReason: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: counters.extend({ cost: z.object({ total: z.number().nonnegative() }).optional() }).optional(),
});
const event = z.looseObject({ type: z.string() });
const catalogReply = z.object({
  type: z.literal("response"), id: z.literal("catalog"), command: z.literal("get_available_models"),
  success: z.literal(true), data: z.object({ models: z.array(z.object({
    provider: z.string(), id: z.string().min(1),
  })) }),
});

export async function readPiModels(bin: string, cwd: string, env: NodeJS.ProcessEnv, provider: string) {
  const child = spawn(bin, ["--mode", "rpc", "--offline", "--no-session", "--no-approve", "--no-mcp"], {
    cwd, env, stdio: ["pipe", "pipe", "ignore"], timeout: 10000, killSignal: "SIGKILL",
  });
  const closed = once(child, "close").catch(() => []);
  child.stdin.on("error", () => child.kill("SIGKILL"));
  try {
    child.stdin.write(JSON.stringify({ id: "catalog", type: "get_available_models" }) + "\n");
    for await (const record of records(child.stdout)) {
      if (record.type !== "response" || record.id !== "catalog") continue;
      const { data } = catalogReply.parse(record);
      return [...new Set(data.models.filter(m => m.provider === provider).map(m => m.id))];
    }
    throw new Error("Pi did not return its model catalog");
  } finally {
    child.stdin.end();
    await closed;
  }
}
type Result = Omit<Outcome, "attachments">;
type Options = {
  bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  model: string; provider: string; pricingRef?: string; prompt: string;
  stop: AbortSignal; active: AbortSignal;
};

async function* records(stream: NodeJS.ReadableStream) {
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const input of stream) {
    const bytes = Buffer.from(input);
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      size += end - start;
      if (size > 8 * 1024 * 1024) throw new Error("Oversized Pi record");
      chunks.push(bytes.subarray(start, end));
      if (lf < 0) break;
      yield event.parse(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
      chunks = [];
      size = 0;
      start = end + 1;
    }
  }
  if (size) throw new Error("Incomplete Pi record");
}

export async function runPiRpc(options: Options): Promise<Result> {
  const { active, stop, provider, model } = options;
  active.throwIfAborted();
  const child = spawn(options.bin, options.args, {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"],
    detached: process.platform !== "win32",
  });
  const closed = once(child, "close").catch(() => []);
  const kill = () => {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch { /* already exited */ }
  };
  active.addEventListener("abort", kill, { once: true });
  child.stdin.on("error", kill);
  function send(command: string, args: Record<string, unknown> = {}) {
    child.stdin.write(JSON.stringify({ id: command, type: command, ...args }) + "\n");
  }

  let finalText = "";
  let stopReason = "";
  let settled = false;
  let accepted = false;
  let missing = false;
  let haveUsage = false;
  let complete = false;
  let shutdown = false;
  let cost = 0;
  let tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let result: Result = { status: "failed", error: "Pi did not complete the mission" };
  try {
    send("set_model", { provider, modelId: model });
    for await (const record of records(child.stdout)) {
      if (record.type === "response") {
        if (record.success !== true) throw new Error("Pi RPC command failed");
        if (record.id === "set_model") send("prompt", { message: options.prompt });
        if (record.id === "prompt") {
          accepted = z.object({ disposition: z.literal("started") }).safeParse(record.data).success;
          if (!accepted) throw new Error("Pi did not start a run");
        }
        if (record.id === "get_session_stats") {
          const final = stats.safeParse(record.data);
          if (final.success && Object.entries(tokens).every(([k, n]) =>
            final.data.tokens[k as keyof typeof tokens] >= n)) {
            tokens = final.data.tokens;
            cost = final.data.cost;
            haveUsage = Object.values(tokens).some(n => n > 0);
            complete = haveUsage && !missing;
          }
          shutdown = true;
          child.stdin.end();
          break;
        }
      } else if (record.type === "message_end") {
        const message = assistant.safeParse(record.message);
        if (!message.success) continue;
        const { content, usage } = message.data;
        stopReason = message.data.stopReason;
        finalText = content.filter(c => c.type === "text").map(c => c.text || "").join("\n");
        if (usage && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite)) {
          haveUsage = true;
          for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[key] += usage[key];
          cost += usage.cost?.total ?? 0;
        } else missing = true;
      } else if (record.type === "auto_retry_start") {
        missing = true;
      } else if (record.type === "agent_settled") {
        settled = record.aborted === false;
        send("get_session_stats");
      }
    }
  } catch {
    // Raw provider errors and transcripts may contain mission data or credentials.
  } finally {
    if (shutdown && !active.aborted) {
      const grace = setTimeout(kill, 1000);
      try { await closed; } finally { clearTimeout(grace); }
    } else {
      kill();
      await closed;
    }
    active.removeEventListener("abort", kill);
  }
  if (accepted && settled && stopReason === "stop" && finalText.trim())
    result = { status: "succeeded", text: finalText };
  if (active.aborted) result = stop.aborted
    ? { status: "interrupted", error: "Pi run interrupted" }
    : { status: "failed", error: "Pi run timed out" };
  if (haveUsage) result.usage = {
    coverage: complete && !active.aborted ? "complete" : "partial",
    items: [{ provider, model, input_tokens: tokens.input, output_tokens: tokens.output,
      cache_read_tokens: tokens.cacheRead, cache_write_tokens: tokens.cacheWrite,
      total_tokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
      ...(options.pricingRef && cost > 0 && { cost: { amount: String(cost), currency: "USD",
        source: "estimated", pricing_ref: options.pricingRef } }),
    }],
  };
  return result;
}
