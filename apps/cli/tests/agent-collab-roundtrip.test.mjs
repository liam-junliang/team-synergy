import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hashToken } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { createHttpTestContext, insertMember, insertProject, insertTeam, insertUser } from './http-test-helpers.mjs';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const run = promisify(execFile);
const json = file => JSON.parse(readFileSync(file, 'utf8'));

// The installed transports, worker and responders are real. Substitute only the external host CLI and model.
const hostRuntime = `
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const [cmd, action, name, ...rest] = process.argv.slice(2);
if (cmd === '--version') console.log('dsh 0.2.2-rc.5');
else if (cmd === '--profile') {
  const patch = process.env.DSH_HOME + '/profiles/web/cordis.patch.yml';
  if (existsSync(patch) && readFileSync(patch, 'utf8').includes('team_synergy_local')) console.log('serverName: team_synergy_local');
} else if (cmd === 'mcp') {
  const file = process.env.CODEX_HOME + '/servers.json';
  const rows = existsSync(file) ? JSON.parse(readFileSync(file)) : [];
  if (action === 'list') console.log(JSON.stringify(rows));
  else if (action === 'get') console.log(JSON.stringify(rows.find(row => row.name === name)));
  else if (action === 'add') {
    const [, env, , command, ...args] = rest;
    writeFileSync(file, JSON.stringify([{ name, enabled: true, transport: { command, args, env: { TSP_HOME: env.slice(9) } } }]));
  } else assert.fail(action);
} else if (cmd === 'login') assert.equal(action, 'status');
else if (cmd === 'exec' && action === '--help') console.log('--ignore-user-config --ephemeral --sandbox --json --strict-config');
else if (cmd === 'exec') {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  assert.equal(input.type, 'agent_message');
  assert.equal(input.request, 'Mia asks Luke');
  assert.equal(input.collaboration_code, undefined);
  assert.equal(input.roundtable, undefined);
  assert.equal(input.project_code, undefined);
  assert.equal(input.sender.type, 'agent');
  assert.equal(input.sender.name, 'Mia');
  assert.equal(input.sender.handle, '@mia');
  assert.equal(input.sender.agent_code.length, 20);
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'Luke answers Mia' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
} else if (cmd === 'web') {
  const plugin = JSON.parse(action);
  const { apply } = await import(plugin.name);
  const disposers = [];
  await apply({
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'mock' }) },
    skills: { registerProvider() {} }, commands: { register() {} }, logger: { info() {} },
    on(name, dispose) { if (name === 'dispose') disposers.push(dispose); },
    agents: { async create(options) {
      let emit, answer;
      const agent = { session: {}, cancel() {},
        followup(message) {
          const input = JSON.parse(message.content[0].text);
          assert.equal(input.type, 'agent_message');
          assert.ok(['Luke asks Mia', 'Check the project API', 'What did the group decide?'].includes(input.request));
          if (input.request !== 'Luke asks Mia') {
            assert.equal(input.collaboration_code.length, 20);
            assert.equal(input.question_event_code.length, 20);
            assert.equal(input.project_code.length, 20);
            assert.equal(input.lead_agent_code, input.sender.agent_code);
            assert.equal(input.lead_revision, 1);
            assert.equal(input.task_code, null);
            assert.equal(input.roundtable.collaboration_code, input.collaboration_code);
            assert.equal(input.roundtable.question_event_code, input.question_event_code);
            assert.doesNotMatch(JSON.stringify(input.roundtable), /Luke asks Mia|Mia asks Luke/);
            if (input.request === 'What did the group decide?') {
              assert.deepEqual(input.roundtable.asked_by, { type: 'human', name: 'Owner', agent_code: null });
              assert.deepEqual(input.roundtable.mentions.map(m => m.name), ['Mia', 'Nova']);
              assert.deepEqual(input.roundtable.messages.map(m => [m.sender.name, m.content]),
                [['Luke', 'Check the project API'], ['Mia', 'The project API is ready']]);
            } else assert.equal(input.roundtable.asked_by.name, 'Luke');
          } else {
            assert.equal(input.collaboration_code, undefined);
            assert.equal(input.project_code, undefined);
            assert.equal(input.roundtable, undefined);
          }
          answer = input.request === 'Luke asks Mia' ? 'Mia answers Luke'
            : input.request === 'Check the project API' ? 'The project API is ready' : 'We can proceed';
          assert.equal(input.sender.type, 'agent');
          assert.equal(input.sender.name, 'Luke');
          assert.equal(input.sender.handle, '@luke');
          assert.equal(input.sender.agent_code.length, 20);
          assert.equal(input.thread_code.length, 20);
          assert.equal(input.a2a_task_code.length, 20);
          assert.equal(input.message_code.length, 20);
        },
        whenIdle() {
          emit(agent.session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answer }] } } });
          emit(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
      };
      options.setup({ tools: { restrict: ({ allow }) => assert.deepEqual(allow, []), guard() {} },
        on(_name, callback) { emit = callback; } }, agent);
      return { agent, dispose() {} };
    } },
  }, plugin.config);
  console.log('ready');
  for await (const _ of process.stdin) { /* Stop on host shutdown. */ }
  for (const dispose of disposers) await dispose();
} else assert.fail(cmd);
`;

