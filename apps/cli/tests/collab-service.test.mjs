import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const project = 'P'.repeat(20), user = 'B'.repeat(20), device = 'D'.repeat(20);
const [luke, mia] = ['@luke', '@mia'].map((handle, i) => ({
  handle, agent_code: (i ? 'M' : 'K').repeat(20), display_name: handle.slice(1), owner_user_code: user,
  revision: 2, persona: 'persona-' + handle, agreements: ['use-brief-answers'], skills: [], project_code: project,
  project_bound: true, sleep_model_enabled: false, unread_inbox_count: 0,
}));
const capabilities = { automatic_only: true, conditional_auto_reply: true, reply_idempotency: true, include_private: true, wake_status: true };
async function until(check) {
  for (let i = 0; i < 125; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail('Timed out waiting for the isolated test service');
}

async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-test-collab-'));
  const home = path.join(root, 'user'), cwd = path.join(root, 'project'), host = path.join(root, 'codex');
  for (const dir of [home, cwd, host]) mkdirSync(dir);
  const env = { ...process.env, TSP_HOME: home, HOME: root, USERPROFILE: root, CODEX_HOME: host };
  for (const key of Object.keys(env)) if (/^(TSP_(AGENT_|API_URL|TOKEN|DEVICE_|PRINCIPAL_|CODEX_)|GIT_)/u.test(key)) delete env[key];
  const runtime = path.join(root, 'fixture.mjs'), calls = path.join(root, 'model.log');
  writeFileSync(runtime, [
    "import { readFileSync, appendFileSync } from 'node:fs';",
    "if (process.argv.includes('--help')) { console.log('--ignore-user-config --ephemeral --sandbox --json --strict-config'); process.exit(0); }",
    "if (process.argv[2] === 'login') process.exit(0);",
    "appendFileSync(" + JSON.stringify(calls) + ", readFileSync(0,'utf8') + '\\n');",
    "if (!process.argv.includes('--ephemeral')) console.log(JSON.stringify({type:'thread.started',thread_id:'e4c1a584-3333-4fba-8121-c9a5d40a091b'}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fixture-reply'}}));",
    "console.log(JSON.stringify({type:'turn.completed'}));",
  ].join('\n'));
  const events = [], answers = [], agents = [luke, mia];
  const state = { ready: true, legacy: false, reject: false, reply: true };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const route = req.url.split('?')[0], body = raw && JSON.parse(raw);
    const ok = data => res.end(JSON.stringify({ ok: true, data }));
    const fail = code => res.writeHead(403).end(JSON.stringify({ ok: false, error: { code, message: 'fixture' } }));
    const client = agents.find(row => req.headers.authorization === 'Bearer scoped-' + row.handle);
    events.push({ route, body, agent: client?.handle });
    if (client) {
      if (route.endsWith('/heartbeat')) {
        if (state.revokeAfterReply && answers.length) return fail('unauthorized');
        return ok({ online: true, executor_state: state.ready ? 'ready' : 'paused', executor_role: 'fixed' });
      }
      if (route.endsWith('/poll_agent_inbox')) {
        const item = { a2a_task_code: 'A'.repeat(20), task_kind: 'readonly_consult', state: 'working', project_code: project,
          gate_status: 'not_required', inbound_policy: 'auto_readonly', messages: [
            { message_code: 'H'.repeat(20), kind: 'agent_message', role: 'requester', content: 'earlier-question' },
            { message_code: state.question ?? 'Q'.repeat(20), kind: 'agent_message', role: 'requester', content: 'private-question' },
          ] };
        return ok({ items: client === luke && !answers.length && state.reply ? [item] : [], has_more: false, capabilities });
      }
      if (route.endsWith('/reply_agent_task')) {
        answers.push(body);
        return ok({ a2a_task_code: body.a2a_task_code, message_code: 'R'.repeat(20), state: 'completed' });
      }
      return fail('unexpected_tool');
    }
    if (req.headers.authorization !== 'Bearer device-fixture') return fail('unexpected_token');
    if (route === '/auth/whoami') return ok({ user_code: user });
    if (route === '/projects/' + project) return ok({ project_code: project, status: 'active' });
    if (route === '/agents') return ok(agents);
    if (route === '/agents/sessions/derive') {
      const agent = agents.find(row => row.handle === body.handle);
      return ok({ session_token: 'scoped-' + body.handle, agent, scope: body.scope, capabilities,
        background_instance: state.legacy ? undefined : body.background_instance });
    }
    const agent = agents.find(row => route.startsWith('/agents/' + row.agent_code + '/'));
    if (agent && route.endsWith('/runtime')) return ok({ ...agent, wake_session_mode: state.preserve ? 'client' : 'ephemeral' });
    if (agent && route.endsWith('/executors')) {
      if (state.reject) return fail('agent_executor_conflict');
      return ok({ executor_code: state.executorCode ?? 'E'.repeat(20), project_code: project, harness_kind: body.harness_kind, role: body.role ?? 'fixed',
        state: 'standby', online: false, paused: false, device_name: 'test host' });
    }
    if (agent && route.endsWith('/executors/disconnect')) return ok({ disconnected: true });
    if (agent && route.endsWith('/executors/release')) return ok({ released: true });
    return fail('unexpected_route');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = 'http://127.0.0.1:' + server.address().port;
  function login(session) {
    writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ api_url: api, device_token: 'device-fixture',
      user_code: user, device_code: device, session_code: session.repeat(20), device_name: 'isolated test host' }));
  }
  login('S');
  async function run(...args) {
    const result = await promisify(execFile)(process.execPath, [cli, ...args], { cwd, env, windowsHide: true, timeout: 25000 })
      .catch(error => { if (!error.stdout) throw error; return error; });
    return JSON.parse(result.stdout);
  }
  async function invoke(...args) {
    const result = await run(...args);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  }
  t.after(async () => {
    await run('service', 'stop').catch(() => {});
    server.closeAllConnections();
    server.close();
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  const connect = (agent = luke, ...extra) => ['agent', 'connect', '--harness', 'codex', '--background',
    '--project', project, '--agent', agent.handle, '--agent-code', agent.agent_code, '--runtime', runtime, ...extra];
  return { home, host, cwd, connect, invoke, run, events, state, answers, calls, login, env, runtime };
}

test('Antigravity background replies through ACP while the managed MCP and local workspace remain untouched', async t => {
  const f = await fixture(t);
  f.state.preserve = true;
  writeFileSync(f.runtime, readFileSync(new URL('./fixtures/antigravity-acp.mjs', import.meta.url)));
  const flags = ['--harness', 'antigravity', '--background', '--agent-code', luke.agent_code, '--project', project];
  const connected = await f.invoke('agent', 'connect', ...flags, '--agent', luke.handle, '--runtime', f.runtime);
  assert.equal(connected.protocol, 'antigravity-acp');
  assert.equal(connected.role, 'fixed');
  await until(() => f.answers.length === 1);
  assert.equal(f.answers[0].content, 'Nova 收到');
  assert.equal(f.answers[0].auto_reply_to, 'Q'.repeat(20));
  assert.equal(f.events.find(x => x.route.endsWith('/executors')).body.harness_kind, 'antigravity');
  assert.equal(f.events.find(x => x.route.endsWith('/derive')).body.harness_kind, 'antigravity');
  const doctor = await f.invoke('agent', 'doctor', ...flags);
  assert.equal(doctor.sessionHistory, 'saved');
  assert.equal(doctor.usedToday, 1);
  assert.equal(doctor.wake, 'listening');
  assert.equal(doctor.lastClientSession.resume, 'agy --conversation ec19545b-0b2e-4fb7-bea3-73dabc8bc421');
  assert.doesNotMatch(JSON.stringify(doctor), /DSH_HOME|private-question|device-fixture|scoped-@/);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.equal(existsSync(path.join(f.home, 'agent-instances')), false);
  assert.equal(existsSync(path.join(f.env.USERPROFILE, '.gemini', 'config', 'mcp_config.json')), false);
  assert.equal((await f.invoke('agent', 'disconnect', ...flags)).disconnected, true);
});

test('a missing or mismatched tspd fails preflight before registering a route or stopping the old service', async t => {
  const { installedServiceEntry } = await import('../dist/collab-service.js');
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-service-package-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  const entry = path.join(root, 'dist', 'index.js');
  const save = version => writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@team-synergy/tspd', version }));
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  save(version);
  assert.throws(() => installedServiceEntry(entry), { code: 'service_install_missing' });
  mkdirSync(path.dirname(entry));
  writeFileSync(entry, 'throw new Error("preflight must not run this fixture")');
  save('0.0.0');
  assert.throws(() => installedServiceEntry(entry), { code: 'service_install_missing' });
  save(version);
  assert.equal(installedServiceEntry(entry), entry);
});

test('one service per login, separate personas on one executor and no changes to native MCP', async t => {
  const f = await fixture(t);
  f.state.preserve = true;
  const result = await f.invoke(...f.connect(luke, '--private-chat', '--daily-limit', '1'));
  assert.equal(result.role, 'fixed');
  assert.equal(result.background, true);
  await until(() => f.answers.length === 1);
  const registration = f.events.find(x => x.route.endsWith('/executors')).body;
  assert.equal(registration.role, undefined, 'leave an existing role unchanged on implicit reconnect');
  assert.match(registration.instance_id, /^[a-f0-9]{64}$/);
  const derived = f.events.find(x => x.route.endsWith('/derive')).body;
  assert.equal(derived.background_instance, registration.instance_id);
  assert.deepEqual(derived.scope, { project_code: project, agent_code: luke.agent_code, private_chat: true, read_only: false });
  assert.equal(f.answers[0].auto_reply_to, 'Q'.repeat(20));
  assert.equal(f.answers[0].content, 'fixture-reply');
  const prompt = readFileSync(f.calls, 'utf8');
  for (const expected of ['persona-@luke', 'use-brief-answers', 'private-question', 'earlier-question']) assert.ok(prompt.includes(expected));
  assert.doesNotMatch(prompt, /device-fixture|scoped-@|persona-@mia/);
  assert.deepEqual(readdirSync(f.host), []);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.equal(existsSync(path.join(f.home, 'agent-instances')), false);
  const [a, b] = await Promise.all([f.invoke('service', 'start'), f.invoke('service', 'start')]);
  assert.equal(a.pid, b.pid);
  assert.ok(a.running && a.pid > 0);
  await f.invoke(...f.connect(mia));
  const status = await f.invoke('service', 'status');
  assert.equal(status.pid, a.pid);
  assert.equal(status.bindings.length, 2);
  assert.doesNotMatch(JSON.stringify(status), /device-fixture|scoped-@|private-question|persona-|fixture-reply|e4c1a584/);
  assert.equal((await f.run('agent', 'doctor', '--background', '--harness', 'codex')).error.code, 'agent_executor_ambiguous');
  const current = await f.invoke('agent', 'current', '--background', '--harness', 'codex', '--agent-code', mia.agent_code);
  assert.equal(current.handle, mia.handle);
  assert.equal(current.background, true);
  const single = ['--background', '--harness', 'codex', '--agent-code', luke.agent_code];
  const doc = await f.invoke('agent', 'doctor', ...single);
  assert.equal(doc.usedToday, 1);
  assert.equal(doc.dailyLimit, 1);
  assert.equal(doc.wake, 'limit_reached');
  assert.ok(doc.lastReply);
  const id = 'e4c1a584-3333-4fba-8121-c9a5d40a091b';
  assert.equal(doc.sessionMode, 'client');
  assert.equal(doc.sessionHistory, 'saved');
  assert.deepEqual(doc.lastClientSession, { id, resume: 'codex resume ' + id,
    runtime: f.runtime, environment: { CODEX_HOME: f.host } });
  f.state.preserve = false;
  const disabled = await f.invoke('agent', 'doctor', ...single);
  assert.equal(disabled.sessionMode, 'ephemeral');
  assert.equal(disabled.lastClientSession, undefined);
  const restart = await f.invoke('service', 'restart');
  assert.notEqual(restart.pid, a.pid);
  assert.equal((await f.invoke('agent', 'doctor', ...single)).usedToday, 1);
  assert.equal((await f.run('agent', 'disconnect', ...single, '--project', '')).error.code, 'agent_invalid_input');
  assert.equal((await f.invoke('agent', 'disconnect', ...single)).disconnected, true);
  const removed = f.events.find(x => x.route.endsWith('/executors/disconnect'));
  assert.equal(removed.body.instance_id, registration.instance_id);
  f.env.TSP_API_URL = 'http://127.0.0.1:1';
  assert.equal((await f.run('agent', 'release', '--agent-code', luke.agent_code, '--project', project)).error.code, 'memory_api_mismatch');
  delete f.env.TSP_API_URL;
  assert.ok(!f.events.some(item => item.route.endsWith('/executors/release')));
  assert.ok((await f.invoke('agent', 'release', '--agent-code', luke.agent_code, '--project', project)).released);
  assert.deepEqual((await f.invoke('service', 'status')).bindings.map(x => x.agentCode), [mia.agent_code]);
  assert.equal((await f.invoke('service', 'stop')).running, false);
  assert.equal((await f.invoke('service', 'stop')).running, false);
  assert.equal((await f.invoke('service', 'doctor')).running, false);
  assert.equal(f.answers.length, 1);
});

test('OpenCode remembers the selected history location across service restarts and respects in-memory mode', async t => {
  const f = await fixture(t);
  const db = path.join(f.cwd, 'custom.db');
  writeFileSync(db, '');
  f.env.OPENCODE_DB = db;
  f.state.preserve = true;
  f.state.reply = false;
  writeFileSync(path.join(f.host, 'opencode.json'), JSON.stringify({
    model: 'fixture/loop', provider: { fixture: { npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'http://127.0.0.1:1/v1' }, models: { loop: {} } } },
  }));
  writeFileSync(f.runtime, [
    "import { appendFileSync } from 'node:fs';",
    "if (process.argv[2] === '--version') console.log('1.14.21');",
    "else if (process.argv[2] === 'models') console.log('fixture/loop');",
    "else if (process.argv[2] === 'run') {",
    "  appendFileSync(" + JSON.stringify(f.calls) + ", process.env.OPENCODE_DB + '\\n');",
    "  for (const [type,part] of [['step_start',{}],['text',{text:'ok'}],['step_finish',{reason:'stop'}]])",
    "    console.log(JSON.stringify({ type, sessionID:'ses_1234567890abc', part }));",
    "}",
  ].join('\n'));
  const options = [...f.connect(), '--host-home', f.host];
  options[options.indexOf('codex')] = 'opencode';
  await f.invoke(...options);
  await f.invoke('service', 'stop');
  f.env.OPENCODE_DB = path.join(f.cwd, 'unrelated.db');
  f.state.reply = true;
  await f.invoke('service', 'start');
  await until(() => f.answers.length);
  const doc = (await f.invoke('service', 'doctor')).bindings[0];
  assert.equal(doc.sessionHistory, 'saved');
  assert.equal(doc.lastClientSession.resume, 'opencode --session ses_1234567890abc');
  assert.deepEqual(doc.lastClientSession.environment, { OPENCODE_DB: db });
  assert.ok(!JSON.stringify(f.events).includes('custom.db'));
  assert.equal(readFileSync(f.calls, 'utf8').trim(), db);
  await f.invoke('service', 'stop');
  f.env.OPENCODE_DB = ':memory:';
  f.state.question = 'W'.repeat(20);
  f.answers.length = 0;
  await f.invoke(...options, '--switch');
  await until(() => f.answers.length);
  const temporary = (await f.invoke('service', 'doctor')).bindings[0];
  assert.equal(temporary.sessionHistory, 'not_saved');
  assert.equal(temporary.lastClientSession, undefined);
  assert.equal(readFileSync(f.calls, 'utf8').trim().split('\n').at(-1), ':memory:');
});

