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
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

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
  async function mcp(token, method, params) {
    const res = await fetch(address + '/api/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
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
  async function gate(receipt, decision) {
    const result = await http('/agent-collab/messages/' + receipt.message_code + '/gate', { method: 'POST',
      headers: { authorization: 'Bearer ' + receiver.user.token, 'content-type': 'application/json' }, body: JSON.stringify({ decision }) });
    assert.equal(result.status, 200, await result.text());
  }
  return { db, project, sender, receiver, agent, mcp, invoke, call, client, gate, http, url, restart };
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

test('protocol and MCP enforce receiver gates, project grants, current membership, bindings and personal ownership', async t => {
  const f = await fixture(t);
  const send = { projectCode: f.project.code, target_agent_code: f.receiver.code, task_kind: 'write_delegation', content: 'Please change the contract' };
  const held = await f.call(f.sender, 'send_agent_message', send);
  assert.equal(held.delivery, 'pending_gate');
  const targetClient = await f.client(f.receiver);
  assert.deepEqual((await targetClient.listTasks(ListTasksRequest.fromJSON({}))).tasks, []);
  await assert.rejects(targetClient.getTask({ id: held.a2a_task_id }));
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  await f.gate(held, 'reject');
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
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
  const member = and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.receiver.user.id));
  await f.db.update(schema.members).set({ role: 'viewer' }).where(member);
  assert.deepEqual((await f.call(f.receiver, 'poll_agent_inbox', {})).items, []);
  await f.db.update(schema.members).set({ role: 'member' }).where(member);
  assert.equal((await f.call(f.receiver, 'poll_agent_inbox', {})).items[0].a2a_task_code, receipt.a2a_task_code);
});
