import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { and, eq } from 'drizzle-orm';
import { hashToken } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAuthMiddleware } from '../dist/auth.js';
import { registerAgentRoutes } from '../dist/routes/agents.js';
import { agentProjectAccess } from '../dist/agent-identity.js';
import { resolveRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { closeTestDb, openTestDb, insertUser, insertTeam, insertProject, insertProjectMember } from './test-db.mjs';

async function fixture(t) {
  const db = await openTestDb();
  const app = Fastify();
  registerAuthMiddleware(app, db);
  registerAgentRoutes(app, db);
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const created_at = new Date().toISOString();
  const user = await insertUser(db, { account: 'alice', display_name: 'Alice', created_at });
  const other = await insertUser(db, { account: 'bob', display_name: 'Bob', created_at });
  for (const [actor, token] of [[user, 'alice-token'], [other, 'bob-token']]) {
    await db.insert(schema.devices).values({ principal_id: actor.id, device_name: 'CLI', credential_hash: hashToken(token), created_at });
  }
  const team = await insertTeam(db, { name: 'Org', created_by: other.id, owner_principal_id: other.id, created_at });
  const project = await insertProject(db, { name: 'Shared', member_policy: 'private', team_id: team.id, owner_principal_id: other.id, created_by: other.id, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: user.id, role: 'member', display_name: user.display_name, created_at });
  const call = (method, url, token, payload) => app.inject({ method, url, headers: { authorization: 'Bearer ' + token }, payload });
  const derive = async handle => {
    const result = await call('POST', '/agents/sessions/derive', 'alice-token', { handle });
    assert.equal(result.statusCode, 200, result.body);
    return result.json().data;
  };
  return { db, app, user, other, project, call, derive };
}

test('AC-S1-03 derived sessions isolate agents, renew only their own heartbeat and immediately follow parent revocation', async t => {
  const f = await fixture(t);
  const a = await f.derive('Build'), b = await f.derive('Verify');
  const [another, parallel] = await Promise.all([f.derive('@BUILD'), f.derive('@build')]);
  assert.equal(a.agent.agent_code, another.agent.agent_code);
  assert.equal(another.agent.agent_code, parallel.agent.agent_code);
  assert.notEqual(a.session_token, another.session_token);
  assert.notEqual(a.agent.agent_code, b.agent.agent_code);
  assert.equal(a.agent.online, true);
  assert.equal(a.agent.inbound_policy, 'confirm_write');
  assert.deepEqual(a.agent.shared_project_codes, []);
  assert.equal(a.agent.active_session_count, 1);
  assert.equal((await f.call('POST', '/agents/sessions/derive', a.session_token, { handle: 'other' })).statusCode, 401);
  const heart = '/agents/' + a.agent.agent_code + '/heartbeat';
  assert.equal((await f.call('POST', heart, b.session_token, {})).statusCode, 403);
  assert.equal((await f.call('POST', heart, a.session_token, { agent_code: b.agent.agent_code })).statusCode, 400);
  const beat = await f.call('POST', heart, a.session_token, {});
  assert.equal(beat.statusCode, 200, beat.body);
  assert.ok(Date.parse(beat.json().data.expires_at) >= Date.parse(a.expires_at));
  assert.equal((await f.call('GET', '/agents', a.session_token)).statusCode, 401);
  await f.db.update(schema.registeredAgents).set({ last_heartbeat_at: new Date(Date.now() - 91_000) }).where(eq(schema.registeredAgents.code, a.agent.agent_code));
  const ownerList = (await f.call('GET', '/agents', 'alice-token')).json().data;
  assert.equal(ownerList.find(agent => agent.agent_code === a.agent.agent_code).online, false);
  assert.equal(ownerList.find(agent => agent.agent_code === b.agent.agent_code).online, true);
  await f.db.update(schema.agentDerivedSessions).set({ created_at: new Date(Date.now() - 150_000), expires_at: new Date(Date.now() - 1) }).where(eq(schema.agentDerivedSessions.code, a.session_code));
  assert.equal((await f.call('POST', heart, a.session_token, {})).statusCode, 401);
  assert.equal((await resolveRemoteMcpGrant(f.db, another.session_token)).agentCode, a.agent.agent_code);
  await f.db.update(schema.deviceSessions).set({ revoked_at: new Date().toISOString() }).where(eq(schema.deviceSessions.token_hash, hashToken('alice-token')));
  assert.equal(await resolveRemoteMcpGrant(f.db, b.session_token), null);
});

test('AC-S1-04 project discovery intersects current parent roles, grant scope, project sharing and agent revocation', async t => {
  const f = await fixture(t);
  const { agent, inbound_token } = (await f.call('POST', '/agents', 'alice-token', { handle: 'people', display_name: 'Shared', skills: ['code'] })).json().data;
  const base = '/projects/' + f.project.code + '/agents', binding = base + '/' + agent.agent_code + '/binding';
  assert.deepEqual((await f.call('GET', base, 'bob-token')).json().data, []);
  assert.equal((await f.call('GET', base, inbound_token)).statusCode, 403);
  assert.equal((await f.call('PUT', binding, 'bob-token', { enabled: true })).statusCode, 404);
  const shared = await f.call('PUT', binding, 'alice-token', { enabled: true });
  assert.equal(shared.statusCode, 200, shared.body);
  assert.equal((await f.call('GET', base, 'bob-token')).json().data[0].agent_code, agent.agent_code);
  const credential = await resolveRemoteMcpGrant(f.db, inbound_token);
  assert.equal((await agentProjectAccess(f.db, credential, f.project.code, true)).role, 'member');
  await assert.rejects(agentProjectAccess(f.db, { ...credential, allowTaskWrite: false }, f.project.code, true), { code: 'project_forbidden' });
  await assert.rejects(agentProjectAccess(f.db, { ...credential, projectCode: 'A'.repeat(20) }, f.project.code), { code: 'project_forbidden' });
  const member = and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.user.id));
  const [identity] = await f.db.select({ id: schema.registeredAgents.id }).from(schema.registeredAgents)
    .where(eq(schema.registeredAgents.code, agent.agent_code));
  const [thread] = await f.db.insert(schema.a2aThreads).values({ a2a_context_id: 'public-test', visibility: 'public',
    project_id: f.project.id, owner_principal_id: f.other.id, title: 'Inbox' }).returning({ id: schema.a2aThreads.id });
  await f.db.insert(schema.a2aTasks).values({ a2a_task_id: 'public-inbox', thread_id: thread.id, requester_principal_id: f.other.id,
    target_principal_id: f.user.id, target_agent_id: identity.id, task_kind: 'readonly_consult' });
  assert.equal((await f.call('GET', '/agents', 'alice-token')).json().data[0].unread_inbox_count, 1);
  await f.db.update(schema.members).set({ role: 'viewer' }).where(member);
  await assert.rejects(agentProjectAccess(f.db, credential, f.project.code, true), { code: 'project_forbidden' });
  assert.equal((await f.call('GET', base, inbound_token)).statusCode, 200);
  await f.db.delete(schema.members).where(member);
  assert.equal((await f.call('GET', '/agents', 'alice-token')).json().data[0].unread_inbox_count, 0);
  assert.deepEqual((await f.call('GET', base, 'bob-token')).json().data, []);
  assert.equal((await f.call('GET', base, inbound_token)).statusCode, 403);
  assert.equal((await f.call('PATCH', '/agents/' + agent.agent_code, 'alice-token', { revoked: true })).statusCode, 200);
  assert.equal(await resolveRemoteMcpGrant(f.db, inbound_token), null);
});
