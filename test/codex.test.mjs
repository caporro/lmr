import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Codex, parseCodexLimits } from '../dist/adapters/codex.js';
import { server } from '../dist/server.js';
import { archive } from './helpers.mjs';
import { Antigravity } from '../dist/adapters/antigravity.js';
import { digest } from '../dist/contract.js';
import { unpack } from '../dist/bundle.js';
import { Store } from '../dist/store.js';

const fixture = fileURLToPath(new URL('./fixture-codex.mjs', import.meta.url));
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lrp-codex-test-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
function api(app) {
  return (method, url, payload) => app.inject({ method, url, payload, headers: {
    authorization: 'Bearer fixture-token', ...(Buffer.isBuffer(payload) ? { 'content-type': 'application/zip' } : {}),
  } });
}
async function waitResult(app, run) {
  const deadline = performance.now() + 25000;
  while (performance.now() < deadline) {
    const r = await app.inject({ url: '/v1/runs/' + run, headers: { authorization: 'Bearer fixture-token' } });
    const body = r.json();
    if (body.status !== 'running') return body;
    await delay(25);
  }
  throw new Error('fixture run did not finish');
}

test('Codex catalog, contextual efforts, validation, health and quota cache', async t => {
  const home = setup(t);
  const codex = new Codex(fixture, 'container');
  assert.equal(await codex.health(), 'ready');
  const d = await codex.inspect();
  assert.deepEqual(d.parameters.model.options, ['fixture-codex', 'fixture-other']);
  assert.deepEqual(d.parameters.reasoning_effort.options, ['low', 'high']);
  assert.deepEqual((await codex.inspect({ model: 'fixture-other' })).parameters.reasoning_effort.options, ['medium']);
  await assert.rejects(codex.validate({ model: 'missing' }), e => e.code === 'unknown_model');
  await assert.rejects(codex.validate({ model: 'fixture-codex', reasoning_effort: 'medium' }), e => e.code === 'invalid_effort');
  await assert.rejects(codex.validate({ model: 'fixture-codex', sandbox: 'container' }));
  const first = await codex.limits('test');
  assert.deepEqual(first, await codex.limits('test'));
  assert.equal(first.limits[0].windows[0].remaining_percent, 75);
  assert.equal(first.limits[0].windows[1].remaining_percent, 0);
  writeFileSync(join(home, 'signed-out'), '');
  assert.equal(await codex.health(), 'login_required');
  assert.equal(await new Codex('/not/a/codex', 'container').health(), 'unavailable');
});

test('Codex LRP lifecycle, mission environment, Unicode, usage, attachments and ACK', async t => {
  const dir = setup(t);
  const app = server({ token: 'fixture-token', runnerId: 'codex-fixture', name: 'Codex fixture',
    dataDir: join(dir, 'db'), max: 1, harness: new Codex(fixture, 'container'),
    environment: { key: 'ab'.repeat(32) } });
  t.after(() => app.close());
  const call = api(app);
  const info = (await call('GET', '/v1/info')).json();
  assert.equal(info.harness.type, 'codex');
  assert.equal(info.capabilities.missionEnvironment, true);
  const zip = archive(1, { parameters: { model: 'fixture-codex', reasoning_effort: 'low', timeout_seconds: 5 },
    env: { TASK_TOKEN: 'synthetic-fixture-secret' }, schedule: { immediate: true } });
  const response = await call('POST', '/v1/missions', zip);
  assert.equal(response.statusCode, 201, response.body);
  const receipt = response.json();
  assert.equal((await call('POST', '/v1/missions', zip)).json().run_id, receipt.run_id);
  const result = await waitResult(app, receipt.run_id);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.text, 'Verified and ready 🟢');
  assert.deepEqual(result.data, { rows: 1, variablePresent: true });
  assert.equal(result.usage.items[0].input_tokens, 10);
  assert.equal(result.usage.items[0].cached_input_tokens, 4);
  assert.equal(result.usage.items[0].output_tokens, 3);
  assert.equal(result.attachments[0].name, 'report.csv');
  assert.equal((await call('GET', result.attachments[0].download_path)).body, 'A,B\n1,2\n');
  assert.equal((await call('POST', '/v1/outbox/ack', { run_id: receipt.run_id })).statusCode, 204);
  assert.deepEqual((await call('GET', '/v1/outbox')).json().items, []);
});

