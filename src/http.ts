import Fastify, { type FastifyServerOptions } from "fastify";
import { timingSafeEqual, createHash } from "node:crypto";
import { ZodError } from "zod";
import { Problem, ZIP_LIMIT } from "./contract.js";

const hash = (v: string) => createHash("sha256").update(v).digest();
export type HttpOptions = FastifyServerOptions & {
  https?: { cert: Buffer; key: Buffer };
};
export function http(token: string, options: HttpOptions = {}) {
  if (!token) throw new Error("A Bearer token is required");
  const app = Fastify({ bodyLimit: ZIP_LIMIT, ...options });
  const expected = hash("Bearer " + token);
  app.addHook("onRequest", async (req) => {
    if (!timingSafeEqual(hash(req.headers.authorization ?? ""), expected))
      throw new Problem(401, "unauthorized", "Valid Bearer token required");
  });
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status =
      err instanceof Problem
        ? err.status
        : err instanceof ZodError
          ? 422
          : (err.statusCode ?? 500);
    const code =
      err instanceof Problem
        ? err.code
        : err instanceof ZodError
          ? "invalid_input"
          : "http_error";
    if (status === 401) reply.header("WWW-Authenticate", "Bearer");
    reply
      .code(status)
      .send({
        error: {
          code,
          message:
            status === 500
              ? "Internal runner error"
              : err.message.slice(0, 600),
        },
      });
  });
  return app;
}
