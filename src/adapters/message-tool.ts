import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { channelId, Problem, type SendTool } from "../contract.js";
import { http } from "../http.js";

const name = "invia_messaggio";
const argumentsSchema = z.strictObject({
  destinazione: channelId,
  testo: z.string().min(1).max(8192),
});

export interface RunTool {
  definition: Tool;
  available?(): boolean;
  call(args: unknown, signal: AbortSignal): Promise<string>;
}

export function messageTool(messages: SendTool): RunTool {
  return {
    available: () => messages.destinations().length > 0,
    get definition(): Tool {
      const destinations = messages.destinations();
      return {
        name,
        description: "Invia un messaggio Telegram a una destinazione della missione.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["destinazione", "testo"],
          properties: {
            destinazione: { type: "string", enum: destinations.map(d => d.id), description: JSON.stringify(destinations) },
            testo: { type: "string", description: "Testo del messaggio (fino a 4096 caratteri)" },
          },
        },
      };
    },
    async call(args, active) {
      const input = argumentsSchema.safeParse(args);
      if (!input.success) throw new Problem(422, "invalid_arguments", "Unknown tool or invalid arguments");
      await messages.send(input.data.destinazione, input.data.testo, active);
      return "Messaggio inviato";
    },
  };
}

export function openMessageTool(messages: SendTool, signal: AbortSignal) {
  return openRunTools([messageTool(messages)], signal);
}

// Each endpoint and bearer capability belong to one invocation.
export async function openRunTools(tools: RunTool[], signal: AbortSignal, bodyLimit = 65536) {
  const token = randomBytes(32).toString("hex");
  const app = http(token, { bodyLimit });
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  app.post("/mcp", async (req, reply) => {
    if (active.aborted || req.headers.origin) return reply.code(403).send();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const mcp = new Server(
      { name: "lrp", version: "1.0" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.filter(tool => tool.available?.() !== false).map(tool => tool.definition),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const tool = tools.find(t => t.definition.name === params.name);
      try {
        if (!tool) throw new Error("Unknown tool");
        const text = await tool.call(params.arguments, AbortSignal.any([active, extra.signal]));
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text:
          error instanceof Problem ? error.message :
          params.name === name ? "Invio non confermato" : "Tool failed: check the workspace path and arguments",
        }] };
      }
    });
    await mcp.connect(transport);
    reply.hijack();
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      await mcp.close();
    }
  });
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (_req, reply) =>
      reply.code(405).header("Allow", "POST").send(),
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    config: {
      serverUrl: address + "/mcp",
      headers: { Authorization: "Bearer " + token },
      enabledTools: tools.map(t => t.definition.name),
      tools: Object.fromEntries(tools.map(t => [t.definition.name, { eager: true }])),
    },
    async close() {
      lifetime.abort();
      await app.close();
    },
  };
}
