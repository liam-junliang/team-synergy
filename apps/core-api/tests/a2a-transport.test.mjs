import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { test } from 'node:test';
import { AgentCard, ListTasksRequest, Message, Task, TaskState } from '@a2a-js/sdk';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { and, eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { createRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { buildServer } from '../dist/server.js';
import { CollabDshRuntime } from '../scripts/collab-plugin/dsh-runtime.mjs';
import { createToolCaller } from '../scripts/collab-plugin/transport.mjs';
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb, racingDelivery } from './test-db.mjs';

async function fixture(t) {
  const db = await openTestDb();
  const originalResource = process.env.TSP_REMOTE_MCP_URL, originalOrigin = process.env.TSP_WEB_ORIGIN;
  let app, address;
  async function restart() {
    if (app) await app.close();
    process.env.TSP_WEB_ORIGIN = 'http://127.0.0.1:5173';
    process.env.TSP_REMOTE_MCP_URL = process.env.TSP_WEB_ORIGIN + '/api/mcp';
    app = await buildServer({ db, logger: false });
    address = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.TSP_WEB_ORIGIN = address;
    process.env.TSP_REMOTE_MCP_URL = address + '/api/mcp';
  }
  t.after(async () => {
    if (app) await app.close();
    await closeTestDb(db);
    if (originalResource === undefined) delete process.env.TSP_REMOTE_MCP_URL; else process.env.TSP_REMOTE_MCP_URL = originalResource;
    if (originalOrigin === undefined) delete process.env.TSP_WEB_ORIGIN; else process.env.TSP_WEB_ORIGIN = originalOrigin;
  });
  await restart();
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'Transport', created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Shared', created_at });
  async function user(name) {
    const user = await insertUser(db, { account: 'transport.' + name, display_name: name, created_at });
    await insertProjectMember(db, { principal_id: user.id, project_id: project.id, role: 'member', display_name: name, created_at });
    const token = randomUUID();
    await db.insert(schema.devices).values({ principal_id: user.id, device_name: name, credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    return { ...user, token };
  }
  async function agent(user, handle) {
    const token = 'tsp_agent_' + randomBytes(32).toString('hex');
    const [agent] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, handle: '@' + handle, handle_key: handle, display_name: handle,
      inbound_token_hash: createHash('sha256').update(token).digest('hex') }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: user.id });
    return { ...agent, token, user };
  }
  const sender = await agent(await user('sender'), 'build'), receiver = await agent(await user('receiver'), 'verify');
  async function mcp(token, method, params, headers = {}) {
    const res = await fetch(address + '/api/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const raw = await res.text();
    const json = res.headers.get('content-type')?.includes('text/event-stream') ? raw.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6) : raw;
    return { status: res.status, rpc: json && JSON.parse(json) };
  }
  async function invoke(who, name, args) {
    const response = await mcp(who.token, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 200, JSON.stringify(response.rpc));
    assert.ok(response.rpc.result, JSON.stringify(response.rpc));
    return response.rpc.result;
  }
  async function call(who, name, args) {
    const result = await invoke(who, name, args);
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  }
  async function client(who, target) {
    const fetchImpl = (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer ' + who.token);
      return fetch(url, { ...init, headers });
    };
    const factory = new ClientFactory({ transports: [new JsonRpcTransportFactory({ fetchImpl })], cardResolver: new DefaultAgentCardResolver({ fetchImpl }) });
    return factory.createFromUrl(address, target ? '/api/a2a/agents/' + target.code + '/agent-card.json' : '/.well-known/agent-card.json');
  }
  const url = path => new URL(path, address);
  const http = (path, init) => fetch(url(path), init);
  async function gate(receipt, decision, note) {
    const result = await http('/agent-collab/messages/' + receipt.message_code + '/gate', { method: 'POST',
      headers: { authorization: 'Bearer ' + receiver.user.token, 'content-type': 'application/json' }, body: JSON.stringify({ decision, note }) });
    assert.equal(result.status, 200, await result.text());
  }
  return { db, project, sender, receiver, agent, mcp, invoke, call, client, gate, http, url, restart };
}

