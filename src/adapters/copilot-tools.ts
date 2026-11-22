import { inWorkspace, runScript, scriptParameters } from "./workspace-tools.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineTool, type PermissionHandler } from "@microsoft/copilot-sdk";
import { z } from "zod";
import { OUTPUT_LIMIT, safePath } from "../contract.js";
import { projectDirectory } from "../execution.js";

export function missionPermissions(
  root: string,
  telegram: boolean,
): PermissionHandler {
  return async (request) => {
    const deny = { kind: "reject" } as const;
    if (
      ("managedApprovalRequired" in request &&
        request.managedApprovalRequired) ||
      ("requestSandboxBypass" in request && request.requestSandboxBypass)
    )
      return deny;
    let allowed = false;
    switch (request.kind) {
      case "read":
        allowed =
          (await inWorkspace(root, request.path)) &&
          (!request.resolvedPath ||
            (await inWorkspace(root, request.resolvedPath)));
        break;
      case "write": {
        const paths = [
          request.resolvedPath ?? request.fileName,
          request.fileName,
          ...(request.fileEdits ?? []).flatMap((edit) =>
            [edit.before?.path, edit.after?.path].filter(
              (p): p is string => !!p,
            ),
          ),
        ];
        allowed = (
          await Promise.all(paths.map((p) => inWorkspace(root, p)))
        ).every(Boolean);
        break;
      }
      case "custom-tool":
        allowed = ["run_script", "write_output"].includes(request.toolName);
        break;
      case "mcp":
        allowed =
          telegram &&
          request.serverName === "lrp" &&
          ["invia_messaggio", "lrp-invia_messaggio"].includes(request.toolName);
    }
    return allowed ? { kind: "approve-once" } : deny;
  };
}

const outputFile = z.strictObject({
  name: z.string().refine(safePath).describe("Filename relative to output/"),
  content: z.string().describe("Exact UTF-8 text of the attachment"),
});

export function outputTool(root: string, signal: AbortSignal) {
  return defineTool("write_output", {
    description: "Create a new text attachment in the mission output directory.",
    parameters: outputFile,
    handler: async (input, invocation) => {
      const { name, content } = outputFile.parse(input);
      const active = invocation.signal
        ? AbortSignal.any([signal, invocation.signal])
        : signal;
      active.throwIfAborted();
      if (Buffer.byteLength(content) > OUTPUT_LIMIT)
        throw new Error("Attachment exceeds the output limit");
      let dir = await projectDirectory(join(root, "output"));
      const parts = name.split("/");
      const filename = parts.pop()!;
      for (const part of parts) dir = await projectDirectory(join(dir, part));
      await writeFile(join(dir, filename), content, {
        flag: "wx",
        mode: 0o600,
        signal: active,
      });
      return "Created output/" + name;
    },
  });
}

export function scriptTool(root: string, env: Record<string, string>, signal: AbortSignal) {
  return defineTool("run_script", {
    description: "Execute a script from package/ or scripts/ in the mission workspace with its declared environment.",
    parameters: scriptParameters,
    handler: (input, invocation) => runScript(root, env,
      invocation.signal ? AbortSignal.any([signal, invocation.signal]) : signal, input),
  });
}
