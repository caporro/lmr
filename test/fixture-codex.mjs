#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
assert.equal(process.env.LRP_TOKEN, undefined);
assert.equal(process.env.LRP_SECRETS_KEY, undefined);
assert.equal(process.env.OPENAI_API_KEY, undefined);
assert.equal(process.env.CODEX_API_KEY, undefined);
if (args[0] === 'app-server') {
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const r = JSON.parse(line);
    if (r.method === 'initialize') console.log(JSON.stringify({ id: r.id, result: { userAgent: 'fixture' } }));
    else if (r.method === 'account/read') console.log(JSON.stringify({ id: r.id,
      result: { account: existsSync(process.env.CODEX_HOME + '/signed-out') ? null :
        { type: existsSync(process.env.CODEX_HOME + '/api-key') ? 'apiKey' : 'chatgpt' } } }));
    else if (r.method === 'model/list') console.log(JSON.stringify({ id: r.id, result: { data: [
      { model: 'fixture-codex', isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
      { model: 'fixture-other', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
    ], nextCursor: null } }));
    else if (r.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: r.id,
      result: { rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300 }, secondary: { usedPercent: 100 } } } }));
  }
} else {
  assert(args.includes('exec') && args.includes('--ephemeral') && args.includes('--ignore-user-config'));
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  assert(args.includes('forced_login_method="chatgpt"'));
  assert(['danger-full-access', 'workspace-write'].includes(args[args.indexOf('--sandbox') + 1]));
  let prompt = '';
  for await (const b of process.stdin) prompt += b;
  assert(prompt.includes('package/mission.md'));
  assert(args.includes('project_root_markers=[]'));
  assert(args.includes('project_doc_max_bytes=32768'));
  const instructions = readFileSync('AGENTS.override.md');
  assert(instructions.equals(readFileSync('package/agent.md')));
  assert(instructions.length <= 32768);
  assert(!prompt.includes('synthetic-fixture-secret'));
  if (existsSync('package/hang')) await new Promise(r => setTimeout(r, 10000));
  if (existsSync('package/invalid-json')) { console.log('not-json'); process.exit(0); }
  if (existsSync('package/fail')) { console.error('secret upstream diagnostics'); process.exit(3); }
  const mcpUrl = args.find(a => a.startsWith('mcp_servers.lrp.url='));
  if (mcpUrl) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const header = args.find(a => a.startsWith('mcp_servers.lrp.http_headers='));
    const token = JSON.parse(header.slice(header.indexOf('Authorization=') + 14, -1));
    const client = new Client({ name: 'codex-fixture', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(mcpUrl.split('=')[1])), {
      requestInit: { headers: { Authorization: token } },
    }));
    const tools = await client.listTools();
    assert.equal(tools.tools[0].name, 'invia_messaggio');
    const result = await client.callTool({ name: 'invia_messaggio', arguments: { destinazione: 'room', testo: 'fixture message' } });
    assert(!result.isError);
    await client.close();
  }
  writeFileSync('output/report.csv', readFileSync('package/assets/data.csv'));
  writeFileSync('result.json', JSON.stringify({ rows: 1, variablePresent: process.env.TASK_TOKEN === 'synthetic-fixture-secret' }));
  const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Verified and ready 🟢' } }) + '\n';
  const b = Buffer.from(message);
  const split = b.indexOf(Buffer.from('🟢')) + 1;
  process.stdout.write(b.subarray(0, split));
  await new Promise(r => setTimeout(r, 10));
  process.stdout.write(b.subarray(split));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } }));
}