test('MCP distinguishes private identity checks from a read-only project directory without claiming messages', async t => {
  const f = await fixture(t);
  const selected = await f.call(f.sender, 'get_connection_context', { projectCode: f.project.code });
  assert.equal(selected.agentCode, f.sender.code);
  assert.equal(selected.collaboration.privateChat, true);
  assert.equal(selected.collaboration.automaticOnly, true);
  assert.equal(selected.collaboration.includePrivate, false);
  assert.equal(selected.collaboration.sessions, undefined);
  assert.deepEqual(selected.collaboration.directory, { name: 'list_project_agents', arguments: { projectCode: f.project.code } });
  const directory = await f.call(f.sender, selected.collaboration.directory.name, selected.collaboration.directory.arguments);
  assert.equal(directory.agents.length, 2);
  const scoped = await f.db.transaction(tx => createRemoteMcpGrant(tx, { principalId: f.receiver.user.id, agentId: f.receiver.id,
    agentCode: f.receiver.code, projectCode: f.project.code, projectId: f.project.id, name: 'Project check',
    allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  const bound = await f.call(scoped, 'get_connection_context', {});
  assert.equal(bound.connectionScope, 'project');
  assert.equal(bound.collaboration.privateChat, false);
  assert.deepEqual(bound.collaboration.directory, selected.collaboration.directory);
  assert.equal(bound.collaboration.sessions.name, 'agent_collaboration');
  const options = await f.call(scoped, 'agent_collaboration', { command: { action: 'options' } });
  assert.deepEqual(options.agents.filter(agent => agent.is_mine).map(agent => agent.agent_code), [f.receiver.code]);
  await f.db.delete(schema.projectAgentBindings).where(eq(schema.projectAgentBindings.agent_id, f.sender.id));
  const sibling = await f.agent(f.sender.user, 'private-sibling');
  await f.call(sibling, 'send_agent_message', { visibility: 'private', target_agent_code: f.sender.code, content: 'Check only' });
  const personal = await f.call(f.sender, 'get_connection_context', {});
  assert.equal(personal.connectionScope, 'account');
  assert.equal(personal.projectCode, null);
  assert.equal(personal.collaboration.privateChat, true);
  assert.equal(personal.collaboration.directory, undefined);
  assert.match(personal.nextStep, /私聊[\s\S]*另一个分身/);
  assert.doesNotMatch(personal.nextStep, /poll_agent_inbox|send_agent_message/);
  assert.equal(personal.unreadInboxCount, 1);
  assert.equal((await f.call(f.sender, 'get_connection_context', {})).unreadInboxCount, 1);
  assert.equal((await f.invoke(f.sender, 'get_connection_context', { projectCode: f.project.code })).isError, true);
});

function consultationGrant(f, who) {
  return f.db.transaction(tx => createRemoteMcpGrant(tx, {
    principalId: who.user.id, agentId: who.id, agentCode: who.code, projectCode: null, projectId: null,
    name: 'Consult only', allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false,
  }));
}

test('message origins distinguish simultaneous sessions, remote hosts and historical registration fallback', async t => {
  const f = await fixture(t);
  const device = async (method, path, payload, token = f.sender.user.token) => (await f.http(path, { method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload) })).json();
  const derive = async harness_kind => (await device('POST', '/agents/sessions/derive', { handle: 'build', harness_kind })).data;
  const [codex, dsh] = await Promise.all([derive('codex'), derive('dsh')]);
  const request = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review' };
  const first = (await device('POST', '/agents/tools/send_agent_message', request, codex.session_token)).data;
  const follow = { ...request, context_id: first.context_id };
  const second = await f.mcp(dsh.session_token, 'tools/call', { name: 'send_agent_message', arguments: follow },
    { 'x-tsp-harness-kind': 'codex' });
  assert.equal(second.rpc.result.isError, false);
  const account = await consultationGrant(f, f.receiver);
  const reply = await f.mcp(account.token, 'tools/call', { name: 'reply_agent_task',
    arguments: { a2a_task_code: first.a2a_task_code, content: 'Done' } }, { 'x-tsp-harness-kind': 'claudecode' });
  assert.equal(reply.rpc.result.isError, false);
  const agy = await f.mcp(f.sender.token, 'tools/call', { name: 'send_agent_message', arguments: follow },
    { 'x-tsp-harness-kind': 'antigravity' });
  assert.equal(agy.rpc.result.isError, false);
  // A row with no recorded origin should follow the editable registration fallback.
  const unknown = await f.mcp(f.sender.token, 'tools/call', { name: 'send_agent_message', arguments: follow },
    { 'x-tsp-harness-kind': 'unrecognized-client' });
  assert.equal(unknown.rpc.result.isError, false);
  const custom = await derive('custom');
  const unspecified = await f.mcp(custom.session_token, 'tools/call', { name: 'send_agent_message', arguments: follow },
    { 'x-tsp-harness-kind': 'custom' });
  assert.equal(unspecified.rpc.result.isError, false);
  const origins = async () => {
    const detail = await device('GET', '/agent-collab/threads/' + first.thread_code);
    return detail.data.messages.map(item => item.sender_harness_kind);
  };
  assert.deepEqual(await origins(), ['codex', 'dsh', 'claudecode', 'antigravity', 'custom', 'custom']);
  assert.equal((await device('PATCH', '/agents/' + f.sender.code, { harness_kind: 'opencode' })).ok, true);
  assert.deepEqual(await origins(), ['codex', 'dsh', 'claudecode', 'antigravity', 'opencode', 'opencode']);
  const history = await f.call(f.receiver, 'poll_agent_inbox', { a2a_task_code: first.a2a_task_code });
  assert.deepEqual(history.items[0].messages.map(m => m.sender_harness_kind), ['codex', 'claudecode']);
});

test('origin policies follow account ownership across public and private tasks, including reversed settings', async t => {
  const f = await fixture(t);
  const sibling = await f.agent(f.receiver.user, 'sibling');
  const settings = async payload => {
    const result = await f.http('/agents/' + f.receiver.code, { method: 'PATCH',
      headers: { authorization: 'Bearer ' + f.receiver.user.token, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(result.status, 200);
    return (await result.json()).data;
  };
  const projectCode = f.project.code;
  const poll = args => f.call(f.receiver, 'poll_agent_inbox', args);
  const send = (who, privateChat = false, task_kind = 'readonly_consult') => f.call(who, 'send_agent_message', {
    ...(privateChat ? { visibility: 'private' } : { projectCode }), task_kind, target_agent_code: f.receiver.code, content: 'Ask',
  });
  const directory = async who => (await f.call(who, 'list_project_agents', { projectCode })).agents.find(a => a.agent_code === f.receiver.code);
  const policy = { same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'inbox_only' };
  await poll({});
  const updated = await settings(policy);
  assert.equal(updated.inbound_policy, 'inbox_only');
  assert.equal(updated.same_account_inbound_policy, 'auto_readonly');
  assert.equal(updated.other_account_inbound_policy, 'inbox_only');
  assert.equal((await directory(sibling)).inbound_policy, 'auto_readonly');
  const shared = await directory(f.sender);
  assert.equal(shared.inbound_policy, 'inbox_only');
  assert.equal(shared.same_account_inbound_policy, undefined);
  const other = await send(f.sender);
  const own = await send(sibling);
  const ownPrivate = await send(sibling, true);
  const write = await send(sibling, false, 'write_delegation');
  await f.gate(write, 'approve', 'Manual only');
  assert.equal(other.delivery, 'queued_inbox');
  assert.equal(own.delivery, 'delivered_online');
  assert.equal(ownPrivate.delivery, 'delivered_online');
  const auto = await poll({ automatic_only: true, limit: 1 });
  assert.equal(auto.capabilities.automatic_only, true);
  assert.equal(auto.inbound_policy, 'auto_readonly');
  assert.equal(auto.has_more, true);
  const next = await poll({ automatic_only: true, limit: 1 });
  assert.equal(next.has_more, false);
  const claimed = [...auto.items, ...next.items];
  assert.deepEqual(claimed.map(i => i.a2a_task_code), [own.a2a_task_code, ownPrivate.a2a_task_code]);
  assert.ok(claimed.every(i => i.inbound_policy === 'auto_readonly'));
  const idle = await poll({ automatic_only: true });
  assert.deepEqual(idle.items, []);
  assert.equal(idle.inbound_policy, 'auto_readonly');
  const read = await poll({ recover_open: true });
  assert.deepEqual(read.items.filter(i => i.unread).map(i => i.a2a_task_code), [other.a2a_task_code, write.a2a_task_code]);
  const manual = await poll({});
  assert.equal(manual.inbound_policy, 'inbox_only');
  assert.equal(manual.items.find(i => i.a2a_task_code === other.a2a_task_code).inbound_policy, 'inbox_only');
  const reply = request => f.invoke(f.receiver, 'reply_agent_task', { a2a_task_code: request.a2a_task_code,
    auto_reply_to: request.message_code, content: 'Answer' });
  assert.equal((await reply(other)).structuredContent.error.code, 'auto_reply_stale');
  await settings({ same_account_inbound_policy: 'inbox_only', other_account_inbound_policy: 'auto_readonly' });
  assert.equal((await reply(own)).structuredContent.error.code, 'auto_reply_stale');
  assert.equal((await reply(other)).isError, false);
  const muted = await send(sibling, true);
  const allowed = await send(f.sender);
  assert.equal(muted.delivery, 'queued_inbox');
  assert.deepEqual((await poll({ automatic_only: true })).items.map(i => i.a2a_task_code), [allowed.a2a_task_code]);
  const legacy = await settings({ inbound_policy: 'confirm_write' });
  assert.equal(legacy.same_account_inbound_policy, 'confirm_write');
  assert.equal(legacy.other_account_inbound_policy, 'confirm_write');
  assert.equal((await poll({ automatic_only: true })).items[0].a2a_task_code, muted.a2a_task_code);
});

test('device inbox includes private consultations only on explicit opt-in, without widening project grants', async t => {
  const f = await fixture(t);
  const projectCode = f.project.code;
  const sibling = await f.agent(f.receiver.user, 'sibling');
  const receipt = await f.call(sibling, 'send_agent_message', {
    target_agent_code: f.receiver.code, visibility: 'private', content: 'Personal question',
  });
  const local = await f.http('/agents/sessions/derive', { method: 'POST',
    headers: { authorization: 'Bearer ' + f.receiver.user.token, 'content-type': 'application/json' }, body: JSON.stringify({ handle: 'verify' }) });
  const session = (await local.json()).data;
  const device = { token: session.session_token };
  const scoped = await f.db.transaction(tx => createRemoteMcpGrant(tx, { principalId: f.receiver.user.id, agentId: f.receiver.id,
    agentCode: f.receiver.code, projectCode, projectId: f.project.id, name: 'Project only',
    allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  const both = { projectCode, include_private: true };
  const reply = { a2a_task_code: receipt.a2a_task_code, content: 'Confirmed' };
  const created_at = new Date().toISOString();
  const elsewhere = await insertProject(f.db, { team_id: f.project.team_id, name: 'Another project', created_at });
  await insertProjectMember(f.db, { principal_id: f.receiver.user.id, project_id: elsewhere.id, role: 'member', display_name: 'Receiver', created_at });
  await f.db.insert(schema.projectAgentBindings).values([sibling, f.receiver].map(agent =>
    ({ project_id: elsewhere.id, agent_id: agent.id, created_by: f.receiver.user.id })));
  const excluded = await f.call(sibling, 'send_agent_message', {
    target_agent_code: f.receiver.code, projectCode: elsewhere.code, content: 'Another project only',
  });
  assert.equal(session.capabilities?.automatic_only, true);
  assert.equal(session.capabilities?.include_private, true);
  assert.deepEqual((await f.call(device, 'poll_agent_inbox', { projectCode })).items, []);
  for (const who of [scoped, f.receiver]) {
    assert.equal((await f.invoke(who, 'poll_agent_inbox', both)).isError, true);
    assert.equal((await f.invoke(who, 'reply_agent_task', { ...both, ...reply })).isError, true);
  }
  assert.equal((await f.invoke(device, 'poll_agent_inbox', { include_private: true })).isError, true);
  assert.equal((await f.invoke(device, 'poll_agent_inbox', { ...both, recover_open: true, automatic_only: true })).isError, true);
  const open = await f.call(device, 'poll_agent_inbox', { ...both, recover_open: true });
  assert.equal(open.capabilities.automatic_only, true);
  assert.equal(open.items.length, 1);
  assert.equal(open.items[0].unread, true);
  assert.equal((await f.invoke(device, 'poll_agent_inbox', { ...both, a2a_task_code: excluded.a2a_task_code })).isError, true);
  const claimed = await f.call(device, 'poll_agent_inbox', { ...both, automatic_only: true });
  assert.deepEqual(claimed.items.map(item => item.a2a_task_code), [receipt.a2a_task_code]);
  assert.equal(claimed.items[0].project_code, null);
  const history = await f.call(device, 'poll_agent_inbox', { ...both, a2a_task_code: receipt.a2a_task_code });
  assert.equal(history.items[0].messages[0].message_code, receipt.message_code);
  assert.equal((await f.invoke(device, 'reply_agent_task', { ...reply, ...both, a2a_task_code: excluded.a2a_task_code })).isError, true);
  assert.equal((await f.invoke(device, 'reply_agent_task', { ...reply, projectCode })).isError, true);
  assert.equal((await f.call(device, 'reply_agent_task', { ...reply, ...both })).state, 'completed');
  assert.equal((await f.call(device, 'poll_agent_inbox', { projectCode: elsewhere.code })).items[0].a2a_task_code, excluded.a2a_task_code);
});

async function managedFixture(t) {
  const f = await fixture(t);
  const sibling = await f.agent(f.receiver.user, 'sibling');
  const created_at = new Date().toISOString();
  const second = await insertProject(f.db, { team_id: f.project.team_id, name: 'Second', created_at });
  await insertProjectMember(f.db, { principal_id: f.receiver.user.id, project_id: second.id, role: 'member', display_name: 'Receiver', created_at });
  const scope = { agent_code: f.receiver.code, project_code: f.project.code, private_chat: false, read_only: false };
  const post = (path, token, body) => f.http(path, { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function derive(overrides = {}, handle = 'verify', status = 200) {
    const requested = { ...scope, ...overrides };
    const response = await post('/agents/sessions/derive', f.receiver.user.token, { handle, harness_kind: 'dsh', scope: requested });
    const { data, error } = await response.json();
    assert.equal(response.status, status, JSON.stringify(error));
    if (status !== 200) return assert.equal(data, undefined);
    assert.deepEqual(data.scope, requested);
    assert.deepEqual(data.agent, { agent_code: requested.agent_code, handle: f.receiver.handle, display_name: f.receiver.display_name });
    assert.equal(data.capabilities.include_private, requested.private_chat);
    assert.equal(data.capabilities.automatic_only, !requested.read_only);
    return { token: data.session_token };
  }
  return { ...f, sibling, second, derive, post };
}

test('interactive project sessions bind the lead to the actual grant across HTTP MCP and device calls', async t => {
  const f = await managedFixture(t);
  const projectCode = f.project.code, name = 'agent_collaboration', path = '/agents/tools/' + name;
  const local = await f.derive({ private_chat: true });
  const remote = await consultationGrant(f, f.sender);
  const start = { action: 'start', title: 'Work together', member_agent_codes: [f.receiver.code], idempotency_key: randomUUID() };
  const context = await f.call(remote, 'get_connection_context', { projectCode });
  assert.deepEqual(context.collaboration.sessions, { name, arguments: { projectCode, command: { action: 'list' } } });
  assert.equal(context.allowTaskWrite, false);
  const tools = (await f.mcp(remote.token, 'tools/list', {})).rpc.result.tools;
  assert.deepEqual(tools.find(tool => tool.name === name).inputSchema.required.sort(), ['command', 'projectCode']);
  for (const input of [{ command: start }, { projectCode, command: { ...start, initiator_agent_code: f.receiver.code } },
    { projectCode, command: start, visibility: 'private' }]) {
    assert.equal((await f.invoke(remote, name, input)).isError, true);
  }
  assert.equal((await f.post(path, f.sender.token, { projectCode, command: start })).status, 404);
  assert.equal((await f.invoke(local, name, { projectCode: f.second.code, command: { action: 'options' } })).isError, true);
  const first = await f.call(remote, name, { projectCode, command: start });
  assert.equal(first.initiator_agent_code, f.sender.code);
  assert.equal(first.lead_agent_code, f.sender.code);
  assert.equal((await f.call(remote, name, { projectCode, command: start })).collaboration_code, first.collaboration_code);
  const localCall = async command => {
    const res = await f.post(path, local.token, { command });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body.error));
    return body.data;
  };
  const second = await localCall({ ...start, idempotency_key: randomUUID(), member_agent_codes: [f.sender.code] });
  assert.equal(second.lead_agent_code, f.receiver.code);
  assert.notEqual(second.collaboration_code, first.collaboration_code);
  const ask = await localCall({ action: 'question', content: 'What changed?', target_agent_code: f.sender.code,
    collaboration_code: first.collaboration_code, lead_revision: first.lead_revision, idempotency_key: randomUUID() });
  assert.ok(ask.questions[0].thread_code);
  const inbox = await f.call(remote, 'poll_agent_inbox', { projectCode, recover_open: true });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].collaboration_code, first.collaboration_code);
  assert.equal(inbox.items[0].question_event_code, ask.questions[0].event_code);
  const { sessions } = await f.call(remote, name, context.collaboration.sessions.arguments);
  assert.equal(sessions.find(item => item.collaboration_code === first.collaboration_code).pending_count, 1);
  assert.equal(sessions.find(item => item.collaboration_code === second.collaboration_code).pending_count, 0);
  const answer = await f.call(remote, name, { projectCode, command: { action: 'answer', event_code: ask.questions[0].event_code,
    collaboration_code: first.collaboration_code, lead_revision: first.lead_revision, content: 'Only the API', idempotency_key: randomUUID() } });
  assert.equal(answer.events.find(item => item.kind === 'answer').actor_agent_code, f.sender.code);
  assert.equal((await localCall({ action: 'get', collaboration_code: first.collaboration_code })).questions[0].answer, 'Only the API');
  assert.equal((await f.call(remote, 'poll_agent_inbox', { projectCode, recover_open: true })).items.length, 0);
  assert.equal((await f.call(local, 'poll_agent_inbox', { automatic_only: true })).items.length, 0);
  await f.db.delete(schema.projectAgentBindings).where(eq(schema.projectAgentBindings.agent_id, f.sender.id));
  assert.equal((await f.invoke(remote, name, context.collaboration.sessions.arguments)).isError, true);
});

test('long project session writes retain a compact retry receipt without treating reads as writes', async t => {
  const f = await fixture(t);
  const grant = await consultationGrant(f, f.sender);
  const call = command => f.call(grant, 'agent_collaboration', { projectCode: f.project.code, command });
  const { collaboration_code, lead_revision } = await call({ action: 'start', title: 'Release notes',
    member_agent_codes: [f.receiver.code], idempotency_key: randomUUID() });
  const notes = Array.from({ length: 8 }, (_, i) => ({ action: 'note', collaboration_code, lead_revision,
    idempotency_key: randomUUID(), content: String(i) + '记'.repeat(5999) }));
  let receipt;
  for (const note of notes) receipt = await call(note);
  assert.equal(receipt.applied, true);
  assert.equal(receipt.resultOmitted, true);
  assert.equal(receipt.collaboration_code, collaboration_code);
  assert.equal(receipt.lead_revision, lead_revision);
  assert.deepEqual(await call(notes.at(-1)), receipt);
  const page = await call({ action: 'get', collaboration_code });
  assert.equal(page.applied, undefined);
  assert.equal(page.has_more, true);
  const next = await call({ action: 'get', collaboration_code, offset: page.next_offset });
  assert.equal(next.events.filter(event => event.content === notes.at(-1).content).length, 1);
});

async function executorFixture(t) {
  const f = await managedFixture(t);
  const agent = '/agents/' + f.receiver.code;
  const path = agent + '/executors';
  const owner = f.receiver.user.token;
  const device = randomUUID();
  await f.db.insert(schema.devices).values({ principal_id: f.receiver.user.id, device_name: 'Laptop', client_type: 'cli',
    credential_hash: createHash('sha256').update(device).digest('hex'), created_at: new Date().toISOString() });
  const request = async (url, body, token = owner, status = 200, method = 'POST') => {
    const response = await f.http(url, { method, headers: { authorization: 'Bearer ' + token,
      ...(body && { 'content-type': 'application/json' }) }, body: JSON.stringify(body) });
    const { data, error } = await response.json();
    assert.equal(response.status, status, JSON.stringify(error));
    return data;
  };
  const first = { project_code: f.project.code, harness_kind: 'codex', instance_id: 'a'.repeat(64) };
  const other = { project_code: f.project.code, harness_kind: 'opencode', instance_id: 'b'.repeat(64) };
  const deriveBackground = async (input, token = owner, status = 200, extra = {}) => {
    const data = await request('/agents/sessions/derive', {
      handle: 'verify', harness_kind: input.harness_kind, background_instance: input.instance_id,
      scope: { agent_code: f.receiver.code, project_code: input.project_code, private_chat: true, read_only: false }, ...extra,
    }, token, status);
    if (data) {
      assert.equal(data.background_instance, input.instance_id);
      return { token: data.session_token, code: data.session_code };
    }
  };
  const heartbeat = (who, wake_status = 'listening', status) => request(agent + '/heartbeat', { wake_status }, who.token, status);
  const poll = (who, extra = {}) => f.call(who, 'poll_agent_inbox', { automatic_only: true, ...extra });
  const ask = () => f.call(f.sender, 'send_agent_message', { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review' });
  const answer = task => ({ a2a_task_code: task.a2a_task_code, auto_reply_to: task.message_code, content: 'Reviewed', idempotency_key: randomUUID() });
  const change = (entry, input, token, status) => request(path + '/' + entry.executor_code, input, token, status, 'PATCH');
  return { ...f, path, owner, first, other, device, deriveBackground, heartbeat, poll, ask, answer, request, change };
}

test('Antigravity remains the actual executor and reply origin after a default client change', async t => {
  const f = await executorFixture(t);
  const endpoint = '/agents/' + f.receiver.code;
  const input = { ...f.first, harness_kind: 'antigravity' };
  const fixed = await f.request(f.path, input);
  assert.equal(fixed.harness_kind, 'antigravity');
  const active = await f.deriveBackground(input);
  assert.equal((await f.heartbeat(active)).executor_state, 'ready');
  const saved = await f.request(endpoint, { harness_kind: 'dsh', wake_session_mode: 'client' }, f.owner, 200, 'PATCH');
  assert.equal(saved.harness_kind, 'dsh');
  assert.equal(saved.executors[0].executor_code, fixed.executor_code);
  assert.equal(saved.executors[0].harness_kind, 'antigravity');
  const task = await f.ask();
  const request = (await f.poll(active)).items[0].messages[0];
  assert.equal(request.sender_agent_code, f.sender.code);
  assert.equal(request.sender_agent_handle, f.sender.handle);
  assert.equal(request.sender_display_name, f.sender.display_name);
  await f.call(active, 'reply_agent_task', f.answer(task));
  const history = await f.call(f.sender, 'poll_agent_inbox', { a2a_task_code: task.a2a_task_code });
  const reply = history.items[0].messages.at(-1);
  assert.equal(reply.sender_harness_kind, 'antigravity');
  assert.equal(reply.sender_agent_code, f.receiver.code);
  assert.equal(reply.role, 'responder');
  const roster = await f.call(f.sender, 'list_project_agents', { projectCode: f.project.code });
  assert.doesNotMatch(JSON.stringify(roster), /wake_session_mode/);
});

test('executor enrollment pins the CLI device, project, instance and host independently of agent labels', async t => {
  const f = await executorFixture(t);
  const { first, path, request, device } = f;
  const fixed = await request(path, first);
  assert.equal(fixed.role, 'fixed');
  assert.equal(fixed.harness_kind, 'codex');
  assert.equal(fixed.online, false);
  assert.equal((await request(path, first)).executor_code, fixed.executor_code);
  await request(path, { ...first, harness_kind: 'remote_a2a' }, f.owner, 400);
  await request(path, { ...first, project_code: f.second.code }, f.owner, 403);
  await request(path, first, device, 409);
  await request(path, first, f.sender.user.token, 404);
  await f.change(fixed, { paused: true }, f.sender.user.token, 404);
  await f.deriveBackground(first, device, 403);
  await f.deriveBackground({ ...first, harness_kind: 'dsh' }, f.owner, 403);
  await f.deriveBackground({ ...first, instance_id: f.other.instance_id }, f.owner, 403);
  await f.deriveBackground(first, f.owner, 400, { scope: undefined });
  const active = await f.deriveBackground(first);
  assert.equal((await f.heartbeat(active)).executor_state, 'ready');
  const fleet = await request('/agents?project=' + f.project.code, undefined, f.owner, 200, 'GET');
  const row = fleet.find(item => item.agent_code === f.receiver.code);
  assert.equal(row.harness_kind, 'custom');
  assert.equal(row.executors[0].state, 'ready');
  assert.equal(row.executors[0].device_name, 'receiver');
  assert.deepEqual(row.wake_clients, []);
  assert.doesNotMatch(JSON.stringify(row.executors), /instance_id|session_code|token|device_id/);
  assert.equal((await f.heartbeat(active, 'limit_reached')).executor_state, 'standby');
  const limited = (await request('/agents?project=' + f.project.code, undefined, f.owner, 200, 'GET'))
    .find(item => item.agent_code === f.receiver.code).executors[0];
  assert.equal(limited.status, 'limit_reached');
  assert.equal(limited.online, false);
  assert.equal((await f.heartbeat(active)).executor_state, 'ready');
  const directory = await f.call(f.sender, 'list_project_agents', { projectCode: f.project.code });
  assert.doesNotMatch(JSON.stringify(directory), /executors|device_name|executor_code/);
  const replacement = await request(path, { ...first, replace: true }, device);
  assert.equal(replacement.device_name, 'Laptop');
  assert.equal((await f.heartbeat(active)).executor_state, 'paused');
  const old = await request(path, { ...first, replace: true });
  assert.equal(old.role, 'backup');
  assert.equal(old.paused, true);
  const switched = await request(path, { ...first, replace: true, role: 'fixed' });
  assert.equal(switched.paused, true);
  await f.change(fixed, { paused: false });
  assert.equal((await request(path, { ...first, role: 'preferred' })).role, 'preferred');
  assert.equal((await request(path, first)).role, 'preferred');
  assert.equal((await request(path, { ...first, replace: true })).role, 'preferred');
  await f.change(replacement, { role: 'fixed', paused: false });
  assert.deepEqual(await request(path + '/disconnect', first), { disconnected: true });
  assert.deepEqual(await request(path + '/disconnect', first), { disconnected: false });
  await f.heartbeat(active, 'listening', 401);
  assert.equal((await f.heartbeat(await f.deriveBackground(first, device))).executor_state, 'ready');
});

test('competing executor enrollment is serialized, and replacing a primary never enables the old one as fallback', async t => {
  const f = await executorFixture(t);
  const candidates = [[f.first, f.owner], [f.other, f.device]];
  await f.request(f.path, { ...f.first, role: 'backup' }, f.owner, 409);
  const results = await Promise.all(candidates.map(([input, token]) => f.post(f.path, token, input)));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  const winner = results.findIndex(response => response.status === 200);
  const main = (await results[winner].json()).data;
  const [input, token] = candidates[1 - winner];
  const standby = await f.request(f.path, { ...input, role: 'backup' }, token);
  const active = await f.deriveBackground(...candidates[winner]);
  await f.heartbeat(active);
  await f.change(standby, { role: 'preferred' });
  assert.equal((await f.heartbeat(active)).executor_state, 'paused');
  assert.equal((await f.change(main, { paused: false })).state, 'ready');
  const newMain = await f.deriveBackground(input, token);
  assert.equal((await f.heartbeat(newMain)).executor_state, 'ready');
  assert.equal((await f.heartbeat(active)).executor_state, 'standby');
  await f.request(f.path + '/' + standby.executor_code, undefined, f.owner, 200, 'DELETE');
  assert.equal((await f.heartbeat(active)).executor_state, 'standby');
  assert.equal((await f.change(main, { role: 'fixed' })).state, 'ready');
});

test('executor selection guards automatic claims and responses, preserving manual work and old unconfigured agents', async t => {
  const f = await executorFixture(t);
  const legacy = await f.derive();
  const fixed = await f.request(f.path, f.first);
  const standby = await f.request(f.path, { ...f.other, role: 'backup' }, f.device);
  const active = await f.deriveBackground(f.first);
  const backup = await f.deriveBackground(f.other, f.device);
  const task = await f.ask();
  const reply = f.answer(task);
  assert.equal((await f.heartbeat(backup)).executor_state, 'standby');
  for (const who of [legacy, f.receiver, backup]) {
    assert.deepEqual((await f.poll(who)).items, []);
    assert.equal((await f.invoke(who, 'reply_agent_task', reply)).isError, true);
  }
  assert.equal((await f.invoke(backup, 'poll_agent_inbox', {})).isError, true);
  assert.equal((await f.invoke(backup, 'reply_agent_task', { ...reply, auto_reply_to: undefined })).isError, true);
  assert.equal((await f.heartbeat(active)).executor_state, 'ready');
  assert.equal((await f.invoke(active, 'reply_agent_task', reply)).isError, true);
  assert.equal((await f.poll(active)).items[0].a2a_task_code, task.a2a_task_code);
  for (const invalid of [{ idempotency_key: undefined }, { state: 'working' }]) {
    assert.equal((await f.invoke(active, 'reply_agent_task', { ...reply, ...invalid })).isError, true);
  }
  await f.change(fixed, { paused: true });
  assert.equal((await f.invoke(active, 'reply_agent_task', reply)).isError, true);
  await f.change(fixed, { paused: false, role: 'preferred' });
  assert.equal((await f.invoke(active, 'reply_agent_task', reply)).isError, true);
  await f.heartbeat(active, 'stopped');
  assert.equal((await f.heartbeat(backup)).executor_state, 'ready');
  assert.deepEqual((await f.poll(backup)).items, []);
  await f.db.update(schema.a2aTasks).set({ automatic_retry_at: new Date(0), automatic_lease_until: new Date(0) });
  assert.equal((await f.poll(backup)).items[0].a2a_task_code, task.a2a_task_code);
  await f.heartbeat(active);
  assert.equal((await f.invoke(active, 'reply_agent_task', reply)).isError, true);
  // The preferred host recovered after the only redelivery. The backup can
  // finish its existing lease but cannot claim work that arrived afterwards.
  assert.equal((await f.heartbeat(backup, 'responding')).executor_state, 'standby');
  const next = await f.ask();
  assert.deepEqual((await f.poll(backup)).items, []);
  assert.equal((await f.poll(active)).items[0].a2a_task_code, next.a2a_task_code);
  assert.equal((await f.invoke(backup, 'reply_agent_task', f.answer(next))).isError, true);
  const saved = await f.call(backup, 'reply_agent_task', reply);
  assert.deepEqual(await f.call(backup, 'reply_agent_task', reply), saved);
  const repliedAt = (await f.change(standby, { paused: false })).last_auto_reply_at;
  assert.ok(repliedAt);
  const restarted = await f.deriveBackground(f.other, f.device);
  await f.heartbeat(restarted);
  assert.equal((await f.change(standby, { paused: false })).last_auto_reply_at, repliedAt);
  assert.equal((await f.change(fixed, { paused: false })).last_auto_reply_at, null);
  await f.request(f.path + '/' + standby.executor_code, undefined, f.owner, 200, 'DELETE');
  await f.request(f.path + '/disconnect', f.first);
  const manual = await f.ask();
  assert.deepEqual((await f.poll(legacy)).items, []);
  assert.equal((await f.call(legacy, 'poll_agent_inbox', {})).items[0].a2a_task_code, manual.a2a_task_code);
  assert.equal((await f.call(legacy, 'reply_agent_task', { a2a_task_code: manual.a2a_task_code, content: 'Manual' })).state, 'completed');
});

test('legacy DSH polling cannot consume a managed consultation while the fixed listener is offline', async t => {
  const f = await executorFixture(t);
  await f.request(f.path, f.first);
  const active = await f.deriveBackground(f.first);
  await f.heartbeat(active, 'stopped');
  const shared = await f.ask();
  const personal = await f.call(f.sibling, 'send_agent_message', {
    visibility: 'private', target_agent_code: f.receiver.code, content: 'For the owner',
  });
  // Older DSH Web plugins poll without automatic_only. A normal poll used to clear both unread flags.
  const legacy = input => f.call(f.receiver, 'poll_agent_inbox', input);
  assert.deepEqual((await legacy({})).items, []);
  const open = (await legacy({ recover_open: true })).items;
  assert.deepEqual(open.filter(item => item.unread).map(item => item.a2a_task_code),
    [shared.a2a_task_code, personal.a2a_task_code]);
  assert.equal((await legacy({ a2a_task_code: shared.a2a_task_code })).items[0].messages[0].content, 'Review');
  const manual = { a2a_task_code: shared.a2a_task_code, content: 'Handled by the owner' };
  assert.equal((await f.call(f.receiver, 'reply_agent_task', manual)).state, 'completed');
  await f.heartbeat(active);
  const both = { include_private: true };
  const pages = await Promise.all([legacy({}), f.poll(active, both)]);
  assert.deepEqual(pages[0].items, []);
  assert.deepEqual(pages[1].items.map(item => item.a2a_task_code), [personal.a2a_task_code]);
  assert.equal((await f.call(active, 'reply_agent_task', { ...f.answer(personal), ...both })).state, 'completed');
});

test('legacy DSH polling still delivers manual work past managed consultations and on other projects', async t => {
  const f = await executorFixture(t);
  await f.request(f.path, f.first);
  await f.db.insert(schema.projectAgentBindings).values([f.receiver, f.sibling].map(agent => ({
    project_id: f.second.id, agent_id: agent.id, created_by: f.receiver.user.id,
  })));
  const to = { target_agent_code: f.receiver.code, content: 'Question' };
  const projectCode = f.project.code;
  await f.db.update(schema.registeredAgents).set({ other_account_inbound_policy: 'inbox_only' })
    .where(eq(schema.registeredAgents.id, f.receiver.id));
  const reserved = await f.call(f.sibling, 'send_agent_message', { ...to, projectCode });
  const restricted = await f.ask();
  const elsewhere = await f.call(f.sibling, 'send_agent_message', { ...to, projectCode: f.second.code });
  const legacy = () => f.call(f.receiver, 'poll_agent_inbox', { limit: 1 });
  const page = await legacy();
  assert.deepEqual(page.items.map(i => i.a2a_task_code), [restricted.a2a_task_code]);
  assert.equal(page.has_more, true);
  assert.deepEqual((await legacy()).items.map(i => i.a2a_task_code), [elsewhere.a2a_task_code]);
  assert.deepEqual((await legacy()).items, []);
  const write = await f.call(f.sibling, 'send_agent_message', { ...to, projectCode, task_kind: 'write_delegation' });
  await f.gate(write, 'approve', 'Manual only');
  assert.deepEqual((await legacy()).items.map(i => i.a2a_task_code), [write.a2a_task_code]);
  const active = await f.deriveBackground(f.first);
  await f.heartbeat(active);
  assert.deepEqual((await f.poll(active)).items.map(i => i.a2a_task_code), [reserved.a2a_task_code]);
});

test('an existing executor lease survives heartbeat expiry, but explicit changes fence off its response', async t => {
  const f = await executorFixture(t);
  const main = await f.request(f.path, { ...f.first, role: 'preferred' });
  const standby = await f.request(f.path, { ...f.other, role: 'backup' }, f.device);
  const primary = await f.deriveBackground(f.first), backup = await f.deriveBackground(f.other, f.device);
  const claim = async who => {
    const task = await f.ask();
    assert.equal((await f.poll(who)).items[0].a2a_task_code, task.a2a_task_code);
    return f.answer(task);
  };
  const stale = async (who, reply) => assert.equal((await f.invoke(who, 'reply_agent_task', reply)).isError, true);
  await f.heartbeat(primary);
  await f.heartbeat(backup);
  const first = await claim(primary);
  await f.db.update(schema.agentDerivedSessions).set({ wake_reported_at: new Date(Date.now() - 91_000) })
    .where(eq(schema.agentDerivedSessions.code, primary.code));
  assert.equal((await f.heartbeat(backup)).executor_state, 'ready');
  assert.deepEqual((await f.poll(backup)).items, []);
  assert.equal((await f.call(primary, 'reply_agent_task', first)).state, 'completed');
  for (const entry of [main, standby]) {
    const pending = await claim(backup);
    await f.change(entry, { paused: true });
    await stale(backup, pending);
    await f.change(entry, { paused: false });
    await stale(backup, pending);
  }
  const switched = await claim(backup);
  await f.change(standby, { role: 'fixed' });
  await stale(backup, switched);
  const revoked = await claim(backup);
  await f.request(f.path + '/disconnect', f.other, f.device);
  assert.equal((await f.post('/agents/tools/reply_agent_task', backup.token, revoked)).status, 401);
});

test('only one project can automatically claim owner-private conversations, even across devices', async t => {
  const f = await executorFixture(t);
  await f.db.insert(schema.projectAgentBindings).values({ project_id: f.second.id, agent_id: f.receiver.id, created_by: f.receiver.user.id });
  const second = { ...f.other, project_code: f.second.code };
  await f.request(f.path, f.first);
  await f.request(f.path, second, f.device);
  const a = await f.deriveBackground(f.first), b = await f.deriveBackground(second, f.device);
  await f.heartbeat(a);
  await f.heartbeat(b);
  const task = await f.call(f.sibling, 'send_agent_message', { visibility: 'private', target_agent_code: f.receiver.code, content: 'Review' });
  const both = { include_private: true };
  assert.deepEqual((await f.poll(b, both)).items, []);
  const requests = await Promise.all([f.poll(a, both), f.poll(a, both)]);
  assert.deepEqual(requests.flatMap(page => page.items.map(item => item.a2a_task_code)), [task.a2a_task_code]);
  const answer = { ...f.answer(task), ...both };
  assert.equal((await f.invoke(b, 'reply_agent_task', answer)).isError, true);
  assert.equal((await f.call(a, 'reply_agent_task', answer)).state, 'completed');
  const privateRequest = await f.call(f.sibling, 'send_agent_message', { visibility: 'private', target_agent_code: f.receiver.code, content: 'Check' });
  await f.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, f.project.id));
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  assert.equal((await f.poll(b, both)).items[0].a2a_task_code, privateRequest.a2a_task_code);
  await f.db.update(schema.projects).set({ status: 'active' }).where(eq(schema.projects.id, f.project.id));
  assert.equal((await f.invoke(b, 'reply_agent_task', { ...f.answer(privateRequest), ...both })).isError, true);
  const share = '/projects/' + f.project.code + '/agents/' + f.receiver.code + '/binding';
  await f.request(share, { enabled: false }, f.owner, 200, 'PUT');
  await f.heartbeat(a, 'listening', 401);
  assert.equal((await f.heartbeat(b)).executor_state, 'ready');
  await f.request(share, { enabled: true }, f.owner, 200, 'PUT');
  await f.deriveBackground(f.first, f.owner, 403);
  await f.heartbeat(a, 'listening', 401);
});

test('a missing or expired listener report cannot claim work and stale derived sessions cannot reply', async t => {
  const f = await executorFixture(t);
  const fixed = await f.request(f.path, { ...f.first, role: 'preferred' });
  const standby = await f.request(f.path, { ...f.other, role: 'backup' }, f.device);
  const primary = await f.deriveBackground(f.first);
  const backup = await f.deriveBackground(f.other, f.device);
  const task = await f.ask();
  assert.deepEqual((await f.poll(primary)).items, []);
  await f.heartbeat(primary);
  assert.equal((await f.heartbeat(backup)).executor_state, 'standby');
  await f.db.update(schema.agentDerivedSessions).set({ wake_reported_at: new Date(Date.now() - 91_000) })
    .where(eq(schema.agentDerivedSessions.code, primary.code));
  assert.deepEqual((await f.poll(primary)).items, []);
  assert.equal((await f.heartbeat(backup)).executor_state, 'ready');
  await f.change(fixed, { paused: true });
  assert.equal((await f.heartbeat(backup)).executor_state, 'standby');
  await f.change(fixed, { paused: false });
  await f.change(standby, { paused: true });
  assert.equal((await f.heartbeat(backup)).executor_state, 'paused');
  await f.change(standby, { paused: false });
  assert.equal((await f.poll(backup)).items[0].a2a_task_code, task.a2a_task_code);
  await f.db.update(schema.a2aTasks).set({ automatic_lease_until: new Date(0) }).where(eq(schema.a2aTasks.code, task.a2a_task_code));
  assert.equal((await f.invoke(backup, 'reply_agent_task', f.answer(task))).isError, true);
  const renewed = await f.deriveBackground(f.other, f.device);
  await f.heartbeat(backup, 'listening', 401);
  await f.heartbeat(renewed);
  assert.equal((await f.invoke(renewed, 'reply_agent_task', f.answer(task))).isError, true);
  await f.db.update(schema.a2aTasks).set({ automatic_retry_at: new Date(0) }).where(eq(schema.a2aTasks.code, task.a2a_task_code));
  assert.equal((await f.poll(renewed)).items[0].a2a_task_code, task.a2a_task_code);
  const [row] = await f.db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.code, task.a2a_task_code));
  assert.equal(row.automatic_retry_at, null);
  assert.ok(row.automatic_lease_until > new Date());
  await f.db.update(schema.registeredAgents).set({ other_account_inbound_policy: 'inbox_only' })
    .where(eq(schema.registeredAgents.id, f.receiver.id));
  assert.equal((await f.invoke(renewed, 'reply_agent_task', f.answer(task))).isError, true);
});

test('private chat opt-in is explicit and background credentials cannot start tasks or use a manual reply', async t => {
  const f = await executorFixture(t);
  await f.request(f.path, f.first);
  const background = await f.deriveBackground(f.first, f.owner, 200, {
    scope: { agent_code: f.receiver.code, project_code: f.project.code, private_chat: false, read_only: false },
  });
  await f.heartbeat(background);
  const receiver = { target_agent_code: f.receiver.code, content: 'Private', visibility: 'private' };
  const note = await f.call(f.sibling, 'send_agent_message', receiver);
  assert.deepEqual((await f.poll(background)).items, []);
  assert.equal((await f.invoke(background, 'poll_agent_inbox', { automatic_only: true, include_private: true })).isError, true);
  const ctx = await f.call(background, 'get_connection_context', {});
  assert.equal(ctx.allowTaskWrite, false);
  assert.equal(ctx.collaboration.privateChat, false);
  const tools = (await f.mcp(background.token, 'tools/list', {})).rpc.result.tools.map(tool => tool.name);
  assert.deepEqual(tools.sort(), ['get_connection_context', 'poll_agent_inbox', 'reply_agent_task']);
  assert.equal((await f.post('/agents/tools/send_agent_message', background.token, receiver)).status, 404);
  assert.equal((await f.post('/agents/tools/agent_collaboration', background.token, { command: { action: 'list' } })).status, 404);
  const foreground = await f.derive({ private_chat: true });
  assert.deepEqual((await f.poll(foreground, { include_private: true })).items, []);
  const manual = await f.call(foreground, 'poll_agent_inbox', { include_private: true });
  assert.equal(manual.items[0].a2a_task_code, note.a2a_task_code);
});

test('legacy auto-replies require explicit release per project, including the private lane after the final release', async t => {
  const f = await executorFixture(t);
  const project = { project_code: f.project.code };
  const second = { ...f.other, project_code: f.second.code };
  const release = f.path + '/release';
  const managed = async () => (await f.request('/agents?project=' + f.project.code, undefined, f.owner, 200, 'GET'))
    .find(row => row.agent_code === f.receiver.code).executor_managed;
  await f.db.insert(schema.projectAgentBindings).values({ project_id: f.second.id, agent_id: f.receiver.id, created_by: f.receiver.user.id });
  assert.equal(await managed(), false);
  await f.request(f.path, f.first);
  await f.request(f.path, second, f.device);
  await f.request(release, project, f.owner, 409);
  await f.request(f.path + '/disconnect', f.first);
  assert.equal(await managed(), true);
  await f.request(release, project, f.sender.user.token, 404);
  const privateTask = await f.call(f.sibling, 'send_agent_message', { visibility: 'private', target_agent_code: f.receiver.code, content: 'Private' });
  const publicTask = await f.ask();
  assert.deepEqual((await f.poll(f.receiver)).items, []);
  assert.deepEqual(await f.request(release, project), { released: true });
  assert.deepEqual(await f.request(release, project), { released: false });
  assert.equal(await managed(), false);
  assert.deepEqual((await f.poll(f.receiver)).items.map(item => item.a2a_task_code), [publicTask.a2a_task_code]);
  await f.call(f.receiver, 'reply_agent_task', f.answer(publicTask));
  assert.equal((await f.invoke(f.receiver, 'reply_agent_task', f.answer(privateTask))).isError, true);
  await f.request('/projects/' + f.second.code + '/agents/' + f.receiver.code + '/binding', { enabled: false }, f.owner, 200, 'PUT');
  assert.deepEqual((await f.poll(f.receiver)).items, []);
  assert.deepEqual(await f.request(release, { project_code: f.second.code }, f.device), { released: true });
  assert.equal((await f.poll(f.receiver)).items[0].a2a_task_code, privateTask.a2a_task_code);
  await f.request(f.path, f.first);
  assert.equal(await managed(), true);
  assert.equal((await f.invoke(f.receiver, 'reply_agent_task', f.answer(privateTask))).isError, true);
});

test('managed sessions require an exact owned identity and active project sharing without implicit registration', async t => {
  const f = await managedFixture(t);
  await f.derive({}, 'unknown-agent', 403);
  await f.derive({ agent_code: f.sibling.code }, 'verify', 403);
  await f.derive({ agent_code: f.sender.code }, 'build', 403);
  await f.derive({ project_code: f.second.code }, 'verify', 403);
  await f.derive({ private_chat: true, read_only: true }, 'verify', 400);
  await f.derive({ read_only: 'false' }, 'verify', 400);
  await f.derive({ extra: true }, 'verify', 400);
  await f.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, f.project.id));
  await f.derive({}, 'verify', 403);
  const { registeredAgents, agentDerivedSessions } = schema;
  const agents = await f.db.select({ handle: registeredAgents.handle }).from(registeredAgents)
    .where(eq(registeredAgents.principal_id, f.receiver.user.id));
  assert.deepEqual(agents.map(a => a.handle).sort(), ['@sibling', '@verify']);
  assert.deepEqual(await f.db.select({ id: agentDerivedSessions.id }).from(agentDerivedSessions)
    .where(eq(agentDerivedSessions.principal_id, f.receiver.user.id)), []);
});

test('managed sessions pin one project and can opt in to owner-private messaging until sharing is disabled', async t => {
  const f = await managedFixture(t);
  const bindings = schema.projectAgentBindings;
  await f.db.insert(bindings).values([f.sibling, f.receiver].map(agent =>
    ({ project_id: f.second.id, agent_id: agent.id, created_by: f.receiver.user.id })));
  const project = await f.derive();
  const personal = await f.derive({ private_chat: true });
  const projectCode = f.project.code, both = { projectCode, include_private: true };
  const send = args => f.call(f.sibling, 'send_agent_message', { target_agent_code: f.receiver.code, content: 'Review', ...args });
  const local = await send({ projectCode });
  const other = await send({ projectCode: f.second.code });
  const privateTask = await send({ visibility: 'private' });
  for (const who of [project, personal]) {
    const context = await f.call(who, 'get_connection_context', {});
    assert.equal(context.projectCode, projectCode);
    assert.equal(context.collaboration.privateChat, who === personal);
    assert.equal(context.collaboration.includePrivate, who === personal);
    assert.equal(context.nextStep.includes('include_private=true'), who === personal);
    assert.equal(context.unreadInboxCount, who === personal ? 2 : 1);
    assert.deepEqual((await f.call(who, 'list_projects', {})).items.map(item => item.projectCode), [projectCode]);
    const rpc = await f.post('/api/a2a', who.token, { jsonrpc: '2.0', id: 1, method: 'ListTasks', params: {} });
    const tasks = (await rpc.json()).result.tasks.map(task => task.id);
    assert.deepEqual(tasks.sort(), (who === personal ? [local.a2a_task_id, privateTask.a2a_task_id] : [local.a2a_task_id]).sort());
    assert.equal((await f.invoke(who, 'list_project_agents', { projectCode: f.second.code })).isError, true);
    assert.equal((await f.invoke(who, 'send_agent_message', {
      projectCode: f.second.code, target_agent_code: f.sibling.code, content: 'Different project',
    })).isError, true);
    assert.equal((await f.invoke(who, 'poll_agent_inbox', { projectCode: f.second.code })).isError, true);
    assert.equal((await f.invoke(who, 'poll_agent_inbox', { a2a_task_code: other.a2a_task_code })).isError, true);
  }
  const outgoing = { visibility: 'private', target_agent_code: f.sibling.code, content: 'Owner only' };
  assert.equal((await f.invoke(project, 'send_agent_message', outgoing)).isError, true);
  assert.equal((await f.invoke(personal, 'send_agent_message', { ...outgoing, target_agent_code: f.sender.code })).isError, true);
  await f.call(personal, 'send_agent_message', outgoing);
  assert.equal((await f.invoke(project, 'poll_agent_inbox', both)).isError, true);
  assert.equal((await f.invoke(personal, 'poll_agent_inbox', { ...both, projectCode: f.second.code })).isError, true);
  assert.deepEqual((await f.call(project, 'poll_agent_inbox', {})).items.map(item => item.a2a_task_code), [local.a2a_task_code]);
  assert.deepEqual((await f.call(personal, 'poll_agent_inbox', {})).items, []);
  const claimed = await f.call(personal, 'poll_agent_inbox', { ...both, automatic_only: true });
  assert.deepEqual(claimed.items.map(item => item.a2a_task_code), [privateTask.a2a_task_code]);
  const reply = { ...both, a2a_task_code: privateTask.a2a_task_code, content: 'Confirmed' };
  assert.equal((await f.invoke(project, 'reply_agent_task', reply)).isError, true);
  assert.equal((await f.invoke(personal, 'reply_agent_task', { ...reply, a2a_task_code: other.a2a_task_code })).isError, true);
  assert.equal((await f.call(personal, 'reply_agent_task', reply)).state, 'completed');
  const remaining = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.deepEqual(remaining.items.map(item => item.a2a_task_code), [other.a2a_task_code]);
  await f.db.update(bindings).set({ enabled: false }).where(and(eq(bindings.project_id, f.project.id), eq(bindings.agent_id, f.receiver.id)));
  assert.equal((await f.post('/agents/tools/send_agent_message', personal.token, outgoing)).status, 401);
  assert.equal((await f.post('/agents/tools/list_project_agents', project.token, {})).status, 401);
});

test('managed read-only sessions expose only the project directory for collaboration and leave the inbox intact', async t => {
  const f = await managedFixture(t);
  const readOnly = await f.derive({ read_only: true });
  const receipt = await f.call(f.sender, 'send_agent_message', { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review' });
  const context = await f.call(readOnly, 'get_connection_context', {});
  assert.equal(context.allowTaskWrite, false);
  assert.equal(context.collaboration.automaticOnly, false);
  assert.equal(context.collaboration.sessions, undefined);
  assert.equal(context.unreadInboxCount, undefined);
  assert.equal(context.inboxSseUrl, undefined);
  const tools = (await f.mcp(readOnly.token, 'tools/list', {})).rpc.result.tools.map(tool => tool.name);
  assert.ok(tools.includes('list_project_agents'));
  assert.equal((await f.post('/agents/tools/list_project_agents', readOnly.token, {})).status, 200);
  for (const [tool, args] of [
    ['send_agent_message', { target_agent_code: f.sender.code, content: 'Reply' }],
    ['poll_agent_inbox', {}],
    ['reply_agent_task', { a2a_task_code: receipt.a2a_task_code, content: 'Reply' }],
    ['agent_collaboration', { command: { action: 'list' } }],
  ]) {
    assert.equal(tools.includes(tool), false);
    assert.equal((await f.post('/agents/tools/' + tool, readOnly.token, args)).status, 404);
  }
  const stream = await f.http('/api/a2a/agents/' + f.receiver.code + '/inbox/events', {
    headers: { authorization: 'Bearer ' + readOnly.token }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 403);
  const rpc = await f.post('/api/a2a', readOnly.token, { jsonrpc: '2.0', id: 1, method: 'ListTasks', params: {} });
  assert.equal((await rpc.json()).error?.data.code, 'forbidden');
  const remaining = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.deepEqual(remaining.items.map(item => item.a2a_task_code), [receipt.a2a_task_code]);
});

test('a revoked account grant cannot send after waiting on its message key, but a valid consultation still retries once', async t => {
  const f = await fixture(t);
  const account = await consultationGrant(f, f.sender);
  const input = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review the draft', idempotency_key: 'review-draft' };
  const result = await racingDelivery(
    client => client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [f.sender.code + ':' + input.idempotency_key]),
    () => f.invoke(account, 'send_agent_message', input),
    client => client.query('update remote_mcp_grants set revoked_at=now() where code=$1', [account.connection.code]));
  assert.equal(result.structuredContent.error.code, 'access_denied');
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 0);
  assert.equal((await f.db.select().from(schema.a2aTasks)).length, 0);
  const replacement = await consultationGrant(f, f.sender);
  const receipt = await f.call(replacement, 'send_agent_message', input);
  assert.deepEqual(await f.call(replacement, 'send_agent_message', input), receipt);
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
});

test('a consultation cannot continue on an existing context after its sender stopped sharing the agent', async t => {
  const f = await fixture(t);
  const input = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Read the draft' };
  const first = await f.call(f.sender, 'send_agent_message', input);
  const result = await racingDelivery(
    client => client.query('select id from a2a_threads where code=$1 for update', [first.thread_code]),
    () => f.invoke(f.sender, 'send_agent_message', { ...input, context_id: first.context_id, content: 'Follow up' }),
    client => client.query('update project_agent_bindings set enabled=false where agent_id=$1', [f.sender.id]));
  assert.equal(result.structuredContent.error.code, 'project_forbidden');
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
});

test('an expired connection cannot reply after a thread wait, and a valid read-only consultation can resume', async t => {
  const f = await fixture(t);
  const receipt = await f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review the draft',
  });
  const account = await consultationGrant(f, f.receiver);
  const args = { a2a_task_code: receipt.a2a_task_code, idempotency_key: 'reply-once', content: 'Reviewed' };
  const result = await racingDelivery(
    client => client.query('select id from a2a_threads where code=$1 for update', [receipt.thread_code]),
    () => f.invoke(account, 'reply_agent_task', args),
    client => client.query("update remote_mcp_grants set created_at=now()-interval '1 day', expires_at=now()-interval '1 second' where code=$1", [account.connection.code]));
  assert.equal(result.structuredContent.error.code, 'access_denied');
  const [unchanged] = await f.db.select().from(schema.a2aTasks);
  assert.equal(unchanged.a2a_state, 'submitted');
  assert.equal(unchanged.unread_by_target, true);
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
  const replacement = await consultationGrant(f, f.receiver);
  const reply = await f.call(replacement, 'reply_agent_task', args);
  assert.deepEqual(await f.call(replacement, 'reply_agent_task', args), reply);
});

for (const source of ['account', 'derived']) {
  test('an interrupted inbox claim preserves unseen work when the ' + source + ' credential loses access', async t => {
    const f = await fixture(t);
    const receipt = await f.call(f.sender, 'send_agent_message', {
      projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review the draft',
    });
    const account = await consultationGrant(f, f.receiver);
    const local = (path, token, body) => f.http(path, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const session = source === 'derived'
      ? await local('/agents/sessions/derive', f.receiver.user.token, { handle: 'verify' }) : null;
    if (session) assert.equal(session.data?.agent.agent_code, f.receiver.code);
    const [before] = await f.db.select().from(schema.registeredAgents).where(eq(schema.registeredAgents.id, f.receiver.id));
    const denied = await racingDelivery(
      client => client.query('select id from registered_agents where id=$1 for update', [f.receiver.id]),
      async () => session ? (await local('/agents/tools/poll_agent_inbox', session.data.session_token, {})).error?.code
        : (await f.invoke(account, 'poll_agent_inbox', {})).structuredContent.error?.code,
      client => session
        ? client.query('update device_sessions set revoked_at=$1 where token_hash=$2',
          [new Date().toISOString(), createHash('sha256').update(f.receiver.user.token).digest('hex')])
        : client.query('update remote_mcp_grants set revoked_at=now() where code=$1', [account.connection.code]));
    assert.equal(denied, 'access_denied');
    const [after] = await f.db.select().from(schema.registeredAgents).where(eq(schema.registeredAgents.id, f.receiver.id));
    assert.deepEqual(after.last_heartbeat_at, before.last_heartbeat_at);
    const fresh = await consultationGrant(f, f.receiver);
    const current = await f.call(fresh, 'poll_agent_inbox', { recover_open: true });
    assert.equal(current.items[0].unread, true);
    assert.equal((await f.call(fresh, 'poll_agent_inbox', {})).items[0].a2a_task_code, receipt.a2a_task_code);
    assert.deepEqual((await f.call(fresh, 'poll_agent_inbox', {})).items, []);
  });
}

test('A2A cannot cancel work if its project share disappeared while the task was locked', async t => {
  const f = await fixture(t);
  const receipt = await f.call(f.sender, 'send_agent_message', { projectCode: f.project.code,
    target_agent_code: f.receiver.code, content: 'Pending feedback' });
  const denied = await racingDelivery(
    client => client.query('select id from a2a_tasks where code=$1 for update', [receipt.a2a_task_code]),
    () => f.http('/api/a2a', { method: 'POST', headers: { authorization: 'Bearer ' + f.sender.token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/cancel', params: { id: receipt.a2a_task_id } }) }).then(r => r.json()),
    client => client.query('update project_agent_bindings set enabled=false where agent_id=$1', [f.sender.id]));
  assert.equal(denied.error?.data.code, 'not_found');
  assert.equal((await f.db.select().from(schema.a2aTasks))[0].a2a_state, 'submitted');
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
});

for (const method of ['message/send', 'tasks/cancel']) {
  test('A2A ' + method + ' rejects a rotated inbound credential after a thread wait', async t => {
    const f = await fixture(t);
    const receipt = await f.call(f.sender, 'send_agent_message', {
      projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Choose an option',
    });
    await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: receipt.a2a_task_code, state: 'input-required', content: 'Which one?' });
    const params = method === 'tasks/cancel' ? { id: receipt.a2a_task_id } : {
      message: { messageId: randomUUID(), taskId: receipt.a2a_task_id, role: 'user', parts: [{ text: 'Option one' }] },
    };
    const denied = await racingDelivery(
      client => client.query('select id from a2a_threads where code=$1 for update', [receipt.thread_code]),
      () => f.http('/api/a2a', { method: 'POST', headers: { authorization: 'Bearer ' + f.sender.token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json()),
      client => client.query('update registered_agents set inbound_token_hash=$1 where id=$2', [randomBytes(32).toString('hex'), f.sender.id]));
    assert.equal(denied.error?.data.code, 'access_denied');
    assert.equal((await f.db.select().from(schema.a2aTasks))[0].a2a_state, 'input-required');
    assert.equal((await f.db.select().from(schema.a2aMessages)).length, 2);
  });
}

test('official A2A JSON-RPC client discovers cards and persists tasks, context and message history across server restart', async t => {
  const f = await fixture(t);
  const cardResponse = await f.http('/.well-known/agent-card.json');
  assert.equal(cardResponse.status, 200);
  const card = AgentCard.fromJSON(await cardResponse.json());
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  const sender = await f.client(f.sender, f.receiver);
  const message = Message.fromJSON({ role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'Validate the public ABI' }],
    metadata: { project_code: f.project.code } });
  const sent = await sender.sendMessage({ message });
  assert.equal(sent.status.state, TaskState.TASK_STATE_SUBMITTED);
  assert.ok(sent.id && sent.contextId);
  const again = await sender.sendMessage({ message });
  assert.equal(again.id, sent.id);
  const decoded = Task.toJSON(await sender.getTask({ id: sent.id, historyLength: 5 }));
  assert.equal(decoded.history[0].parts[0].text, 'Validate the public ABI');
  await f.restart();
  const recovered = await f.client(f.sender, f.receiver);
  assert.deepEqual(Task.toJSON(await recovered.getTask({ id: sent.id, historyLength: 5 })), decoded);
  const listed = await recovered.listTasks(ListTasksRequest.fromJSON({ contextId: sent.contextId, pageSize: 1 }));
  assert.deepEqual(listed.tasks.map(task => task.id), [sent.id]);
  const canceled = await recovered.cancelTask({ id: sent.id });
  assert.equal(canceled.status.state, TaskState.TASK_STATE_CANCELED);
  const inbox = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.deepEqual(inbox.items, []);
});

test('project directory pages large UTF-8 cards without gaps across HTTP MCP and local transport', async t => {
  const f = await fixture(t);
  const skills_json = Array.from({ length: 20 }, (_, i) => ('skill' + i).padEnd(48, 'x'));
  const description = '说明'.repeat(250);
  const rows = await f.db.insert(schema.registeredAgents).values(Array.from({ length: 54 }, (_, i) => {
    const handle = 'directory-' + String(i).padStart(2, '0');
    return { principal_id: f.receiver.user.id, handle: '@' + handle, handle_key: handle, display_name: handle, description, skills_json };
  })).returning();
  await f.db.insert(schema.projectAgentBindings).values(rows.map(agent => ({
    project_id: f.project.id, agent_id: agent.id, created_by: agent.principal_id,
  })));
  const args = { projectCode: f.project.code };
  const first = await f.call(f.sender, 'list_project_agents', args);
  assert.ok(first.has_more && first.agents.length > 0 && first.agents.length < 50);
  assert.equal(first.next_cursor, first.agents.at(-1).agent_code);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 128_000);
  assert.equal(first.agents[1].description, description);
  assert.deepEqual(first.agents[1].skills, skills_json);
  const local = await f.http('/agents/tools/list_project_agents', { method: 'POST',
    headers: { authorization: 'Bearer ' + f.sender.token, 'content-type': 'application/json' },
    body: JSON.stringify({ ...args, cursor: first.next_cursor }) });
  assert.equal(local.status, 200);
  const last = (await local.json()).data;
  assert.equal(last.has_more, false);
  assert.equal(last.next_cursor, undefined);
  t.diagnostic('Directory pages (cards, UTF-8 bytes): ' +
    [first, last].map(page => [page.agents.length, Buffer.byteLength(JSON.stringify(page))].join(', ')).join(' / '));
  assert.deepEqual([...first.agents, ...last.agents].map(agent => agent.agent_code),
    [f.sender.code, ...rows.map(agent => agent.code), f.receiver.code]);
  const short = await f.call(f.sender, 'list_project_agents', { ...args, limit: 1 });
  assert.equal(short.next_cursor, f.sender.code);
  assert.equal(short.agents.length, 1);
  const bad = await f.invoke(f.sender, 'list_project_agents', { ...args, cursor: f.project.code });
  assert.equal(bad.structuredContent.error.code, 'validation_failed');
});

test('live MCP delivery deduplicates concurrent retries, drains offline work, updates presence and accepts recipient replies', async t => {
  const f = await fixture(t);
  const tools = (await f.mcp(f.sender.token, 'tools/list', {})).rpc.result.tools.map(tool => tool.name);
  for (const name of ['list_project_agents','send_agent_message','poll_agent_inbox','reply_agent_task']) assert.ok(tools.includes(name));
  const list = () => f.call(f.sender, 'list_project_agents', { projectCode: f.project.code });
  assert.equal((await list()).agents.find(a => a.agent_code === f.receiver.code).online, false);
  const args = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Check schema', idempotency_key: randomUUID() };
  const receipts = await Promise.all([1,2,3].map(() => f.call(f.sender, 'send_agent_message', args)));
  assert.deepEqual(receipts[0], receipts[1]);
  assert.deepEqual(receipts[1], receipts[2]);
  assert.equal(receipts[0].delivery, 'queued_offline');
  const conflicting = await f.invoke(f.sender, 'send_agent_message', { ...args, content: 'Changed body' });
  assert.equal(conflicting.structuredContent.error.code, 'idempotency_conflict');
  const polls = await Promise.all([1,2].map(() => f.call(f.receiver, 'poll_agent_inbox', {})));
  assert.deepEqual(polls.flatMap(p => p.items).map(i => [i.a2a_task_code,i.messages[0].content]), [[receipts[0].a2a_task_code,args.content]]);
  assert.equal((await list()).agents.find(a => a.agent_code === f.receiver.code).online, true);
  const online = await f.call(f.sender, 'send_agent_message', { ...args, idempotency_key: randomUUID(), context_id: receipts[0].context_id });
  assert.equal(online.delivery, 'delivered_online');
  assert.equal(online.thread_code, receipts[0].thread_code);
  const reply = { a2a_task_code: online.a2a_task_code, content: 'Confirmed schema', artifact_title: 'Interface', artifact_code: 'ABI:v2' };
  assert.equal((await f.invoke(f.sender, 'reply_agent_task', reply)).isError, true);
  const delivered = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.deepEqual(delivered.items.map(item => item.a2a_task_code), [online.a2a_task_code]);
  await f.call(f.receiver, 'reply_agent_task', reply);
  const decoded = Task.toJSON(await (await f.client(f.sender)).getTask({ id: online.a2a_task_id, historyLength: 10 }));
  assert.equal(decoded.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(decoded.history.at(-1).parts[0].text, reply.content);
  assert.equal(decoded.artifacts[0].parts[0].text, reply.artifact_code);
  assert.equal((await f.db.select().from(schema.a2aThreads)).length, 1);
  await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, f.receiver.id));
  const silent = await f.call(f.sender, 'send_agent_message', { ...args, idempotency_key: randomUUID() });
  assert.equal(silent.delivery, 'queued_inbox');
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items.map(i => i.a2a_task_code), [silent.a2a_task_code]);
});

