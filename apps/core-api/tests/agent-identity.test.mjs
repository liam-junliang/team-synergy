import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { and, eq } from 'drizzle-orm';
import { hashToken } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAuthMiddleware } from '../dist/auth.js';
import { registerAgentRoutes } from '../dist/routes/agents.js';
import { agentProjectAccess, heartbeatAgent, listOwnedAgents } from '../dist/agent-identity.js';
import { collaborationCapabilities } from '../dist/remote-mcp-tools.js';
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

test('new inbound settings inherit legacy defaults and can be edited independently by the owner', async t => {
  const { call } = await fixture(t);
  const created = await call('POST', '/agents', 'alice-token', {
    display_name: 'Receiver', inbound_policy: 'inbox_only', same_account_inbound_policy: 'auto_readonly',
  });
  assert.equal(created.statusCode, 201);
  const { agent } = created.json().data;
  assert.equal(agent.same_account_inbound_policy, 'auto_readonly');
  assert.equal(agent.other_account_inbound_policy, 'inbox_only');
  const path = '/agents/' + agent.agent_code;
  const changes = { other_account_inbound_policy: 'confirm_write' };
  assert.equal((await call('PATCH', path, 'bob-token', changes)).statusCode, 404);
  assert.equal((await call('PATCH', path, 'alice-token', { same_account_inbound_policy: 'unknown' })).statusCode, 400);
  const saved = await call('PATCH', path, 'alice-token', changes);
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().data.inbound_policy, 'confirm_write');
  assert.equal(saved.json().data.same_account_inbound_policy, 'auto_readonly');
  assert.equal(saved.json().data.other_account_inbound_policy, 'confirm_write');
});

test('a name creates an independent identity and a versioned private runtime across devices', async t => {
  const { call, project, derive } = await fixture(t);
  const make = await call('POST', '/agents', 'alice-token', { display_name: '阿澈' });
  assert.equal(make.statusCode, 201, make.body);
  const { agent, inbound_token } = make.json().data;
  assert.equal(inbound_token, undefined);
  assert.match(agent.handle, /^@[a-z0-9][a-z0-9._/-]+$/u);
  assert.equal(agent.default_profile, 'general');
  assert.equal(agent.harness_kind, 'custom');
  assert.deepEqual(agent.shared_project_codes, []);
  const path = '/agents/' + agent.agent_code;
  const view = path + '/runtime?project=' + project.code;
  const read = async () => (await call('GET', view, 'alice-token')).json().data;
  assert.equal((await read()).project_bound, false);
  assert.equal((await read()).sleep_model_enabled, false);
  const changes = { persona: '先找反例，再提出建议。', agreements: ['记得先核对部署目标'], skills: ['writing', 'testing'], sleep_model_enabled: true };
  assert.equal((await call('PATCH', path, 'alice-token', changes)).statusCode, 400);
  const save = await call('PATCH', path, 'alice-token', { ...changes, base_revision: 1 });
  assert.equal(save.statusCode, 200, save.body);
  assert.equal((await call('PATCH', path, 'alice-token', { ...changes, base_revision: 1 })).statusCode, 409);
  assert.equal((await call('PUT', '/projects/' + project.code + path + '/binding', 'alice-token', { enabled: true })).statusCode, 200);
  const runtime = await read();
  assert.equal(runtime.revision, 2);
  assert.equal(runtime.project_bound, true);
  assert.equal(runtime.persona, changes.persona);
  assert.deepEqual(runtime.agreements, changes.agreements);
  assert.deepEqual(runtime.skills, changes.skills);
  assert.equal(runtime.sleep_model_enabled, true);
  const other = await call('GET', view, 'bob-token');
  assert.equal(other.statusCode, 404);
  const directory = await call('GET', '/projects/' + project.code + '/agents', 'bob-token');
  assert.equal(directory.statusCode, 200);
  assert.match(directory.body, /阿澈/);
  assert.doesNotMatch(directory.body, /反例|部署目标|agreements|sleep_model|persona/);
  const local = await derive(agent.handle);
  assert.equal(local.agent.agent_code, agent.agent_code);
  assert.doesNotMatch(JSON.stringify(local), /反例|部署目标/);
  assert.notEqual((await call('GET', view, local.session_token)).statusCode, 200);
  assert.equal((await call('PATCH', path, 'alice-token', { base_revision: 2, agreements: [] })).statusCode, 200);
  assert.deepEqual((await read()).agreements, []);
  assert.equal((await call('PATCH', path, 'alice-token', { revoked: true })).statusCode, 200);
  assert.equal((await call('GET', view, 'alice-token')).statusCode, 404);
});