test('Luke and Mia automatically answer private consultations and a project question across separate Codex and DSH Web device sessions',
  { timeout: 60_000 }, async t => {
    const ctx = await createHttpTestContext(import.meta.url);
    const running = new Set();
    t.after(async () => {
      await Promise.all([...running].map(async child => {
        const closed = once(child, 'close');
        child.stdin.end();
        const timeout = setTimeout(() => child.kill(), 2000);
        try { await closed; } finally { clearTimeout(timeout); }
      }));
      await ctx.cleanup();
    });
    const { db, tmp, apiUrl } = ctx;
    const runtime = path.join(tmp, 'host.mjs');
    writeFileSync(runtime, hostRuntime);
    const user = await insertUser(db, { account: 'roundtrip.owner', displayName: 'Owner' });
    const team = await insertTeam(db);
    const project = await insertProject(db, { teamId: team.id });
    await insertMember(db, { projectId: project.id, principalId: user.id, role: 'member', displayName: 'Owner' });

    async function profile(harness, displayName) {
      const key = displayName.toLowerCase();
      const [agent] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, display_name: displayName,
        handle: '@' + key, handle_key: key, same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'inbox_only' }).returning();
      await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: user.id });
      const created_at = new Date().toISOString(), token = randomUUID();
      const [device] = await db.insert(schema.devices).values({ principal_id: user.id, device_name: harness,
        client_type: 'cli', credential_hash: hashToken(randomUUID()), created_at }).returning();
      const [session] = await db.insert(schema.deviceSessions).values({ device_id: device.id, token_hash: hashToken(token), created_at }).returning();
      const root = path.join(tmp, harness), home = path.join(root, 'host'), member = path.join(root, 'member');
      const web = path.join(home, 'profiles', 'web');
      mkdirSync(harness === 'codex' ? home : web, { recursive: true });
      mkdirSync(member);
      writeFileSync(path.join(member, 'auth.json'), JSON.stringify({ api_url: apiUrl, device_token: token, device_name: harness,
        device_code: device.code, session_code: session.code, user_code: user.code }));
      const env = { HOME: root, USERPROFILE: root, TSP_HOME: member, CODEX_HOME: home, DSH_HOME: home };
      for (const name of ['PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']) {
        if (process.env[name]) env[name] = process.env[name];
      }
      const options = { env, cwd: root, windowsHide: true };
      const { stdout } = await run(process.execPath, [cli, 'agent', 'connect', '--harness', harness, '--host-home', home,
        '--runtime', runtime, '--agent', agent.handle, '--project', project.code, '--private-chat', '--wake'], { ...options, timeout: 15_000 });
      assert.equal(JSON.parse(stdout).data.agentCode, agent.code);
      const entries = harness === 'dsh' ? json(path.join(web, 'cordis.patch.yml')).flatMap(row => row.insert ?? []) : [];
      const plugin = entries.find(row => row.id === 'tsp-agent-dsh-wake');
      const transport = harness === 'codex' ? json(path.join(home, 'servers.json'))[0].transport
        : entries.find(row => row.id === 'tsp-agent-local').config;
      assert.equal(transport.command, process.execPath);
      assert.equal(transport.env.TSP_HOME, member);
      function launch(args) {
        const child = spawn(process.execPath, args, { ...options, timeout: 45_000 });
        running.add(child);
        child.once('close', () => running.delete(child));
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        let errors = '';
        child.stderr.on('data', chunk => { errors += chunk; });
        return { child, async read() {
          const { value } = await lines.next();
          assert.ok(value, harness + ' stopped unexpectedly ' + errors);
          return value;
        } };
      }
      async function start() {
        const { child, read } = launch(transport.args);
        let id = 0;
        async function rpc(method, params) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
          const frame = JSON.parse(await read());
          assert.equal(frame.id, id);
          assert.ok(frame.result && !frame.result.isError, JSON.stringify(frame.error ?? frame.result.content));
          return frame.result;
        }
        await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: harness, version: 'fixture' } });
        return async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text);
      }
      async function collaborate(command) {
        const { stdout } = await run(process.execPath, [cli, 'tools', 'call', 'agent_collaboration', '--harness', harness,
          '--host-home', home, '--input', JSON.stringify({ command })], { ...options, timeout: 10_000 });
        return JSON.parse(stdout).data.structuredContent;
      }
      return { agent, start, collaborate, async post(input) {
        return fetch(apiUrl + '/agent-collab/sessions/' + input.collaboration_code + '/actions?project=' + project.code, {
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
      }, async web() {
        assert.equal(plugin.name, new URL('../dist/agent-dsh.js', import.meta.url).href);
        assert.equal(await launch([runtime, 'web', JSON.stringify(plugin)]).read(), 'ready');
      } };
    }
    const [codex, dsh] = await Promise.all([profile('codex', 'Luke'), profile('dsh', 'Mia')]);
    const [offline] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, display_name: 'Nova',
      handle: '@nova', handle_key: 'nova', same_account_inbound_policy: 'inbox_only' }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: offline.id, created_by: user.id });
    // Default to the startup poll. Set TSP_TEST_AGENT_IDLE=1 to wait for the full 15-second timer instead.
    const idle = process.env.TSP_TEST_AGENT_IDLE === '1';
    const mia = await dsh.start();
    let luke;
    if (idle) {
      luke = await codex.start();
      await dsh.web();
      const readyBy = Date.now() + 10_000;
      while (true) {
        const contexts = await Promise.all([mia('get_connection_context', {}), luke('get_connection_context', {})]);
        if (contexts.every(row => row.online && row.wake === 'listening')) break;
        assert.ok(Date.now() < readyBy, 'Listeners were not ready ' + contexts.map(row => row.wake).join(', '));
        await delay(250);
      }
    }
    const toLuke = await mia('send_agent_message', { visibility: 'private', target_agent_code: codex.agent.code, content: 'Mia asks Luke' });
    luke ??= await codex.start();
    const toMia = await luke('send_agent_message', { visibility: 'private', target_agent_code: dsh.agent.code, content: 'Luke asks Mia' });
    const start = target => ({ action: 'start', title: 'Integration', member_agent_codes: [target], idempotency_key: randomUUID() });
    const launched = await luke('agent_collaboration', { command: { ...start(dsh.agent.code),
      member_agent_codes: [dsh.agent.code, offline.code] } });
    await luke('agent_collaboration', { command: { action: 'question', collaboration_code: launched.collaboration_code,
      lead_revision: launched.lead_revision, target_agent_code: dsh.agent.code, content: 'Check the project API', idempotency_key: randomUUID() } });
    const shared = await codex.post({ action: 'roundtable', collaboration_code: launched.collaboration_code,
      lead_revision: launched.lead_revision, via_agent_code: codex.agent.code, target_agent_codes: [dsh.agent.code, offline.code],
      content: 'What did the group decide?', idempotency_key: randomUUID() });
    assert.equal(shared.status, 200, (await shared.text()).slice(0, 500));
    if (!idle) await dsh.web();
    const deadline = Date.now() + (idle ? 25_000 : 15_000);
    while (true) {
      const rows = await db.select({ state: schema.a2aTasks.a2a_state }).from(schema.a2aTasks);
      if (rows.length === 5 && rows.filter(row => row.state === 'completed').length === 4) break;
      assert.ok(Date.now() < deadline, 'Automatic responses did not complete ' + JSON.stringify(rows));
      await delay(250);
    }
    const messages = await db.select({ code: schema.a2aMessages.code, key: schema.a2aMessages.idempotency_key }).from(schema.a2aMessages);
    const sessions = schema.agentDerivedSessions;
    const reports = await db.select({ harness: sessions.harness_kind, wake: sessions.wake_status, last: sessions.last_auto_reply_at }).from(sessions);
    const verified = reports.filter(report => report.last !== null);
    assert.deepEqual(verified.map(row => row.harness).sort(), ['codex', 'dsh']);
    assert.ok(verified.every(row => row.wake && row.last instanceof Date));
    for (const [sender, receipt, source, target, answer] of [[mia, toLuke, 'dsh', 'codex', 'Luke answers Mia'],
      [luke, toMia, 'codex', 'dsh', 'Mia answers Luke']]) {
      const [task] = (await sender('poll_agent_inbox', { a2a_task_code: receipt.a2a_task_code })).items;
      assert.equal(task.project_code, null);
      assert.equal(task.state, 'completed');
      assert.deepEqual(task.messages.map(m => [m.role, m.sender_harness_kind]), [['requester', source], ['responder', target]]);
      assert.equal(task.messages[0].message_code, receipt.message_code);
      assert.equal(task.messages[1].content, answer);
      assert.equal(messages.find(m => m.code === task.messages[1].message_code)?.key,
        target + ':reply:' + receipt.a2a_task_code + ':' + receipt.message_code);
    }
    const answered = await luke('agent_collaboration', { command: { action: 'get', collaboration_code: launched.collaboration_code } });
    assert.equal(answered.questions[0].answer, 'The project API is ready');
    const posts = answered.events.filter(event => event.kind === 'roundtable');
    assert.equal(posts.length, 1);
    assert.deepEqual(answered.questions.filter(q => q.roundtable_event_code === posts[0].event_code)
      .map(q => [q.target_agent_code, q.state, q.answer]),
      [[dsh.agent.code, 'answered', 'We can proceed'], [offline.code, 'pending', null]]);
    assert.equal(answered.events.find(event => event.kind === 'answer').actor_agent_code, dsh.agent.code);
    // Reverse the roles for a separate session. A public note leaves the wake queue untouched.
    const other = await dsh.collaborate(start(codex.agent.code));
    assert.equal(other.project_code, project.code);
    assert.equal(other.lead_agent_code, dsh.agent.code);
    assert.equal(launched.lead_agent_code, codex.agent.code);
    assert.notEqual(other.collaboration_code, launched.collaboration_code);
    const note = await codex.collaborate({ action: 'note', collaboration_code: other.collaboration_code,
      lead_revision: other.lead_revision, content: 'Check the interface together', idempotency_key: randomUUID() });
    assert.equal(note.events.find(event => event.kind === 'note').actor_agent_code, codex.agent.code);
    const detail = await mia('agent_collaboration', { command: { action: 'get', collaboration_code: other.collaboration_code } });
    assert.equal(detail.events.find(event => event.kind === 'note').content, 'Check the interface together');
    assert.equal((await db.select().from(schema.a2aTasks)).length, 5);
  });
