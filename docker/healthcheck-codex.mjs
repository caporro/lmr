import { readFileSync } from 'node:fs';
try {
  const token = process.env.LRP_TOKEN_FILE ? readFileSync(process.env.LRP_TOKEN_FILE, 'utf8').trim() : process.env.LRP_TOKEN;
  if (!token) process.exit(1);
  const r = await fetch(`http://127.0.0.1:${process.env.PORT ?? 4100}/v1/info`, {
    headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000),
  });
  if (!r.ok || (await r.json()).harness?.type !== 'codex') process.exit(1);
} catch { process.exit(1); }