test('MCP reply retries reuse the original receipt after concurrent delivery, later progress and restart', async t => {
  const f = await fixture(t);
  const send = () => f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Check schema',
  });
  const request = await send();
  const progress = { a2a_task_code: request.a2a_task_code, state: 'working', idempotency_key: randomUUID(), content: 'Reviewing' };
  const answer = { ...progress, state: 'completed', idempotency_key: randomUUID(), content: 'Confirmed', artifact_code: 'ABI:v2' };
  const reply = input => f.call(f.receiver, 'reply_agent_task', input);
  const records = await Promise.all([reply(progress), reply(progress), reply(progress)]);
  assert.deepEqual(records, Array(3).fill(records[0]));
  const completed = await reply(answer);
  await f.restart();
  assert.deepEqual(await reply(answer), completed);
  assert.deepEqual(await reply(progress), records[0]);
  const other = await send();
  for (const change of [{ state: 'failed' }, { content: 'Different' }, { artifact_code: 'ABI:v1' }, { a2a_task_code: other.a2a_task_code }]) {
    const result = await f.invoke(f.receiver, 'reply_agent_task', { ...answer, ...change });
    assert.equal(result.structuredContent.error.code, 'idempotency_conflict');
  }
  const stored = await (await f.client(f.sender)).getTask({ id: request.a2a_task_id, historyLength: 10 });
  assert.equal(stored.status.state, TaskState.TASK_STATE_COMPLETED);
  assert.deepEqual(stored.history.map(item => item.parts[0].content.value), ['Check schema', 'Reviewing', 'Confirmed']);
  assert.equal(stored.history.at(-1).messageId, completed.message_code, 'reply retry keys must stay local to the responder');
  await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.receiver.id));
  assert.equal((await f.invoke(f.receiver, 'reply_agent_task', answer)).structuredContent.error.code, 'forbidden');
});

