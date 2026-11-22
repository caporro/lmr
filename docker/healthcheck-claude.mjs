import { readFileSync } from 'node:fs';
try {
  const token = readFileSync(process.env.LRP_TOKEN_FILE, 'utf8').trim();
  const response = await fetch(`http://127.0.0.1:${process.env.PORT ?? 4100}/v1/info`, {
    headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok || (await response.json()).harness?.type !== 'claude-code') process.exit(1);
} catch { process.exit(1); }