test('Codex timeout, malformed events and sanitized process failures', async t => {
  const dir = setup(t);
  const app = server({ token: 'fixture-token', runnerId: 'codex-errors', name: 'Codex fixture',
    dataDir: join(dir, 'db'), max: 1, harness: new Codex(fixture, 'container') });
  t.after(() => app.close());
  for (const [index, file, expected] of [[0, 'hang', /timed out/], [1, 'invalid-json', /Invalid Codex/], [2, 'fail', /execution failed/]]) {
    const response = await app.inject({ method: 'POST', url: '/v1/missions',
      headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/zip' },
      payload: archive(1, { mission_id: 'failure-' + index, schedule: { immediate: true },
        parameters: { model: 'fixture-codex', timeout_seconds: file === 'hang' ? 1 : 5 } }, { ['package-marker-' + index]: '', [file]: '' }) });
    assert.equal(response.statusCode, 201, response.body);
    const result = await waitResult(app, response.json().run_id);
    assert.equal(result.status, 'failed');
    assert.match(result.error, expected);
    assert(!JSON.stringify(result).includes('secret upstream diagnostics'));
  }
});

test('Codex exposes the run-scoped outbound tool to its subprocess', async t => {
  const dir = setup(t);
  const sent = [];
  const app = server({ token: 'fixture-token', runnerId: 'codex-mcp', name: 'Codex fixture',
    dataDir: join(dir, 'db'), max: 1, harness: new Codex(fixture, 'container'),
    environment: { key: 'cd'.repeat(32), container: { BOT_TOKEN: 'synthetic-bot-token' } },
    telegramSender: async (...args) => { sent.push(args); } });
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/v1/missions',
    headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/zip' },
    payload: archive(1, { parameters: { model: 'fixture-codex', timeout_seconds: 20 }, schedule: { immediate: true },
      channels: { bot: { type: 'telegram', token: '$BOT_TOKEN', destinations: { room: { chat_id: '42' } } } } }) });
  assert.equal(response.statusCode, 201, response.body);
  const result = await waitResult(app, response.json().run_id);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].chat, '42');
  assert.equal(sent[0][1], 'fixture message');
});

test('Codex quota parser preserves unavailable fields rather than inventing zero', () => {
  const r = parseCodexLimits({ rateLimits: { limitId: 'shared', primary: { usedPercent: null }, secondary: null } }, 'runner');
  assert.deepEqual(r.limits[0].windows, [{ id: 'primary' }]);
  assert.throws(() => parseCodexLimits({}, 'runner'));
});

test('Codex rejects API-key authentication instead of silently using paid API access', async t => {
  const dir = setup(t);
  writeFileSync(join(dir, 'api-key'), '');
  const harness = new Codex(fixture, 'container');
  assert.equal(await harness.health(), 'login_required');
  await assert.rejects(harness.inspect(), e => e.code === 'login_required');
});

test('runner shutdown interrupts a Codex process and preserves its final delivery', async t => {
  const dir = setup(t);
  const options = { token: 'fixture-token', runnerId: 'codex-shutdown', name: 'Codex fixture',
    dataDir: join(dir, 'db'), max: 1, harness: new Codex(fixture, 'container') };
  let app = server(options);
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/v1/missions',
    headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/zip' },
    payload: archive(1, { schedule: { immediate: true }, parameters: { model: 'fixture-codex', timeout_seconds: 10 } }, { hang: '' }) });
  assert.equal(response.statusCode, 201, response.body);
  const run = response.json().run_id;
  await delay(200);
  await app.close();
  app = server(options);
  const result = (await app.inject({ url: '/v1/runs/' + run,
    headers: { authorization: 'Bearer fixture-token' } })).json();
  assert.equal(result.status, 'interrupted', JSON.stringify(result));
  const outbox = (await app.inject({ url: '/v1/outbox', headers: { authorization: 'Bearer fixture-token' } })).json();
  assert(outbox.items.some(r => r.run_id === run));
});

