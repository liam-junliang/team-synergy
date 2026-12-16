import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { hashToken } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { createHttpTestContext, insertMember, insertProject, insertTeam, insertUser } from './http-test-helpers.mjs';

async function until(probe) {
  const end = Date.now() + 35_000;
  while (Date.now() < end) {
    if (await probe()) return;
    await delay(250);
  }
  assert.fail('Timed out waiting for the local executor');
}

test('two tspd installations keep a fixed route offline, then process the waiting request once after explicit failover',
  { timeout: 145_000 }, async t => {
    const { db, apiUrl, runCli, tmp, cleanup } = await createHttpTestContext(import.meta.url);
    const services = [];
    t.after(async () => {
      const stopped = await Promise.allSettled(services.map(command => command('service', 'stop')));
      for (const result of stopped) if (result.status === 'rejected') t.diagnostic(String(result.reason));
      await cleanup();
      for (const result of stopped) {
        assert.equal(result.status, 'fulfilled');
        assert.equal(result.value.running, false);
      }
    });
    const user = await insertUser(db, { account: 'executor.team', displayName: 'Owner' });
    const team = await insertTeam(db);
    const project = await insertProject(db, { teamId: team.id });
    await insertMember(db, { projectId: project.id, principalId: user.id, role: 'member', displayName: 'Owner' });
    const [luke, mia] = await db.insert(schema.registeredAgents).values(['luke', 'mia'].map(name => ({
      principal_id: user.id, handle: '@' + name, handle_key: name, display_name: name, persona: 'persona-' + name,
      same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'inbox_only',
    }))).returning();
    for (const agent of [luke, mia]) await db.insert(schema.projectAgentBindings).values({
      project_id: project.id, agent_id: agent.id, created_by: user.id,
    });

    async function device(name) {
      const root = path.join(tmp, name), member = path.join(root, 'login'), home = path.join(root, 'codex');
      mkdirSync(member, { recursive: true });
      mkdirSync(home);
      const created_at = new Date().toISOString(), token = randomUUID();
      const [machine] = await db.insert(schema.devices).values({ principal_id: user.id, device_name: name, client_type: 'cli',
        credential_hash: hashToken(randomUUID()), created_at }).returning();
      const [session] = await db.insert(schema.deviceSessions).values({
        device_id: machine.id, token_hash: hashToken(token), created_at,
      }).returning();
      writeFileSync(path.join(member, 'auth.json'), JSON.stringify({
        api_url: apiUrl, device_token: token, device_name: name, device_code: machine.code, session_code: session.code, user_code: user.code,
      }));
      const runtime = path.join(root, 'fixture.mjs');
      writeFileSync(runtime, [
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "if (process.argv.includes('--help')) { console.log('--ignore-user-config --ephemeral --sandbox --json --strict-config'); process.exit(0); }",
        "if (process.argv[2] === 'login') process.exit(0);",
        "const data = JSON.parse(readFileSync(0, 'utf8'));",
        "assert.equal(data.type, 'agent_message');",
        "assert.equal(data.sender.type, 'agent');",
        "assert.equal(data.sender.name, 'mia');",
        "assert.ok(data.sender.handle && data.sender.agent_code);",
        "assert.equal(data.request, 'ask Luke');",
        "assert.equal(data.assistant.name, 'luke');",
        "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'answer from " + name + "'}}));",
        "console.log(JSON.stringify({type:'turn.completed'}));",
      ].join('\n'));
      const cli = async (...args) => {
        const result = await runCli(args, { TSP_HOME: member, CODEX_HOME: home, HOME: root, USERPROFILE: root,
          TSP_AGENT_SESSION_TOKEN: '', TSP_CODEX_WAKE_CHILD: '' }, { cwd: root });
        assert.equal(result.status, 0, result.out);
        return JSON.parse(result.out).data;
      };
      services.push(cli);
      const connect = (...options) => cli('agent', 'connect', '--harness', 'codex', '--agent', luke.handle, '--agent-code', luke.code,
        '--project', project.code, '--runtime', runtime, '--background', '--private-chat', ...options);
      return { cli, connect, token };
    }
    const request = async (route, auth, input, method = 'POST') => {
      const response = await fetch(apiUrl + route, { method, body: JSON.stringify(input),
        headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' } });
      const { data, error } = await response.json();
      assert.equal(response.status, 200, JSON.stringify(error));
      return data;
    };
    const main = await device('primary'), other = await device('backup');
    const fixed = await main.connect();
    assert.equal(fixed.role, 'fixed');
    await main.cli('service', 'stop');
    const sender = await request('/agents/sessions/derive', other.token, { handle: mia.handle, harness_kind: 'dsh' });
    const ask = await request('/agents/tools/send_agent_message', sender.session_token, {
      target_agent_code: luke.code, content: 'ask Luke', visibility: 'private',
    });
    const enrolled = await other.connect('--role', 'backup');
    assert.equal(enrolled.role, 'backup');
    await until(async () => (await other.cli('service', 'status')).bindings[0]?.state === 'standby');
    const rows = () => db.select({ state: schema.a2aTasks.a2a_state, unread: schema.a2aTasks.unread_by_target }).from(schema.a2aTasks);
    assert.deepEqual(await rows(), [{ state: 'submitted', unread: true }]);
    await request('/agents/' + luke.code + '/executors/' + fixed.executorCode, main.token, { role: 'preferred' }, 'PATCH');
    await other.cli('service', 'restart');
    await until(async () => (await rows())[0]?.state === 'completed');
    assert.equal((await main.connect()).role, 'preferred', 'reconnecting without a role retains the owner selection');
    const history = await request('/agents/tools/poll_agent_inbox', sender.session_token, { a2a_task_code: ask.a2a_task_code });
    assert.deepEqual(history.items[0].messages.map(m => [m.content, m.sender_harness_kind]),
      [['ask Luke', 'dsh'], ['answer from backup', 'codex']]);
    assert.equal((await other.cli('service', 'status')).bindings[0].usedToday, 1);
    assert.equal((await main.cli('service', 'status')).bindings[0].usedToday, 0);
  });
