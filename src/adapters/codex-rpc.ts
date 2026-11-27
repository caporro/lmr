import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Problem } from "../contract.js";

// Deliberately exclude LRP_TOKEN, storage keys, provider API keys and arbitrary
// deployment variables. Only declared mission variables are added by the caller.
export function codexEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "CODEX_HOME",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"])
    if (process.env[name]) env[name] = process.env[name];
  return env;
}

export function killGroup(child: ReturnType<typeof spawn>) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* process already exited */ }
}

// Short-lived stdio App Server connection. No local HTTP/WebSocket listener.
// Both stdout and diagnostics are kept out of API error messages.
export function codexRpc(bin: string, method: string, params: unknown = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["app-server", "--stdio", "-c", 'forced_login_method="chatgpt"'], {
      env: codexEnvironment(), stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let settled = false, buffer = "", bytes = 0;
    const decoder = new StringDecoder("utf8");
    const done = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      killGroup(child);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => done(new Problem(503, "harness_unavailable", "Codex probe timed out")), 20000);
    const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
    child.stdin.on("error", () => done(new Problem(503, "harness_unavailable", "Codex probe unavailable")));
    child.stderr.resume();
    child.once("error", () => done(new Problem(503, "harness_unavailable", "Codex executable unavailable")));
    child.once("close", () => done(new Problem(503, "harness_unavailable", "Codex probe ended unexpectedly")));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024)
        return done(new Problem(503, "harness_unknown", "Codex probe exceeded output limit"));
      buffer += decoder.write(chunk);
      let end: number;
      while (!settled && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let value: any;
        try { value = JSON.parse(line); }
        catch { return done(new Problem(503, "harness_unknown", "Invalid Codex probe response")); }
        if (value.id === 1) {
          if (value.error) return done(new Problem(503, "harness_unknown", "Codex initialization failed"));
          send({ method: "initialized", params: {} });
          send({ id: 2, method, params });
        } else if (value.id === 2) {
          if (value.error) return done(new Problem(503, "harness_unavailable", "Codex request unavailable"));
          done(undefined, value.result);
        }
      }
    });
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "lm-runner", version: "0.1.0" }, capabilities: { experimentalApi: false },
    } });
  });
}
