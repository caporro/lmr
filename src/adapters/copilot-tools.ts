import { spawn } from "node:child_process";
import { lstat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool, type PermissionHandler } from "@microsoft/copilot-sdk";
import { z } from "zod";
import { OUTPUT_LIMIT, safePath } from "../contract.js";
import { projectDirectory } from "../execution.js";

// The workspace root is canonical. Check existing ancestors even for a new output file.
async function inWorkspace(root: string, target: string) {
  const path = relative(root, resolve(root, target));
  if (path === ".." || path.startsWith(".." + sep) || isAbsolute(path))
    return false;
  let current = root;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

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

const script = z.strictObject({
  interpreter: z.enum(["python3", "node", "sh", "bash"]),
  path: z.string().refine((p) => safePath(p) && /^(package|scripts)\//.test(p)),
  args: z.array(z.string().max(4096)).max(64).optional(),
});

// A packaged script receives the mission bindings. They never become Copilot settings
// or credentials. Spawn directly and terminate the process group on cancellation.
export function scriptTool(
  root: string,
  env: Record<string, string>,
  signal: AbortSignal,
) {
  return defineTool("run_script", {
    description:
      "Execute a script from package/ or scripts/ in the mission workspace with its declared environment.",
    parameters: script,
    handler: async (input, invocation) => {
      const { interpreter, path, args = [] } = script.parse(input);
      const active = invocation.signal
        ? AbortSignal.any([signal, invocation.signal])
        : signal;
      if (
        !(await inWorkspace(root, path)) ||
        !(await lstat(join(root, path))).isFile()
      )
        throw new Error("Expected a regular workspace script");
      active.throwIfAborted();
      return new Promise<string>((done, fail) => {
        const child = spawn(interpreter, [path, ...args], {
          cwd: root,
          env: { PATH: process.env.PATH, LANG: process.env.LANG, ...env },
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
        const kill = () => {
          if (!child.pid) return;
          try {
            if (process.platform === "win32") child.kill("SIGKILL");
            else process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already exited */
          }
        };
        let size = 0;
        const chunks: Buffer[] = [];
        const collect = (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 65536) chunks.push(chunk);
          else kill();
        };
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        active.addEventListener("abort", kill, { once: true });
        child.once("exit", kill);
        child.once("error", () =>
          fail(new Error("Unable to launch mission script")),
        );
        child.once("close", (code) => {
          active.removeEventListener("abort", kill);
          if (active.aborted || size > 65536)
            return fail(new Error("Script interrupted or output too large"));
          let output = Buffer.concat(chunks).toString("utf8");
          for (const value of Object.values(env))
            if (value) output = output.replaceAll(value, "[redacted]");
          done("Exit code " + code + "\n" + output);
        });
      });
    },
  });
}