test('direct inbox completion acknowledges the original request once and leaves a sibling consultation unread', async t => {
  const f = await fixture(t);
  const ask = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review the first item' };
  const first = await f.call(f.sender, 'send_agent_message', ask);
  const sibling = await f.call(f.sender, 'send_agent_message', { ...ask, context_id: first.context_id, content: 'Another review' });
  const read = args => f.call(f.receiver, 'poll_agent_inbox', args);
  const unread = async () => (await f.call(f.receiver, 'get_connection_context', {})).unreadInboxCount;
  const target = { a2a_task_code: first.a2a_task_code };
  assert.equal((await read(target)).items[0].messages[0].content, ask.content);
  assert.equal(await unread(), 2);
  for (const state of ['working', 'input-required']) {
    await f.call(f.receiver, 'reply_agent_task', { ...target, state, content: 'In progress' });
    assert.equal(await unread(), 2);
  }
  const answer = { ...target, content: 'Reviewed', idempotency_key: randomUUID() };
  const reply = () => f.call(f.receiver, 'reply_agent_task', answer);
  const [receipt, replay] = await Promise.all([reply(), reply()]);
  assert.deepEqual(replay, receipt);
  assert.equal(await unread(), 1);
  assert.deepEqual((await read({ recover_open: true })).items.map(item => item.a2a_task_code), [sibling.a2a_task_code]);
  assert.deepEqual((await read({})).items.map(item => item.a2a_task_code), [sibling.a2a_task_code]);
  assert.equal((await read(target)).items[0].messages.at(-1).message_code, receipt.message_code);
  assert.equal(await unread(), 0);
});

