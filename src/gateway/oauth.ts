import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { GatewayStore, equal, hash, nonce } from "./store.js";
import { Problem } from "../contract.js";

const scopes = ["lrp:read", "lrp:write"];
const clientSchema = z.object({ redirect_uris: z.array(z.string().url()).min(1).max(8),
  client_name: z.string().max(100).optional(), token_endpoint_auth_method: z.literal("none").optional() });
function html(value: string) { return value.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!)); }
function scope(value: string | undefined) {
  const wanted = [...new Set((value ?? scopes.join(" ")).split(" ").filter(Boolean))];
  if (!wanted.length || wanted.some(s => !scopes.includes(s))) throw new Problem(400, "invalid_scope", "Unsupported OAuth scope");
  return wanted.join(" ");
}
type Grant = { client_id: string; redirect_uri: string; challenge: string; scope: string; state?: string };

export class GatewayAuth {
  private attempts = new Map<string, { count: number; reset: number }>();
  constructor(private store: GatewayStore, readonly origin: string, private loginSecret: string, private adminToken: string) {
    const u = new URL(origin);
    if (u.origin !== origin || (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
      throw new Error("MCP_PUBLIC_ORIGIN must be an HTTPS origin");
    if (loginSecret.length < 24 || adminToken.length < 24) throw new Error("Gateway credentials must be high entropy");
  }
  authorize(req: FastifyRequest) {
    const token = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return undefined;
    if (equal(token, this.adminToken)) return { scope: scopes.join(" ") };
    const row = this.store.db.prepare("SELECT scope FROM access_tokens WHERE id=? AND expires>?").get(hash(token), Date.now());
    return row ? { scope: String(row.scope) } : undefined;
  }
  private issued(client: string, granted: string, family = nonce()) {
    const access = nonce(), refresh = nonce(), now = Date.now();
    this.store.db.prepare("INSERT INTO access_tokens VALUES(?,?,?,?,?)").run(hash(access), client, granted, family, now + 3600000);
    this.store.db.prepare("INSERT INTO refresh_tokens VALUES(?,?,?,?,?,0)").run(hash(refresh), client, granted, family, now + 30 * 86400000);
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: granted };
  }
  routes(app: FastifyInstance) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    app.addHook("onRequest", async (req, reply) => {
      if (!req.url.startsWith("/oauth/")) return;
      const now = Date.now(), key = req.ip;
      let bucket = this.attempts.get(key);
      if (!bucket || bucket.reset <= now) { bucket = { count: 0, reset: now + 60000 }; this.attempts.set(key, bucket); }
      if (++bucket.count > 60) return reply.code(429).send({ error: "temporarily_unavailable" });
      if (this.attempts.size > 10000) for (const [k, v] of this.attempts) if (v.reset <= now) this.attempts.delete(k);
      reply.header("Cache-Control", "no-store");
    });
    app.get("/.well-known/oauth-protected-resource/mcp", async () => ({ resource: this.origin + "/mcp",
      authorization_servers: [this.origin], scopes_supported: scopes, bearer_methods_supported: ["header"] }));
    app.get("/.well-known/oauth-authorization-server", async () => ({ issuer: this.origin,
      authorization_endpoint: this.origin + "/oauth/authorize", token_endpoint: this.origin + "/oauth/token",
      registration_endpoint: this.origin + "/oauth/register", revocation_endpoint: this.origin + "/oauth/revoke",
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"], scopes_supported: scopes }));
    app.post("/oauth/register", { bodyLimit: 16384 }, async (req, reply) => {
      const c = clientSchema.parse(req.body);
      for (const uri of c.redirect_uris) {
        const u = new URL(uri);
        if (u.username || u.password || u.hash || (u.protocol !== "https:" &&
          !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))))
          return reply.code(400).send({ error: "invalid_redirect_uri" });
      }
      if (Number(this.store.db.prepare("SELECT count(*) AS n FROM clients").get()!.n) >= 1000)
        return reply.code(429).send({ error: "temporarily_unavailable" });
      const client_id = nonce();
      const metadata = { ...c, token_endpoint_auth_method: "none" };
      this.store.db.prepare("INSERT INTO clients VALUES(?,?,?)").run(client_id, JSON.stringify(metadata), Date.now());
      return reply.code(201).send({ client_id, client_id_issued_at: Math.floor(Date.now() / 1000), ...metadata,
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    });
    app.get("/oauth/authorize", async (req, reply) => {
      const q = z.object({ response_type: z.literal("code"), client_id: z.string().max(200), redirect_uri: z.string().url(),
        code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/), code_challenge_method: z.literal("S256"),
        state: z.string().max(2048).optional(), scope: z.string().optional(), resource: z.string().optional() }).parse(req.query);
      const row = this.store.db.prepare("SELECT metadata FROM clients WHERE id=?").get(q.client_id);
      if (!row || !(JSON.parse(String(row.metadata)).redirect_uris as string[]).includes(q.redirect_uri) ||
        (q.resource && q.resource !== this.origin + "/mcp")) return reply.code(400).send({ error: "invalid_request" });
      const grant: Grant = { client_id: q.client_id, redirect_uri: q.redirect_uri, challenge: q.code_challenge,
        scope: scope(q.scope), state: q.state };
      const ticket = nonce();
      this.store.db.prepare("DELETE FROM auth_sessions WHERE expires<=?").run(Date.now());
      this.store.db.prepare("INSERT INTO auth_sessions VALUES(?,?,?)").run(hash(ticket), JSON.stringify(grant), Date.now() + 600000);
      reply.header("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
      reply.header("Referrer-Policy", "no-referrer");
      return reply.type("text/html; charset=utf-8").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect LRP</title><h1>Connect your LRP runners</h1><p>Requested by ${html(new URL(q.redirect_uri).host)}.</p><p>Permissions: ${html(grant.scope)}. Write permission can start missions using your account quotas.</p><form method="post" action="/oauth/authorize"><input type="hidden" name="ticket" value="${html(ticket)}"><label>Gateway access key <input type="password" name="password" required autocomplete="current-password"></label><button type="submit">Authorize connection</button></form></html>`);
    });
    app.post("/oauth/authorize", { bodyLimit: 8192 }, async (req, reply) => {
      if (req.headers.origin !== this.origin) return reply.code(403).send({ error: "invalid_request" });
      const body = z.object({ ticket: z.string().max(200), password: z.string().max(512) }).parse(req.body);
      const row = this.store.db.prepare("SELECT request FROM auth_sessions WHERE id=? AND expires>?").get(hash(body.ticket), Date.now());
      if (!row || !equal(body.password, this.loginSecret)) return reply.code(401).send({ error: "access_denied" });
      const grant = JSON.parse(String(row.request)) as Grant;
      const code = nonce();
      this.store.transaction(() => {
        this.store.db.prepare("DELETE FROM auth_sessions WHERE id=?").run(hash(body.ticket));
        this.store.db.prepare("INSERT INTO auth_codes VALUES(?,?,?)").run(hash(code), JSON.stringify(grant), Date.now() + 300000);
      });
      const redirect = new URL(grant.redirect_uri);
      redirect.searchParams.set("code", code);
      if (grant.state !== undefined) redirect.searchParams.set("state", grant.state);
      return reply.code(302).header("Location", redirect.toString()).send();
    });
    app.post("/oauth/token", { bodyLimit: 16384 }, async (req, reply) => {
      const b = z.object({ grant_type: z.enum(["authorization_code", "refresh_token"]), client_id: z.string().max(200),
        code: z.string().max(200).optional(), code_verifier: z.string().max(128).optional(),
        redirect_uri: z.string().max(2048).optional(), refresh_token: z.string().max(200).optional(),
        resource: z.string().optional(), scope: z.string().optional() }).parse(req.body);
      if (b.resource && b.resource !== this.origin + "/mcp") return reply.code(400).send({ error: "invalid_target" });
      if (b.grant_type === "authorization_code") {
        const row = this.store.db.prepare("SELECT request FROM auth_codes WHERE id=? AND expires>?").get(hash(b.code ?? ""), Date.now());
        if (!row || !b.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier))
          return reply.code(400).send({ error: "invalid_grant" });
        const grant = JSON.parse(String(row.request)) as Grant;
        const challenge = Buffer.from(hash(b.code_verifier), "hex").toString("base64url");
        if (b.client_id !== grant.client_id || b.redirect_uri !== grant.redirect_uri || !equal(challenge, grant.challenge))
          return reply.code(400).send({ error: "invalid_grant" });
        return this.store.transaction(() => {
          this.store.db.prepare("DELETE FROM auth_codes WHERE id=?").run(hash(b.code!));
          return this.issued(grant.client_id, grant.scope);
        });
      }
      const row = this.store.db.prepare("SELECT * FROM refresh_tokens WHERE id=?").get(hash(b.refresh_token ?? ""));
      if (!row || row.client !== b.client_id || Number(row.expires) <= Date.now()) return reply.code(400).send({ error: "invalid_grant" });
      if (row.used) {
        this.store.transaction(() => {
          this.store.db.prepare("DELETE FROM access_tokens WHERE family=?").run(String(row.family));
          this.store.db.prepare("DELETE FROM refresh_tokens WHERE family=?").run(String(row.family));
        });
        return reply.code(400).send({ error: "invalid_grant" });
      }
      const granted = b.scope ? scope(b.scope) : String(row.scope);
      if (granted.split(" ").some(s => !String(row.scope).split(" ").includes(s))) return reply.code(400).send({ error: "invalid_scope" });
      return this.store.transaction(() => {
        this.store.db.prepare("UPDATE refresh_tokens SET used=1 WHERE id=?").run(hash(b.refresh_token!));
        return this.issued(b.client_id, granted, String(row.family));
      });
    });
    app.post("/oauth/revoke", { bodyLimit: 8192 }, async (req, reply) => {
      const b = z.object({ token: z.string().max(200), client_id: z.string().max(200) }).parse(req.body);
      const row = this.store.db.prepare("SELECT family FROM refresh_tokens WHERE id=? AND client=? UNION SELECT family FROM access_tokens WHERE id=? AND client=?")
        .get(hash(b.token), b.client_id, hash(b.token), b.client_id);
      if (row) this.store.transaction(() => {
        this.store.db.prepare("DELETE FROM access_tokens WHERE family=?").run(String(row.family));
        this.store.db.prepare("DELETE FROM refresh_tokens WHERE family=?").run(String(row.family));
      });
      return reply.code(200).send();
    });
  }
}
