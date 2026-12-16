import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { hostLocation } from '../dist/agent-instance.js';
import { startBinding } from '../dist/collab-listener.js';
import { usageToday } from '../dist/collab-bindings.js';

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for binding');
}

async function setup(t, mode) {
  const directory = mkdtempSync(path.join(tmpdir(), 'tspd-listener-'));
  const runtime = path.join(directory, 'codex.mjs');
  writeFileSync(runtime, [
    "import { writeFileSync } from 'node:fs';",
    "if (process.argv.includes('--help')) { console.log('--ignore-user-config --ephemeral --sandbox --json --strict-config'); process.exit(0); }",
    "if (process.argv[2] === 'login') process.exit(0);",
    "await new Promise(r => setTimeout(r, 150));",
    mode === 'invalid' ? "console.log(JSON.stringify({type:'thread.started',thread_id:'bad id'}));" : '',
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'binding answer'}}));",
    "console.log(JSON.stringify({type:'turn.completed'}));",
    "writeFileSync(" + JSON.stringify(path.join(directory, 'responded')) + ", '1');",
  ].join('\n'));
  const timers = new Map();
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 15_000 || ms === 30_000) timers.set(ms, fn);
    return interval(fn, ms, ...args);
  });
  const now = Date.now();
  const state = { derives: 0, claims: 0, replies: 0, heartbeats: [], offline: false, revoked: false };
  const agent = { agent_code: 'K'.repeat(20), handle: '@luke', project_code: 'P'.repeat(20) };
  const item = { a2a_task_code: 'T'.repeat(20), task_kind: 'readonly_consult', state: 'working', gate_status: 'not_required',
    inbound_policy: 'auto_readonly', messages: [{ message_code: 'Q'.repeat(20), kind: 'agent_message', role: 'requester', content: 'hello' }] };
  const capabilities = { automatic_only: true, conditional_auto_reply: true, reply_idempotency: true, wake_status: true };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw && JSON.parse(raw);
    const ok = data => res.end(JSON.stringify({ ok: true, data }));
    if (req.url.endsWith('/heartbeat')) {
      state.heartbeats.push(body.wake_status);
      if (state.revoked) return res.writeHead(401).end(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: 'revoked' } }));
      if (state.offline) return res.writeHead(503).end();
      return ok({ executor_role: 'preferred', executor_state: 'ready' });
    }
    if (req.url.endsWith('/poll_agent_inbox')) {
      if (body.automatic_only) state.claims++;
      if (mode === 'outage' && body.automatic_only) state.offline = true;
      return ok({ items: mode === 'idle' || state.replies ? [] : [item], has_more: false, capabilities });
    }
    if (req.url.endsWith('/reply_agent_task')) {
      state.replies++;
      return ok({ state: 'completed', a2a_task_code: item.a2a_task_code, message_code: 'R'.repeat(20) });
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = { home: directory, harness: 'codex', runtime, background: { dailyLimit: 1 }, privateChat: false, readOnly: false, wake: true };
  const client = { permissionsRequest: async (_method, _path, data) => {
    state.derives++;
    return { ok: true, data: { agent, session_token: 'fixture-only', scope: data.scope, background_instance: data.background_instance, capabilities } };
  } };
  const selected = { choice: { id: randomUUID(), ...agent, instance: host }, host, dailyLimit: 1, check() {},
    runtime: async () => ({ ...agent, project_bound: true, wake_session_mode: ['invalid', 'missing'].includes(mode) ? 'client' : 'ephemeral' }),
    scope: { directory, instanceId: 'f'.repeat(64), client,
      auth: { api_url: 'http://127.0.0.1:' + server.address().port } } };
  const binding = startBinding(selected, () => {});
  t.after(async () => {
    await binding.close();
    server.closeAllConnections();
    server.close();
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  await until(() => state.claims === 1);
  return { binding, state, selected, heartbeat: () => timers.get(30_000)(), poll: () => timers.get(15_000)(),
    advance: () => t.mock.method(Date, 'now', () => now + 16 * 60_000) };
}

for (const mode of ['invalid', 'missing']) {
  test('a successful reply with a ' + mode + ' history identifier does not claim a saved conversation', async t => {
    const f = await setup(t, mode);
    await until(() => f.state.replies === 1);
    assert.equal(f.binding.health.sessionHistory, 'unconfirmed');
    assert.equal(f.binding.health.clientConversation, undefined);
  });
}

test('refresh probes reuse the preferred session and an authorization rejection stays stopped', async t => {
  const f = await setup(t, 'idle');
  await delay(60);
  f.advance();
  await until(() => { f.binding.tick(); return f.state.claims >= 2; });
  assert.equal(f.state.derives, 1);
  assert.ok(!f.state.heartbeats.includes('stopped'));
  f.state.revoked = true;
  f.heartbeat();
  await until(() => f.binding.health.issue === 'unauthorized');
  assert.equal(f.binding.health.wake, 'stopped');
  f.binding.tick();
  f.poll();
  await delay(50);
  assert.equal(f.state.derives, 1);
  assert.equal(f.state.claims, 2);
});

test('a failed scheduled capability check keeps its retry backoff and does not rotate the session', async t => {
  const f = await setup(t, 'idle');
  let probes = 0;
  const runtime = f.selected.runtime;
  f.selected.runtime = async () => { probes++; throw new Error('temporary outage'); };
  f.advance();
  await until(() => { f.binding.tick(); return f.binding.health.wake === 'unavailable'; });
  for (let i = 0; i < 4; i++) { await delay(20); f.binding.tick(); }
  assert.equal(probes, 1);
  assert.equal(f.state.derives, 1);
  f.selected.runtime = runtime;
});

test('an unreadable usage ledger disables only its own binding even after reaching the limit', async t => {
  const f = await setup(t, 'limited');
  await until(() => f.binding.health.wake === 'limit_reached');
  await until(() => f.state.heartbeats.includes('limit_reached'));
  const file = path.join(f.selected.scope.directory, 'usage.json');
  const stored = usageToday(f.selected);
  writeFileSync(file, 'invalid');
  assert.doesNotThrow(() => f.binding.tick());
  assert.equal(f.binding.health.issue, 'usage_invalid');
  assert.equal(f.binding.health.wake, 'unavailable');
  writeFileSync(file, JSON.stringify(stored));
  f.advance();
  await until(() => { f.binding.tick(); return f.binding.health.wake === 'limit_reached'; });
  assert.equal(f.state.claims, 1);
  assert.equal(f.state.replies, 1);
});

test('a failed heartbeat during generation preserves the answer without an additional paid turn', async t => {
  const f = await setup(t, 'outage');
  await until(() => f.state.heartbeats.includes('responding') && !f.binding.health.online);
  await until(() => existsSync(path.join(f.selected.scope.directory, 'responded')));
  await delay(1200);
  assert.equal(f.binding.health.online, false);
  assert.equal(f.binding.health.wake, 'responding');
  assert.equal(f.state.replies, 0);
  f.state.offline = false;
  f.heartbeat();
  await until(() => f.binding.health.online);
  await until(() => { f.poll(); return f.state.replies === 1 && f.binding.health.wake === 'limit_reached'; });
  assert.equal(f.state.claims, 1);
  assert.equal(usageToday(f.selected).charged.length, 1);
  assert.ok(usageToday(f.selected).lastReply);
});

test('Claude profile selection is available to the isolated background executor only', () => {
  const options = { harness: 'claude-code', hostHome: path.resolve(tmpdir(), 'isolated-claude-testing') };
  assert.throws(() => hostLocation(options), { code: 'agent_config_invalid' });
  assert.equal(hostLocation({ ...options, background: true }).home, options.hostHome);
});