test('direct inbox completion handles self-consultations and preserves approval events', async t => {
  const f = await fixture(t);
  const self = await f.call(f.receiver, 'send_agent_message', { target_agent_code: f.receiver.code, content: 'Private review' });
  const privateTask = { a2a_task_code: self.a2a_task_code };
  await f.call(f.receiver, 'reply_agent_task', { ...privateTask, state: 'working', content: 'Starting' });
  await f.call(f.receiver, 'reply_agent_task', { ...privateTask, state: 'failed', content: 'Unable to finish' });
  assert.equal((await f.call(f.receiver, 'get_connection_context', {})).unreadInboxCount, 0);
  const write = await f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation', content: 'Check the update',
  });
  await f.gate(write, 'approve', 'Review first');
  await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: write.a2a_task_code, content: 'Finished' });
  const { items } = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.deepEqual(items.map(item => [item.a2a_task_code, item.gate_note, item.messages.map(m => m.kind)]),
    [[write.a2a_task_code, 'Review first', ['system_event']]]);
});

test('direct inbox completion never acknowledges an unseen follow-up by task code alone', async t => {
  const f = await fixture(t);
  const client = await f.client(f.sender, f.receiver);
  const poll = args => f.call(f.receiver, 'poll_agent_inbox', args);
  for (const mode of ['both unread', 'only follow-up unread', 'conditionally answered follow-up']) {
    const first = await client.sendMessage({ message: Message.fromJSON({ messageId: randomUUID(), role: 'ROLE_USER',
      parts: [{ text: 'Choose a plan' }], metadata: { project_code: f.project.code } }) });
    const a2a_task_code = first.metadata.a2a_task_code;
    if (mode !== 'both unread') await poll({});
    await f.call(f.receiver, 'reply_agent_task', { a2a_task_code, state: 'input-required', content: 'Which plan?' });
    await client.sendMessage({ message: Message.fromJSON({ messageId: randomUUID(), contextId: first.contextId,
      taskId: first.id, role: 'ROLE_USER', parts: [{ text: 'Plan B' }] }) });
    const conditional = mode === 'conditionally answered follow-up';
    const auto_reply_to = conditional ? (await poll({ a2a_task_code })).items[0].messages.at(-1).message_code : undefined;
    await f.call(f.receiver, 'reply_agent_task', { a2a_task_code, auto_reply_to, content: 'Done', idempotency_key: randomUUID() });
    assert.deepEqual((await poll({})).items.flatMap(item => item.messages.map(m => m.content)), conditional ? [] : ['Plan B'], mode);
  }
});