test('fleet exposes recent listener state only to its owner and never treats a heartbeat as a verified reply', async t => {
  const { call, db, user } = await fixture(t);
  const derive = await call('POST', '/agents/sessions/derive', 'alice-token', { handle: '@mia', harness_kind: 'dsh' });
  const { session_token, session_code, agent, capabilities } = derive.json().data;
  assert.equal(capabilities.wake_status, true);
  const heart = payload => call('POST', '/agents/' + agent.agent_code + '/heartbeat', session_token, payload);
  const fleet = async () => (await listOwnedAgents(db, user.code))[0].wake_clients;
  assert.deepEqual(await fleet(), []);
  for (const wake_status of ['model_required', 'listening']) {
    assert.equal((await heart({ wake_status })).statusCode, 200);
    const [client] = await fleet();
    assert.deepEqual(client, { harness_kind: 'dsh', status: wake_status, last_heartbeat_at: client.last_heartbeat_at, last_auto_reply_at: null });
    assert.ok(Number.isFinite(Date.parse(client.last_heartbeat_at)));
  }
  assert.equal((await heart({ wake_status: 'replied' })).statusCode, 400);
  assert.equal((await heart({ last_auto_reply_at: new Date().toISOString() })).statusCode, 400);
  assert.equal((await heart({})).statusCode, 200);
  assert.deepEqual(await listOwnedAgents(db, 'B'.repeat(20)), []);
  await db.update(schema.agentDerivedSessions).set({ wake_reported_at: new Date(Date.now() - 95_000) })
    .where(eq(schema.agentDerivedSessions.code, session_code));
  assert.deepEqual(await fleet(), []);
});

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

test('a heartbeat rechecks its owner and rolls back for an unavailable account, identity or session', async t => {
  const f = await fixture(t);
  const derived = await f.derive('Build');
  const grant = await resolveRemoteMcpGrant(f.db, derived.session_token);
  const code = derived.agent.agent_code;
  const agent = schema.registeredAgents;
  const target = eq(agent.code, code);
  const original = new Date('2026-01-01T00:00:00Z');
  await f.db.update(agent).set({ last_heartbeat_at: original }).where(target);
  const beat = (identity = grant, token = derived.session_token) => f.db.transaction(tx =>
    heartbeatAgent(tx, identity, code, token));
  await assert.rejects(beat({ ...grant, principalCode: f.other.code }), { code: 'unauthorized' });
  await assert.rejects(beat(grant, 'different-session'), { code: 'unauthorized' });
  const owner = eq(schema.users.id, f.user.id);
  await f.db.update(schema.users).set({ must_change_password: true }).where(owner);
  await assert.rejects(beat(), { code: 'access_denied' });
  await f.db.update(schema.users).set({ must_change_password: false }).where(owner);
  await f.db.update(agent).set({ revoked_at: new Date() }).where(target);
  await assert.rejects(beat(), { code: 'unauthorized' });
  const [saved] = await f.db.select({ at: agent.last_heartbeat_at }).from(agent).where(target);
  assert.deepEqual(saved.at, original);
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
  await f.db.insert(schema.a2aTasks).values({ a2a_task_id: 'approved-write', thread_id: thread.id, requester_principal_id: f.other.id,
    target_principal_id: f.user.id, target_agent_id: identity.id, task_kind: 'write_delegation', gate_status: 'approved' });
  assert.equal((await f.call('GET', '/agents', 'alice-token')).json().data[0].unread_inbox_count, 2);
  await f.db.update(schema.members).set({ role: 'viewer' }).where(member);
  assert.equal((await f.call('GET', '/agents', 'alice-token')).json().data[0].unread_inbox_count, 1);
  await assert.rejects(agentProjectAccess(f.db, credential, f.project.code, true), { code: 'project_forbidden' });
  assert.equal((await f.call('GET', base, inbound_token)).statusCode, 200);
  await f.db.delete(schema.members).where(member);
  assert.equal((await f.call('GET', '/agents', 'alice-token')).json().data[0].unread_inbox_count, 0);
  assert.deepEqual((await f.call('GET', base, 'bob-token')).json().data, []);
  assert.equal((await f.call('GET', base, inbound_token)).statusCode, 403);
  assert.equal((await f.call('PATCH', '/agents/' + agent.agent_code, 'alice-token', { revoked: true })).statusCode, 200);
  assert.equal(await resolveRemoteMcpGrant(f.db, inbound_token), null);
});