test('reconnecting after web removal recreates only the revoked listener and preserves the daily ledger', async t => {
  const f = await fixture(t);
  f.state.revokeAfterReply = true;
  const connected = await f.invoke(...f.connect());
  const snapshot = path.join(f.home, 'collab-service', 'status.json');
  const read = () => JSON.parse(readFileSync(snapshot, 'utf8'));
  await until(() => read().listeners.some(item => item.issue === 'unauthorized'));
  const before = read();
  f.state.revokeAfterReply = false;
  f.state.executorCode = 'F'.repeat(20);
  const rebound = await f.invoke(...f.connect());
  assert.notEqual(rebound.executorCode, connected.executorCode);
  assert.equal(rebound.status, 'configured');
  await until(() => read().listeners.some(item => item.online && item.generation !== before.listeners[0].generation));
  const current = read();
  assert.equal(current.pid, before.pid);
  assert.equal((await f.invoke(...f.connect())).status, 'unchanged');
  assert.equal((await f.invoke('service', 'status')).bindings[0].usedToday, 1);
  assert.equal(read().listeners[0].generation, current.listeners[0].generation);
  assert.equal(f.events.filter(x => x.route.endsWith('/derive')).length, 2);
  assert.equal(f.answers.length, 1);
});

test('invalid options, server conflicts, paused routing and old servers never consume an inbox item', async t => {
  const f = await fixture(t);
  for (const extra of [['--wake'], ['--read-only'], ['--capture'], ['--daily-limit', '0'], ['--role', 'other']]) {
    assert.equal((await f.run(...f.connect(luke, ...extra))).error.code, 'agent_options_conflict');
  }
  assert.equal(f.events.filter(x => x.route.endsWith('/executors')).length, 0);
  f.state.reject = true;
  assert.equal((await f.run(...f.connect())).error.code, 'agent_executor_conflict');
  assert.equal((await f.invoke('service', 'status')).bindings.length, 0);
  f.state.reject = false;
  f.state.ready = false;
  await f.invoke(...f.connect(luke, '--role', 'preferred', '--switch'));
  assert.equal(f.events.filter(x => x.route.endsWith('/executors')).at(-1).body.replace, true);
  await until(() => f.events.some(x => x.route.endsWith('/heartbeat')));
  const report = await f.invoke('service', 'doctor');
  assert.equal(report.bindings[0].state, 'paused');
  await f.invoke('service', 'stop');
  assert.ok(f.events.some(x => x.route.endsWith('/heartbeat') && x.body.wake_status === 'stopped'));
  f.state.ready = true;
  f.state.legacy = true;
  await f.invoke('service', 'start');
  await until(() => f.events.filter(x => x.route.endsWith('/derive')).length > 1);
  const item = (await f.invoke('service', 'doctor')).bindings[0];
  assert.equal(item.issue, 'agent_scope_unverified');
  assert.equal(f.events.filter(x => x.route.includes('/tools/')).length, 0);
  assert.equal(existsSync(f.calls), false);
  f.login('X');
  assert.equal((await f.invoke('service', 'status')).bindings.length, 0);
  const next = await f.invoke('service', 'start');
  assert.notEqual(next.pid, report.pid);
  assert.equal(next.bindings.length, 0);
  assert.equal(next.running, true);
  assert.equal(f.answers.length, 0);
});
