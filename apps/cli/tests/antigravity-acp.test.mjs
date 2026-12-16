import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openExecutor, probeExecutor } from '../dist/collab-executors.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tsp-test-antigravity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'agy fixture.mjs');
  await copyFile(new URL('./fixtures/antigravity-acp.mjs', import.meta.url), runtime);
  const events = async () => (await readFile(path.join(dir, 'acp.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const controller = new AbortController();
  return { runtime, events, controller, open: () => openExecutor('antigravity', controller.signal, runtime) };
}

test('ACP discovery never prompts, a fresh isolated turn accepts only this session’s text, history is opt-in', async t => {
  const f = await fixture(t);
  const executor = await f.open();
  assert.equal(executor.status, 'ready', executor.detail);
  assert.equal(executor.protocol, 'antigravity-acp');
  assert.deepEqual((await f.events()).map(row => row.method), ['initialize', 'session/new']);
  const input = { type: 'agent_message', sender: { type: 'agent', name: 'Luke' },
    request: 'private-question /goal 中文\n{"type":"text"}' };
  const saved = [];
  const save = (...args) => saved.push(args);
  assert.equal(await executor.respond(input, 'ephemeral', save), 'Nova 收到');
  assert.deepEqual(saved, []);
  assert.equal(await executor.respond('next', 'client', save), 'Nova 收到');
  assert.deepEqual(saved, [[true, 'ec19545b-0b2e-4fb7-bea3-73dabc8bc421']]);
  const rows = await f.events();
  assert.deepEqual(rows.filter(row => row.request).map(row => row.request), [input, { consultation: 'next' }]);
  const turns = rows.filter(row => row.method === 'initialize');
  assert.deepEqual(turns.map(row => row.client), [false, false, true]);
  assert.equal(new Set(turns.map(row => row.cwd)).size, 3);
  for (const { cwd, profile } of turns) assert.ok(!existsSync(cwd) && !existsSync(profile));
});

test('ACP refuses tool use, bad frames, partial answers and messages masquerading as completed replies', async t => {
  const f = await fixture(t);
  const { respond } = await f.open();
  assert.equal(typeof respond, 'function');
  for (const input of ['permission', 'tool', 'tool-update', 'transport', 'malformed', 'wrong-id',
    'partial', 'empty', 'error-text', 'oversize', 'flood']) {
    await assert.rejects(respond(input, 'client', () => assert.fail('must not save')), error =>
      !String(error).includes('sensitive-error') && !String(error).includes('must not save'), input);
  }
  const events = await f.events();
  assert.deepEqual(events.filter(row => row.permission).map(row => row.permission), ['cancelled']);
  for (const { profile } of events.filter(row => row.profile)) assert.ok(!existsSync(profile));
});

test('a completed ACP turn can flush its native state before exit', async t => {
  const f = await fixture(t);
  const { respond } = await f.open();
  assert.equal(await respond('slow-exit'), 'Nova 收到');
});

test('cancelling a running ACP turn stops the subprocess and leaves no temporary profile', async t => {
  const f = await fixture(t);
  const { respond } = await f.open();
  const pending = assert.rejects(respond('hang'), { name: 'AbortError' });
  for (let i = 0; i < 100 && !(await f.events()).some(row => row.request); i++) await delay(20);
  f.controller.abort();
  await pending;
  const events = await f.events();
  assert.equal(events.at(-1).method, 'session/cancel');
  assert.equal(existsSync(events.at(-1).profile), false);
});

test('ACP preflight refuses an incompatible server and distinguishes a missing login before claiming', async t => {
  const { runtime } = await fixture(t);
  const original = await readFile(runtime, 'utf8');
  await writeFile(runtime, original.replace('result: { protocolVersion: 1', 'result: { protocolVersion: 2'));
  assert.equal((await probeExecutor('antigravity', runtime)).status, 'unsupported');
  await writeFile(runtime, original.replace('result: { sessionId, models:', 'error: { code: -32000, message: "sensitive-error", models:'));
  const probe = await probeExecutor('antigravity', runtime);
  assert.equal(probe.status, 'model_required');
  assert.match(probe.detail, /登录/);
  assert.doesNotMatch(probe.detail, /sensitive-error/);
});