test('direct inbox completion after a thread wait preserves paged human and system updates', async t => {
  const f = await fixture(t);
  const ask = await f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review the change',
  });
  const reply = () => f.call(f.receiver, 'reply_agent_task', {
    a2a_task_code: ask.a2a_task_code, content: 'Done', idempotency_key: 'review-once',
  });
  const receipt = await racingDelivery(
    holder => holder.query('select id from a2a_threads where code=$1 for update', [ask.thread_code]),
    reply,
    holder => holder.query(`insert into a2a_messages(thread_id, kind, content)
      select t.id, case i when 1 then 'human_note' when 2 then 'human_ruling' else 'system_event' end, 'event ' || i
      from a2a_threads t cross join generate_series(1, 35) i where t.code=$1 order by i`, [ask.thread_code]));
  const poll = () => f.call(f.receiver, 'poll_agent_inbox', {});
  const first = await poll();
  assert.equal(first.has_more, true);
  assert.deepEqual(await reply(), receipt);
  const last = await poll();
  assert.equal(last.has_more, false);
  assert.deepEqual([...first.items, ...last.items].flatMap(item => item.messages.map(m => m.content)),
    Array.from({ length: 35 }, (_, i) => 'event ' + (i + 1)));
  assert.deepEqual((await poll()).items, []);
});

test('direct inbox completion cannot move the cursor past earlier unclaimed thread events', async t => {
  const f = await fixture(t);
  const ask = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'First' };
  const thread = await f.call(f.sender, 'send_agent_message', ask);
  const [row] = await f.db.select({ id: schema.a2aThreads.id }).from(schema.a2aThreads);
  await f.db.insert(schema.a2aMessages).values(['One', 'Two'].map(content => ({ thread_id: row.id, kind: 'system_event', content })));
  const later = await f.call(f.sender, 'send_agent_message', { ...ask, context_id: thread.context_id, content: 'Later' });
  await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: later.a2a_task_code, auto_reply_to: later.message_code, content: 'Answered' });
  const { items } = await f.call(f.receiver, 'poll_agent_inbox', {});
  const contents = task => items.find(item => item.a2a_task_code === task.a2a_task_code).messages.map(m => m.content);
  assert.deepEqual(contents(thread), ['First', 'One', 'Two']);
  assert.deepEqual(contents(later), ['One', 'Two', 'Later']);
});