test('the fleet resolves project visibility and write access once, retaining each agent’s own bindings', async t => {
  const f = await fixture(t);
  for (const handle of ['author', 'reviewer', 'observer']) {
    const { agent } = (await f.call('POST', '/agents', 'alice-token', { handle, display_name: handle })).json().data;
    if (handle === 'observer') continue;
    const url = '/projects/' + f.project.code + '/agents/' + agent.agent_code + '/binding';
    assert.equal((await f.call('PUT', url, 'alice-token', { enabled: true })).statusCode, 200);
    if (handle === 'reviewer') assert.equal((await f.call('POST', '/agents/' + agent.agent_code + '/executors', 'alice-token',
      { project_code: f.project.code, instance_id: 'b'.repeat(64), harness_kind: 'codex' })).statusCode, 200);
  }
  let reads = 0;
  const count = () => { reads++; };
  f.db.$client.on('acquire', count);
  try {
    const fleet = await listOwnedAgents(f.db, f.user.code, f.project.code);
    assert.deepEqual(fleet.map(item => item.shared_project_codes), [[f.project.code], [], [f.project.code]]);
    assert.deepEqual(fleet.map(item => item.shared_in_current_project), [true, false, true]);
    assert.deepEqual(fleet.map(item => item.executors.length), [0, 0, 1]);
    assert.ok(reads <= 4, 'expected fleet + scope + executors + totals, got ' + reads);
  } finally {
    f.db.$client.off('acquire', count);
  }
});

