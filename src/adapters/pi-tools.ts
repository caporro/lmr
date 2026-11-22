import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { safePath } from "../contract.js";
import { inWorkspace, runScript, scriptParameters } from "./workspace-tools.js";
import type { RunTool } from "./message-tool.js";

const file = z.string().refine(safePath);
const limit = 1024 * 1024;
function tool<T extends z.ZodObject>(
  name: string, description: string, schema: T,
  handle: (input: z.output<T>, signal: AbortSignal) => Promise<string>,
): RunTool {
  return {
    definition: ToolSchema.parse({ name, description, inputSchema: z.toJSONSchema(schema, { target: "draft-7" }) }),
    call: (args, signal) => handle(schema.parse(args), signal),
  };
}

export function piTools(root: string, env: Record<string, string>): RunTool[] {
  async function workspacePath(path: string) {
    if (!(await inWorkspace(root, path))) throw new Error("Outside workspace");
    return join(root, path);
  }
  return [
    tool("list_files", "List a workspace directory. Use . for the root.",
      z.strictObject({ path: z.union([z.literal("."), file]) }), async ({ path }) => {
        const entries = await readdir(await workspacePath(path), { withFileTypes: true });
        return entries.slice(0, 1024).map(e => e.name + (e.isDirectory() ? "/" : "")).join("\n");
      }),
    tool("read_file", "Read a UTF-8 workspace file (relative path).",
      z.strictObject({ path: file }), async ({ path }) => {
        const fd = await open(await workspacePath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await fd.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("Invalid file");
          const bytes = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) throw new Error("Incomplete read");
            offset += bytesRead;
          }
          return bytes.toString("utf8");
        } finally {
          await fd.close();
        }
      }),
    tool("write_file", "Create or replace a UTF-8 workspace file. Parent directories are created.",
      z.strictObject({ path: file, content: z.string() }), async ({ path, content }, signal) => {
        if (Buffer.byteLength(content) > limit) throw new Error("Text too large");
        const target = await workspacePath(path);
        const parent = dirname(target);
        await mkdir(parent, { recursive: true });
        const temp = join(parent, ".lrp-" + randomUUID());
        try {
          await writeFile(temp, content, { signal, flag: "wx", mode: 0o600 });
          await rename(temp, target);
        } finally {
          await rm(temp, { force: true });
        }
        return "Wrote " + path;
      }),
    tool("run_script", "Execute an interpreter script in package/ or scripts/ with the mission environment.",
      scriptParameters, (input, signal) => runScript(root, env, signal, input)),
  ];
}
