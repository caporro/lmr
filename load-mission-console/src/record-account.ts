import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

// Import a dated observation from the operator. Never accept provider credentials.
const input = z.strictObject({
  remote_id: z.string().min(1),
  url: z.url(),
  email: z.email(),
  plan: z.string().trim().min(1).max(120).optional(),
  verified_at: z.iso.datetime({ offset: true }),
}).parse(JSON.parse(readFileSync(0, "utf8")));
const db = new DatabaseSync(join(process.env.DATA_DIR ?? "data", "console.sqlite"));
try {
  const date = new Date(input.verified_at);
  if (date.getTime() > Date.now()) throw new Error("Verification date is in the future.");
  const result = db.prepare(`
    INSERT INTO runner_accounts(runner,url,email,plan,verified_at)
    SELECT id,url,?,?,? FROM runners WHERE remote_id=? AND url=?
    ON CONFLICT(runner) DO UPDATE SET url=excluded.url,email=excluded.email,
      plan=excluded.plan,verified_at=excluded.verified_at
    WHERE excluded.verified_at >= runner_accounts.verified_at
  `).run(input.email, input.plan ?? null, date.toISOString(), input.remote_id, input.url);
  if (!result.changes)
    throw new Error("No matching runner or an account check is already more recent.");
} finally {
  db.close();
}