test('project directory applies current roster and binding permissions before paging, including tied handles', async t => {
  const { db, call, user, other, project } = await fixture(t);
  const url = '/projects/' + project.code + '/agents';
  const created_at = new Date().toISOString();
  const teammate = await insertUser(db, { account: 'teammate', display_name: 'Teammate', created_at });
  await db.insert(schema.teamMembers).values([teammate, user].map(person => ({
    team_id: project.team_id, principal_id: person.id, role: 'member', display_name: person.display_name, created_at,
  })));
  const inactive = await insertUser(db, { account: 'inactive', display_name: 'Inactive', status: 'disabled', created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: inactive.id, role: 'member', display_name: 'Inactive', created_at });
  const rows = await db.insert(schema.registeredAgents).values([
    [other, 'build'], [user, 'build'], [teammate, 'assist'], [inactive, 'arrival'], [other, 'away'], [other, 'before'],
  ].map(([person, handle]) => ({ principal_id: person.id, handle: '@' + handle, handle_key: handle, display_name: handle,
    revoked_at: handle === 'away' ? new Date() : null }))).returning();
  const [owner, member, team] = rows;
  await db.insert(schema.projectAgentBindings).values(rows.map(agent => ({
    project_id: project.id, agent_id: agent.id, enabled: agent.handle_key !== 'before', created_by: agent.principal_id,
  })));
  const list = async suffix => {
    const result = await call('GET', url + suffix, 'bob-token');
    assert.equal(result.statusCode, 200, result.body);
    return result.json().data;
  };
  const codes = agents => agents.map(item => item.agent_code);
  assert.deepEqual(codes(await list('')), [owner.code, member.code]);
  const first = await list('?limit=1');
  assert.deepEqual(codes(first.agents), [owner.code]);
  assert.equal(first.has_more, true);
  assert.equal(first.next_cursor, owner.code);
  const last = await list('?cursor=' + first.next_cursor);
  assert.deepEqual(codes(last.agents), [member.code]);
  assert.equal(last.has_more, false);
  assert.equal(last.next_cursor, undefined);
  for (const query of ['?limit=51', '?limit=0', '?limit=2.5', '?cursor=bad', '?cursor=' + team.code]) {
    assert.equal((await call('GET', url + query, 'bob-token')).statusCode, 400);
  }
  await db.update(schema.projects).set({ member_policy: 'team_read' }).where(eq(schema.projects.id, project.id));
  assert.deepEqual(codes(await list('')), [team.code, owner.code, member.code]);
  const beforeRemoval = await list('?limit=2');
  assert.deepEqual(codes(beforeRemoval.agents), [team.code, owner.code]);
  await db.delete(schema.teamMembers).where(eq(schema.teamMembers.principal_id, teammate.id));
  assert.deepEqual(codes((await list('?cursor=' + beforeRemoval.next_cursor)).agents), [member.code]);
  await db.delete(schema.members).where(eq(schema.members.principal_id, user.id));
  await db.update(schema.projects).set({ member_policy: 'private' }).where(eq(schema.projects.id, project.id));
  assert.deepEqual(codes((await list('?limit=2')).agents), [owner.code]);
  assert.equal((await call('GET', url + '?cursor=' + member.code, 'bob-token')).statusCode, 400);
  assert.equal((await call('GET', url + '?limit=1', 'alice-token')).statusCode, 403);
});

test('project directory lookup uses constant SQL calls for one or fifty shared agents', async t => {
  const { db, user, project } = await fixture(t);
  async function add(start, count) {
    const agents = await db.insert(schema.registeredAgents).values(Array.from({ length: count }, (_, i) => {
      const handle = 'shared-' + (start + i);
      return { principal_id: user.id, handle: '@' + handle, handle_key: handle, display_name: handle };
    })).returning();
    await db.insert(schema.projectAgentBindings).values(agents.map(agent => ({
      project_id: project.id, agent_id: agent.id, created_by: user.id,
    })));
    return agents[0].code;
  }
  const agentCode = await add(0, 1);
  const tool = collaborationCapabilities(db, { principalCode: user.code, agentCode, projectCode: project.code })
    .find(entry => entry.name === 'list_project_agents');
  async function measure(total) {
    const original = new Map();
    let calls = 0;
    const count = client => {
      if (original.has(client)) return;
      const query = client.query;
      original.set(client, query);
      client.query = function (...args) { calls++; return query.apply(this, args); };
    };
    db.$client.on('acquire', count);
    try {
      const page = await tool.execute({});
      assert.equal(page.agents.length, total);
      assert.equal(page.has_more, false);
      return calls;
    } finally {
      db.$client.off('acquire', count);
      for (const [client, query] of original) client.query = query;
    }
  }
  const one = await measure(1);
  await add(1, 49);
  const fifty = await measure(50);
  t.diagnostic('Directory SQL including transactions, 1/50 agents: ' + one + '/' + fifty);
  assert.equal(fifty, one);
  assert.ok(fifty <= 7);
});