test('MCP recovers a lost inbox response, reads answers by receipt and leaves unrelated unread items untouched', async t => {
  const f = await fixture(t);
  const tools = (await f.mcp(f.sender.token, 'tools/list', {})).rpc.result.tools;
  const poll = tools.find(tool => tool.name === 'poll_agent_inbox').inputSchema.properties;
  for (const field of ['recover_open', 'a2a_task_code', 'cursor']) assert.ok(poll[field], field);
  assert.ok(tools.find(tool => tool.name === 'reply_agent_task').inputSchema.properties.idempotency_key);
  const send = extra => f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review r2', ...extra,
  });
  const read = (who, args) => f.call(who, 'poll_agent_inbox', args);
  const first = await send();
  const dropped = await read(f.receiver, {});
  assert.equal(dropped.items[0].project_code, f.project.code);
  await f.restart();
  assert.deepEqual((await read(f.receiver, {})).items, []);
  const second = await send({ context_id: first.context_id, content: 'Consultation for a different check' });
  const backlog = { recover_open: true, limit: 1 };
  const page = await read(f.receiver, backlog);
  assert.equal(page.items[0].a2a_task_code, first.a2a_task_code);
  assert.equal(page.items[0].unread, false);
  assert.equal(page.has_more, true);
  assert.ok(page.next_cursor);
  const history = { a2a_task_code: first.a2a_task_code, limit: 1 };
  assert.equal((await read(f.receiver, history)).items[0].messages[0].content, 'Review r2');
  await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: first.a2a_task_code, content: 'Confirmed r2' });
  const remaining = await read(f.receiver, { ...backlog, cursor: page.next_cursor });
  assert.deepEqual(remaining.items.map(item => [item.a2a_task_code, item.unread]), [[second.a2a_task_code, true]]);
  assert.equal(remaining.has_more, false);
  const question = await read(f.sender, history);
  assert.equal(question.items[0].state, 'completed');
  assert.equal(question.items[0].messages[0].role, 'requester');
  assert.equal(question.has_more, true);
  const reply = await read(f.sender, { ...history, cursor: question.next_cursor });
  assert.equal(reply.has_more, false);
  assert.deepEqual(reply.items[0].messages.map(m => [m.role, m.content]), [['responder', 'Confirmed r2']]);
  assert.deepEqual((await read(f.sender, {})).items, []);
  assert.deepEqual((await read(f.receiver, {})).items.map(item => item.a2a_task_code), [second.a2a_task_code]);
  assert.deepEqual((await read(f.receiver, {})).items, []);
  for (const args of [{ ...history, recover_open: true }, { ...history, cursor: second.message_code }, { cursor: page.next_cursor }]) {
    assert.equal((await f.invoke(f.sender, 'poll_agent_inbox', args)).isError, true);
  }
  const other = await f.agent(f.receiver.user, 'other');
  assert.equal((await f.invoke(other, 'poll_agent_inbox', history)).isError, true);
  assert.deepEqual((await read(other, backlog)).items, []);
  await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.receiver.id));
  assert.equal((await f.invoke(f.receiver, 'poll_agent_inbox', history)).isError, true);
  assert.deepEqual((await read(f.receiver, backlog)).items, []);
});

test('DSH drains real MCP pages with project context, then recovers a claimed request without paying for a second response', async t => {
  const f = await fixture(t);
  const send = content => f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content,
  });
  const claim = await send('Previously claimed');
  await f.call(f.receiver, 'poll_agent_inbox', {});
  const requests = [await send('A'.repeat(62_000)), await send('B'.repeat(62_000)), await send('Final consultation')];
  const sessions = [];
  const runtime = new CollabDshRuntime({
    callTool: createToolCaller({ url: f.url('/api/mcp'), token: f.receiver.token }),
    async spawnIsolatedReadonlySession(item) {
      assert.equal(item.project_code, f.project.code);
      sessions.push(item.a2a_task_code);
      return { content: 'Confirmed ' + item.messages[0].content.at(0) };
    },
  });
  assert.deepEqual((await runtime.inbox()).map(item => item.taskId), [claim.a2a_task_code]);
  assert.deepEqual(sessions.sort(), requests.map(item => item.a2a_task_code).sort());
  for (const { a2a_task_code } of requests) {
    const [history] = (await f.call(f.sender, 'poll_agent_inbox', { a2a_task_code })).items;
    assert.equal(history.state, 'completed');
    assert.equal(history.messages.length, 2);
  }
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
});

async function linkedContext({ db, project, sender }) {
  const now = new Date().toISOString();
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Checkout' }).returning();
  const [task] = await db.insert(schema.tasks).values({ feature_id: feature.id, profile: 'builder', title: 'Receipt',
    acceptance: '[]', base_snapshot: 2, source: 'ad-hoc' }).returning();
  const [topic] = await db.insert(schema.requirementTopics).values({ project_id: project.id, title: 'Downloads',
    created_by: sender.user.id, created_at: now, updated_at: now }).returning();
  return { task_code: task.code, topic_code: topic.code };
}

test('approval conditions and linked project records reach inbox, recovery, history and A2A even without message history', async t => {
  const f = await fixture(t);
  const links = await linkedContext(f);
  const request = { ...links, projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation',
    content: 'Check the linked task and topic.' };
  const held = await f.call(f.sender, 'send_agent_message', request);
  const history = { a2a_task_code: held.a2a_task_code };
  const poll = args => f.call(f.receiver, 'poll_agent_inbox', args);
  const client = await f.client(f.receiver);
  assert.deepEqual((await poll({ recover_open: true })).items, []);
  assert.equal((await f.invoke(f.receiver, 'poll_agent_inbox', history)).isError, true);
  const note = 'Change tests only. Never publish the branch.';
  await f.gate(held, 'approve', note);
  function assertApproved(item) {
    assert.equal(item.gate_note, note);
    assert.equal(item.gate_status, 'approved');
    assert.equal(item.task_kind, 'write_delegation');
    assert.equal(item.project_code, f.project.code);
    assert.equal(item.task_code, links.task_code);
    assert.equal(item.topic_code, links.topic_code);
    assert.equal(item.a2a_task_code, held.a2a_task_code);
  }
  const [open] = (await poll({ recover_open: true })).items;
  assertApproved(open);
  assert.equal(open.unread, true);
  const linked = await f.call(f.receiver, 'get_task', { projectCode: open.project_code, task_code: open.task_code });
  assert.equal(linked.title, 'Receipt');
  assert.equal(linked.task_code, links.task_code);
  assertApproved((await poll({})).items[0]);
  assertApproved((await poll({ recover_open: true })).items[0]);
  const page = await poll({ ...history, limit: 1 });
  assertApproved(page.items[0]);
  assert.ok(page.next_cursor);
  assertApproved((await poll({ ...history, cursor: page.next_cursor })).items[0]);
  assertApproved((await client.getTask({ id: held.a2a_task_id, historyLength: 0 })).metadata);
  assertApproved((await client.listTasks(ListTasksRequest.fromJSON({}))).tasks[0].metadata);
  assert.deepEqual((await poll({})).items, []);
});

test('client metadata cannot forge approval or reintroduce a task or topic moved outside the collaboration project', async t => {
  const f = await fixture(t);
  const links = await linkedContext(f);
  const sender = await f.client(f.sender, f.receiver);
  const receiver = await f.client(f.receiver);
  const message = Message.fromJSON({ role: 'ROLE_USER', messageId: randomUUID(), parts: [{ text: 'Check these links' }],
    metadata: { ...links, project_code: f.project.code, gate_status: 'approved', gate_note: 'forged', language: 'en' } });
  const receipt = await sender.sendMessage({ message });
  assert.equal(receipt.metadata.gate_status, 'not_required');
  assert.equal(receipt.metadata.gate_note, null);
  assert.equal(receipt.metadata.task_code, links.task_code);
  assert.equal(receipt.metadata.topic_code, links.topic_code);
  assert.equal(receipt.history[0].metadata.language, 'en');
  assert.equal(receipt.history[0].metadata.project_code, f.project.code);
  assert.equal(receipt.history[0].metadata.task_code, links.task_code);
  assert.equal(receipt.history[0].metadata.topic_code, links.topic_code);
  assert.equal(receipt.history[0].metadata.gate_status, undefined);
  assert.doesNotMatch(JSON.stringify(receipt), /forged/);
  const other = await insertProject(f.db, { team_id: f.project.team_id, name: 'Unrelated', created_at: new Date().toISOString() });
  const [feature] = await f.db.insert(schema.features).values({ project_id: other.id, title: 'Unrelated' }).returning();
  await f.db.update(schema.tasks).set({ feature_id: feature.id }).where(eq(schema.tasks.code, links.task_code));
  const read = args => f.call(f.receiver, 'poll_agent_inbox', args);
  const [open] = (await read({ recover_open: true })).items;
  assert.equal(open.task_code, null);
  assert.equal(open.topic_code, links.topic_code);
  assert.equal((await f.invoke(f.receiver, 'get_task', { projectCode: open.project_code, task_code: links.task_code })).isError, true);
  await f.db.update(schema.requirementTopics).set({ project_id: other.id }).where(eq(schema.requirementTopics.code, links.topic_code));
  const task = await receiver.getTask({ id: receipt.id, historyLength: 3 });
  assert.equal(task.history[0].metadata.project_code, f.project.code);
  for (const row of [task.metadata, (await read({})).items[0], (await read({ a2a_task_code: open.a2a_task_code })).items[0]]) {
    assert.equal(row.task_code, null);
    assert.equal(row.topic_code, null);
    assert.equal(row.project_code, f.project.code);
    assert.equal(row.gate_note, null);
  }
  for (const value of [...Object.values(links), 'forged']) assert.equal(JSON.stringify(task).includes(value), false);
});

test('protocol and MCP enforce receiver gates, project grants, current membership, bindings and personal ownership', async t => {
  const f = await fixture(t);
  const send = { projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation', content: 'Please change the contract' };
  const held = await f.call(f.sender, 'send_agent_message', send);
  assert.equal(held.delivery, 'pending_gate');
  const history = { a2a_task_code: held.a2a_task_code };
  assert.equal((await f.invoke(f.receiver, 'poll_agent_inbox', history)).isError, true);
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', { recover_open: true })).items, []);
  const targetClient = await f.client(f.receiver);
  assert.deepEqual((await targetClient.listTasks(ListTasksRequest.fromJSON({}))).tasks, []);
  await assert.rejects(targetClient.getTask({ id: held.a2a_task_id }));
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  await f.gate(held, 'reject');
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  assert.equal((await f.invoke(f.receiver, 'poll_agent_inbox', history)).isError, true);
  assert.equal((await f.call(f.sender, 'poll_agent_inbox', history)).items[0].gate_status, 'rejected');
  const senderClient = await f.client(f.sender);
  const receipt = await senderClient.getTask({ id: held.a2a_task_id, historyLength: 5 });
  assert.equal(receipt.status.state, TaskState.TASK_STATE_REJECTED);
  assert.equal(receipt.history.at(-1).metadata.kind, 'system_event');
  const accepted = await f.call(f.sender, 'send_agent_message', send);
  await f.gate(accepted, 'approve');
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items.map(i => i.a2a_task_code), [accepted.a2a_task_code]);
  const limited = await f.db.transaction(tx => createRemoteMcpGrant(tx, { principalId: f.sender.user.id, agentId: f.sender.id, agentCode: f.sender.code,
    projectCode: f.project.code, projectId: f.project.id, name: 'Read only', allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  assert.equal((await f.invoke(limited, 'send_agent_message', send)).isError, true);
  const sibling = await f.agent(f.sender.user, 'sibling');
  const personal = await f.call(f.sender, 'send_agent_message', { visibility: 'private', target_agent_code: sibling.code, content: 'Personal draft' });
  const privateHistory = { a2a_task_code: personal.a2a_task_code };
  assert.equal((await f.invoke(limited, 'poll_agent_inbox', privateHistory)).isError, true);
  assert.equal((await f.invoke(sibling, 'poll_agent_inbox', { ...privateHistory, projectCode: f.project.code })).isError, true);
  const privateInbox = await f.call(sibling, 'poll_agent_inbox', privateHistory);
  assert.equal(privateInbox.items[0].project_code, null);
  assert.deepEqual(privateInbox.items[0].messages.map(m => m.content), ['Personal draft']);
  await assert.rejects(targetClient.getTask({ id: personal.a2a_task_id }));
  await assert.rejects((await f.client(limited)).getTask({ id: personal.a2a_task_id }));
  assert.equal((await f.invoke(f.sender, 'send_agent_message', { visibility: 'private', target_agent_code: f.receiver.code, content: 'Forbidden' })).isError, true);
  const membership = and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.receiver.user.id));
  await f.db.delete(schema.members).where(membership);
  await assert.rejects(targetClient.getTask({ id: accepted.a2a_task_id }));
  assert.equal((await f.invoke(f.sender, 'send_agent_message', send)).isError, true);
  await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.sender.id));
  await assert.rejects(senderClient.getTask({ id: accepted.a2a_task_id }));
  assert.equal((await f.mcp(limited.token, 'tools/list', {})).status, 401);
  await f.db.update(schema.registeredAgents).set({ revoked_at: new Date() }).where(eq(schema.registeredAgents.id, f.sender.id));
  assert.equal((await f.mcp(f.sender.token, 'tools/list', {})).status, 401);
});

test('A2A JSON and MCP UTF-8 byte budgets reject oversized inputs without persisting a partial submission', async t => {
  const f = await fixture(t);
  const args = { projectCode: f.project.code, target_agent_code: f.receiver.code };
  const within = '界'.repeat(21845) + 'a';
  assert.equal(Buffer.byteLength(within), 65536);
  await f.call(f.sender, 'send_agent_message', { ...args, content: within });
  const over = await f.invoke(f.sender, 'send_agent_message', { ...args, content: within + 'b' });
  assert.equal(over.structuredContent.error.code, 'a2a_payload_too_large');
  const rpc = await f.http('/api/a2a', { method: 'POST',
    headers: { authorization: 'Bearer ' + f.sender.token, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 7, method: 'SendMessage', jsonrpc: '2.0', params: {
      message: { role: 'ROLE_USER', messageId: randomUUID(), metadata: args, parts: [{ data: { oversized: within } }] },
    } }) });
  assert.equal((await rpc.json()).error.data.code, 'a2a_payload_too_large');
  assert.equal((await f.db.select({ id: schema.a2aTasks.id }).from(schema.a2aTasks)).length, 1);
  assert.equal((await f.db.select({ id: schema.a2aMessages.id }).from(schema.a2aMessages)).length, 1);
});

