import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { channelId, Problem, type SendTool } from "../contract.js";
import { http } from "../http.js";

const name = "invia_messaggio";
const argumentsSchema = z.strictObject({
  destinazione: channelId,
  testo: z.string().min(1).max(8192),
});

// A private loopback endpoint for a single harness invocation. Its capability
// cannot authenticate against the runner API or select another run.
export async function openMessageTool(messages: SendTool, signal: AbortSignal) {
  const token = randomBytes(32).toString("hex");
  const app = http(token, { bodyLimit: 65536 });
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
    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      const destinations = messages.destinations();
      if (!destinations.length) return { tools: [] };
      return {
        tools: [
          {
            name,
            description:
              "Invia un messaggio Telegram a una destinazione della missione.",
            inputSchema: {
              type: "object",
              additionalProperties: false,
              required: ["destinazione", "testo"],
              properties: {
                destinazione: {
                  type: "string",
                  enum: destinations.map((d) => d.id),
                  description: JSON.stringify(destinations),
                },
                testo: {
                  type: "string",
                  description: "Testo del messaggio (fino a 4096 caratteri)",
                },
              },
            },
          },
        ],
      };
    });
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const input = argumentsSchema.safeParse(params.arguments);
      if (params.name !== name || !input.success)
        return {
          isError: true,
          content: [
            { type: "text", text: "Unknown tool or invalid arguments" },
          ],
        };
      try {
        await messages.send(input.data.destinazione, input.data.testo, active);
        return { content: [{ type: "text", text: "Messaggio inviato" }] };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof Problem
                  ? error.message
                  : "Invio non confermato",
            },
          ],
        };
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
      enabledTools: [name],
      tools: { [name]: { eager: true } },
    },
    async close() {
      lifetime.abort();
      await app.close();
    },
  };
}
