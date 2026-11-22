import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { safePath } from "../contract.js";

// The workspace root is canonical. Check existing ancestors even for a new output file.
export async function inWorkspace(root: string, target: string) {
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

export const scriptParameters = z.strictObject({
  interpreter: z.enum(["python3", "node", "sh", "bash"]),
  path: z.string().refine((p) => safePath(p) && /^(package|scripts)\//.test(p)),
  args: z.array(z.string().max(4096)).max(64).optional(),
});

export async function runScript(root: string, env: Record<string, string>, active: AbortSignal, input: unknown) {
  const { interpreter, path, args = [] } = scriptParameters.parse(input);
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
}