test('Codex rejects its reserved namespace for mission variables, references and managed credentials', async t => {
  const dir = setup(t);
  const options = { token: 'fixture-token', runnerId: 'codex-env', name: 'Codex', max: 1,
    dataDir: join(dir, 'db'), harness: new Codex(fixture, 'container') };
  assert.throws(() => server({ ...options, environment: { container: { CODEX_HOME: 'profile' } } }),
    /Reserved or invalid container variable/);
  const app = server(options);
  t.after(() => app.close());
  const call = api(app);
  for (const fields of [
    { env: { codex_home: 'value' } },
    { env: { MODE: '$CODEX_MODELS' } },
    { channels: { bot: { type: 'telegram', token: '$CODEX_API_KEY', destinations: {} } } },
  ]) {
    const res = await call('POST', '/v1/missions', archive(1, { parameters: { model: 'fixture-codex' }, ...fields }));
    assert.equal(res.statusCode, 422, res.body);
    assert.equal(res.json().error.code, 'invalid_package');
  }
  assert.equal((await call('PUT', '/v1/environment/CodeX_HOME', { value: 'profile' })).statusCode, 422);
  assert.equal((await call('POST', '/v1/channels', { id: 'bot', type: 'telegram', token: '$CODEX_API_KEY' })).statusCode, 422);
});

test('Codex accepts a complete 32 KiB agent and rejects a trailing instruction beyond that boundary on publication', async t => {
  const dir = setup(t);
  const app = server({ token: 'fixture-token', runnerId: 'codex-size', name: 'Codex', max: 1,
    dataDir: join(dir, 'db'), harness: new Codex(fixture, 'container') });
  t.after(() => app.close());
  const call = api(app);
  const boundary = 'è'.repeat(16 * 1024);
  const parameters = { model: 'fixture-codex' };
  const tooLarge = { 'agent.md': boundary + '\nRequired final rule.' };
  const rejected = await call('POST', '/v1/missions', archive(1, { parameters }, tooLarge));
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.match(rejected.json().error.message, /32768 bytes/);
  const accepted = await call('POST', '/v1/missions', archive(1, { parameters, schedule: { immediate: true } }, { 'agent.md': boundary }));
  assert.equal(accepted.statusCode, 201, accepted.body);
  const result = await waitResult(app, accepted.json().run_id);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  const update = await call('PUT', '/v1/missions/triage', archive(2, { parameters }, tooLarge));
  assert.equal(update.statusCode, 422);
  assert.equal((await call('GET', '/v1/missions/triage')).json().version, 1);
});

test('Antigravity runs a previously installed mission using CODEX_ variables after upgrade', async t => {
  const dir = setup(t);
  const dataDir = join(dir, 'db');
  const runnerId = 'agy-upgrade';
  const environment = { key: '12'.repeat(32), container: { CODEX_SOURCE: 'report-format-value' } };
  const env = { CODEX_REPORT_FORMAT: '$CODEX_SOURCE' };
  const files = { 'check.mjs': "if (process.env.CODEX_REPORT_FORMAT !== 'report-format-value') process.exit(1);" };
  // Seed the stored publication without asking the current harness to accept the legacy names.
  const { manifest } = await unpack(archive(1, {}, files));
  const zip = archive(1, { env }, files);
  const store = new Store(dataDir, runnerId);
  try {
    store.publish({ ...manifest, env }, zip, digest(zip), true);
  } finally {
    store.close();
  }
  const harness = new Antigravity(fileURLToPath(new URL('./fixture-agy.mjs', import.meta.url)));
  const app = server({ token: 'fixture-token', runnerId, name: 'Antigravity', max: 1, dataDir, environment, harness });
  t.after(() => app.close());
  const started = await api(app)('POST', '/v1/missions/triage/run', { request_id: 'after-upgrade' });
  assert.equal(started.statusCode, 202, started.body);
  const result = await waitResult(app, started.json().run_id);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
});