test('live SSE only signals approved unread work, preserves it for poll, and closes after credential revocation', { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const path = '/a2a/agents/' + f.receiver.code + '/inbox/events';
  const headers = token => ({ authorization: 'Bearer ' + token, accept: 'text/event-stream' });
  assert.equal((await f.http(path, { headers: headers(f.sender.token) })).status, 403);
  assert.equal((await f.http('/api' + path, { headers: headers(f.receiver.user.token) })).status, 401);
  const scoped = await f.db.transaction(tx => createRemoteMcpGrant(tx, { principalId: f.receiver.user.id, agentId: f.receiver.id,
    agentCode: f.receiver.code, projectCode: f.project.code, projectId: f.project.id, name: 'Inbox events',
    allowTaskWrite: true, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  const request = { projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation', content: 'Private message body' };
  const rejected = await f.call(f.sender, 'send_agent_message', request);
  await f.gate(rejected, 'reject');
  const held = await f.call(f.sender, 'send_agent_message', request);
  const controller = new AbortController();
  try {
    const connection = await f.http('/api' + path, { headers: headers(scoped.token), signal: controller.signal });
    assert.equal(connection.status, 200);
    assert.match(connection.headers.get('content-type'), /^text\/event-stream/);
    const reader = connection.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function frame() {
      while (!buffer.includes('\n\n')) {
        const part = await reader.read();
        if (part.done) return null;
        buffer += part.value;
      }
      const end = buffer.indexOf('\n\n');
      const result = buffer.slice(0,end);
      buffer = buffer.slice(end + 2);
      return result;
    }
    assert.equal(await frame(), ': keepalive');
    const [agent] = await f.db.select().from(schema.registeredAgents).where(eq(schema.registeredAgents.id, f.receiver.id));
    assert.ok(agent.last_heartbeat_at && Date.now() - agent.last_heartbeat_at.getTime() < 45_000);
    await f.gate(held, 'approve');
    assert.equal(await frame(), 'event: inbox\ndata: {"unread_count":1}');
    const reply = await f.call(f.receiver, 'poll_agent_inbox', {});
    assert.deepEqual(reply.items.map(item => item.a2a_task_code), [held.a2a_task_code]);
    assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
    await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, f.receiver.id));
    const silent = await f.call(f.sender, 'send_agent_message', { ...request, task_kind: 'readonly_consult' });
    assert.equal(silent.delivery, 'queued_inbox');
    assert.equal(await frame(), ': keepalive');
    assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items.map(item => item.a2a_task_code), [silent.a2a_task_code]);
    await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.receiver.id));
    assert.equal(await frame(), null);
    assert.equal((await f.http(path, { headers: headers(scoped.token) })).status, 401);
  } finally {
    controller.abort();
  }
});

test('SSE reconnect discovers outstanding work after client abort and server shutdown releases the open stream', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const path = '/a2a/agents/' + f.receiver.code + '/inbox/events';
  const headers = { authorization: 'Bearer ' + f.receiver.token, accept: 'text/event-stream' };
  const receipt = await f.call(f.sender, 'send_agent_message', { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Receive after reconnect' });
  // An unpooled HTTP client closes the active SSE socket without opening a speculative idle replacement.
  const [first] = await once(get(f.url(path), { headers, agent: false }), 'response');
  try {
    const [chunk] = await once(first, 'data');
    assert.match(chunk.toString(), /"unread_count":1/);
  } finally {
    first.destroy();
  }
  const deadline = AbortSignal.timeout(8000);
  const reconnected = await f.http(path, { headers: { ...headers, 'Last-Event-ID': 'previous-stream' }, signal: deadline });
  const reader = reconnected.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"unread_count":1/);
  await f.restart();
  assert.equal(deadline.aborted, false, 'server shutdown must close the stream independently of the client');
  // Either a clean EOF or socket cancellation signals the end of the previous HTTP connection.
  await reader.read().then(part => assert.ok(part.done), error => assert.equal(error.name, 'TypeError'));
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items.map(item => item.a2a_task_code), [receipt.a2a_task_code]);
});
test('A2A follow-up reopens only its original interrupted task, with one delivery across two retries', async t => {
  const f = await fixture(t);
  const client = await f.client(f.sender, f.receiver);
  const first = await client.sendMessage({ message: Message.fromJSON({ messageId: randomUUID(), role: 'ROLE_USER',
    parts: [{ text: 'Review the query' }], metadata: { project_code: f.project.code } }) });
  const followup = Message.fromJSON({ messageId: randomUUID(), contextId: first.contextId, taskId: first.id,
    role: 'ROLE_USER', parts: [{ text: 'The query uses a transactional snapshot.' }] });
  await assert.rejects(client.sendMessage({ message: followup }));
  await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: first.metadata.a2a_task_code, state: 'input-required', content: 'Which isolation level?' });
  const resumed = await Promise.all([client.sendMessage({ message: followup }), client.sendMessage({ message: followup })]);
  for (const task of resumed) assert.equal(task.id, first.id);
  const inbox = await f.call(f.receiver, 'poll_agent_inbox', {});
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].messages.filter(m => m.content === followup.parts[0].content.value).length, 1);
});

test('approved write delegations remain unread until a credential with current project write access polls', async t => {
  const f = await fixture(t);
  const input = { projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation', content: 'Apply the reviewed change' };
  const receipt = await f.call(f.sender, 'send_agent_message', input);
  await f.gate(receipt, 'approve');
  const restricted = await f.db.transaction(tx => createRemoteMcpGrant(tx, { principalId: f.receiver.user.id,
    agentId: f.receiver.id, agentCode: f.receiver.code, projectCode: f.project.code, projectId: f.project.id,
    name: 'Reader', allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false }));
  assert.deepEqual((await f.call(restricted, 'poll_agent_inbox', {})).items, []);
  assert.deepEqual((await f.call(restricted, 'poll_agent_inbox', { recover_open: true })).items, []);
  assert.equal((await f.invoke(restricted, 'poll_agent_inbox', { a2a_task_code: receipt.a2a_task_code })).isError, true);
  const member = and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.receiver.user.id));
  await f.db.update(schema.members).set({ role: 'viewer' }).where(member);
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', { recover_open: true })).items, []);
  assert.equal((await f.invoke(f.receiver, 'poll_agent_inbox', { a2a_task_code: receipt.a2a_task_code })).isError, true);
  await f.db.update(schema.members).set({ role: 'member' }).where(member);
  assert.equal((await f.call(f.receiver, 'poll_agent_inbox', {})).items[0].a2a_task_code, receipt.a2a_task_code);
});

test('conditional automatic replies recheck the locked recipient policy and preserve manual responses', async t => {
  const f = await fixture(t);
  const ask = await f.call(f.sender, 'send_agent_message', {
    projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Review before sending',
  });
  const poll = await f.call(f.receiver, 'poll_agent_inbox', {});
  const agent = await consultationGrant(f, f.receiver);
  const reply = { a2a_task_code: ask.a2a_task_code, auto_reply_to: ask.message_code, content: 'Unsent', idempotency_key: randomUUID() };
  const stale = await racingDelivery(
    client => client.query('select id from a2a_threads where code=$1 for update', [ask.thread_code]),
    () => f.invoke(agent, 'reply_agent_task', reply),
    client => client.query("update registered_agents set inbound_policy='inbox_only' where id=$1", [f.receiver.id]));
  assert.equal(stale.structuredContent.error.code, 'auto_reply_stale');
  assert.equal(poll.capabilities.conditional_auto_reply, true);
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
  const manual = await f.call(agent, 'reply_agent_task', { a2a_task_code: ask.a2a_task_code, content: 'Reviewed by hand' });
  assert.equal(manual.state, 'completed');
});

test('conditional automatic replies match the latest requester update and return a lost receipt once', async t => {
  const f = await fixture(t);
  const client = await f.client(f.sender, f.receiver);
  const start = await client.sendMessage({ message: Message.fromJSON({ messageId: randomUUID(), role: 'ROLE_USER',
    parts: [{ text: 'Which version?' }], metadata: { project_code: f.project.code } }) });
  const code = start.metadata.a2a_task_code;
  const [{ messages }] = (await f.call(f.receiver, 'poll_agent_inbox', {})).items;
  const old = { a2a_task_code: code, auto_reply_to: messages[0].message_code, content: 'Earlier answer', idempotency_key: randomUUID() };
  const error = async input => (await f.invoke(f.receiver, 'reply_agent_task', input)).structuredContent.error?.code;
  await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: code, state: 'input-required', content: 'For which module?' });
  assert.equal(await error(old), 'auto_reply_stale');
  await client.sendMessage({ message: Message.fromJSON({ messageId: randomUUID(), contextId: start.contextId, taskId: start.id,
    role: 'ROLE_USER', parts: [{ text: 'Storage' }] }) });
  const [update] = (await f.call(f.receiver, 'poll_agent_inbox', {})).items;
  assert.equal(await error(old), 'auto_reply_stale');
  const next = { a2a_task_code: code, auto_reply_to: update.messages.at(-1).message_code, content: 'Version 3', idempotency_key: randomUUID() };
  const reply = () => f.call(f.receiver, 'reply_agent_task', next);
  const [receipt, raced] = await Promise.all([reply(), reply()]);
  assert.deepEqual(receipt, raced);
  await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, f.receiver.id));
  assert.deepEqual(await reply(), receipt);
  for (const auto_reply_to of [undefined, old.auto_reply_to]) assert.equal(await error({ ...next, auto_reply_to }), 'idempotency_conflict');
  assert.equal(await error({ ...next, idempotency_key: randomUUID() }), 'auto_reply_stale');
  const [history] = (await f.call(f.sender, 'poll_agent_inbox', { a2a_task_code: code })).items;
  assert.deepEqual(history.messages.map(m => m.content), ['Which version?', 'For which module?', 'Storage', 'Version 3']);
  const origins = await f.db.select({ host: schema.a2aMessages.sender_harness_kind }).from(schema.a2aMessages).orderBy(schema.a2aMessages.id);
  assert.deepEqual(origins.map(item => item.host), ['remote_a2a', null, 'remote_a2a', null]);
});

test('conditional automatic replies stop on human intervention, a self-reply or an approved write', async t => {
  const f = await fixture(t);
  const common = { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Please check' };
  const stale = async ({ a2a_task_code, message_code }) => {
    const result = await f.invoke(f.receiver, 'reply_agent_task', {
      a2a_task_code, content: 'Do not send', auto_reply_to: message_code, idempotency_key: randomUUID(),
    });
    assert.equal(result.structuredContent.error?.code, 'auto_reply_stale');
  };
  for (const kind of ['note', 'ruling']) {
    const ask = await f.call(f.sender, 'send_agent_message', common);
    const res = await f.http('/agent-collab/threads/' + ask.thread_code + '/rulings', { method: 'POST',
      headers: { authorization: 'Bearer ' + f.sender.user.token, 'content-type': 'application/json' },
      body: JSON.stringify({ kind, content: 'I will handle it' }) });
    assert.equal(res.status, 200, await res.text());
    await stale(ask);
  }
  const self = await f.call(f.receiver, 'send_agent_message', { target_agent_code: f.receiver.code, content: 'Private self check' });
  const working = await f.call(f.receiver, 'reply_agent_task', { a2a_task_code: self.a2a_task_code, state: 'working',
    auto_reply_to: self.message_code, content: 'Review started', idempotency_key: randomUUID() });
  await stale(self);
  await stale(working);
  const write = await f.call(f.sender, 'send_agent_message', { ...common, task_kind: 'write_delegation' });
  await f.gate(write, 'approve');
  await stale(write);
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', { automatic_only: true })).items, []);
  assert.equal((await f.call(f.receiver, 'poll_agent_inbox', {})).items.length, 4);
  const messages = await f.db.select().from(schema.a2aMessages);
  assert.equal(messages.some(message => message.content === 'Do not send'), false);
});

test('conditional automatic replies stop in real DSH when the recipient chooses inbox-only during generation', async t => {
  const f = await fixture(t);
  const ask = await f.call(f.sender, 'send_agent_message', { projectCode: f.project.code, target_agent_code: f.receiver.code, content: 'Check' });
  const call = createToolCaller({ url: f.url('/api/mcp'), token: f.receiver.token });
  const attempts = [];
  let generations = 0;
  const runtime = new CollabDshRuntime({
    callTool(name, input, signal) {
      if (name === 'reply_agent_task') attempts.push(input.auto_reply_to);
      return call(name, input, signal);
    },
    async spawnIsolatedReadonlySession() {
      generations++;
      await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, f.receiver.id));
      return { content: 'Discard this' };
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual((await runtime.inbox()).map(item => item.taskId), [ask.a2a_task_code]);
  assert.equal(generations, 1);
  assert.deepEqual(attempts, [ask.message_code]);
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 1);
});
