import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ListTasksRequest, Task } from '@a2a-js/sdk';
import { schema } from '@team-synergy/persistence';
import { continueAgentTask, pollAgentInbox, replyAgentTask, sendAgentMessage } from '../dist/a2a-messaging.js';
import { PgAgentTaskStore } from '../dist/a2a-task-store.js';
import { openTestDb, closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser } from './test-db.mjs';

async function fixture(t) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'Inbox', created_at });
  const project = await insertProject(db, { name: 'Messages', team_id: team.id, member_policy: 'private', created_at });
  async function actor(name, existing) {
    const user = existing ?? await insertUser(db, { account: name, display_name: name, created_at });
    if (!existing) await insertProjectMember(db, { project_id: project.id, principal_id: user.id, display_name: name, role: 'member', created_at });
    const [agent] = await db.insert(schema.registeredAgents).values({ handle: name, handle_key: name,
      display_name: name, principal_id: user.id }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: user.id });
    const grant = { connectionCode: agent.code, principalCode: user.code, projectCode: null, agentCode: agent.code,
      credentialKind: 'inbound', allowTaskWrite: true, allowPersonalMemory: false, allowPersonalPlugins: false };
    return { user, agent, grant };
  }
  const sender = await actor('sender'), recipient = await actor('recipient');
  const send = (extra = {}, parts) => sendAgentMessage(db, sender.grant, { projectCode: project.code, target_agent_code: recipient.agent.code,
    task_kind: 'readonly_consult', citations: [], content: 'Check these facts', ...extra }, parts);
  const poll = () => pollAgentInbox(db, recipient.grant, { limit: 10 });
  const taskByCode = async code => (await db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.code, code)))[0];
  return { db, created_at, project, sender, recipient, actor, send, poll, taskByCode };
}

test('open inbox and A2A summaries recover linked tasks without one lookup per consultation', async t => {
  const f = await fixture(t);
  const [feature] = await f.db.insert(schema.features).values({ project_id: f.project.id, title: 'Export' }).returning();
  let queries = 0;
  const traced = drizzle(f.db.$client, { schema, logger: { logQuery() { queries++; } } });
  const api = new PgAgentTaskStore(traced, f.recipient.grant);
  const links = new Map();
  async function measure(size) {
    while (links.size < size) {
      const [task] = await f.db.insert(schema.tasks).values({ feature_id: feature.id, profile: 'builder', title: 'Export',
        acceptance: '[]', source: 'ad-hoc', base_snapshot: 0 }).returning();
      const receipt = await f.send({ task_code: task.code });
      links.set(receipt.a2a_task_code, task.code);
    }
    queries = 0;
    const recovered = await pollAgentInbox(traced, f.recipient.grant, { limit: size, recover_open: true });
    const inbox = queries;
    queries = 0;
    const listed = await api.list(ListTasksRequest.fromJSON({ pageSize: size, historyLength: 0 }));
    for (const items of [recovered.items, listed.tasks.map(task => task.metadata)]) {
      assert.equal(items.length, links.size);
      for (const item of items) assert.equal(item.task_code, links.get(item.a2a_task_code));
    }
    assert.ok(inbox && queries);
    return { inbox, list: queries };
  }
  const one = await measure(1), many = await measure(12);
  t.diagnostic(JSON.stringify({ one, many }));
  assert.deepEqual(many, one);
});

test('recovery splits long human conditions across pages without clipping a note or skipping a task', async t => {
  const f = await fixture(t);
  const seed = await f.send({ task_kind: 'write_delegation', title: '审'.repeat(160) });
  const pending = await f.taskByCode(seed.a2a_task_code);
  const note = '仅改测试。'.repeat(100);
  await f.db.update(schema.a2aThreads).set({ a2a_context_id: '项'.repeat(160) }).where(eq(schema.a2aThreads.id, pending.thread_id));
  const inserted = await f.db.insert(schema.a2aTasks).values(Array.from({ length: 50 }, () => ({
    thread_id: pending.thread_id, a2a_task_id: randomUUID(), task_kind: 'write_delegation',
    requester_principal_id: f.sender.user.id, requester_agent_id: f.sender.agent.id,
    target_agent_id: f.recipient.agent.id, target_principal_id: f.recipient.user.id, gate_status: 'approved', gate_note: note,
  }))).returning({ code: schema.a2aTasks.code });
  const read = cursor => pollAgentInbox(f.db, f.recipient.grant, { recover_open: true, limit: 50, cursor });
  const first = await read();
  assert.equal(first.has_more, true);
  assert.equal(first.next_cursor, first.items.at(-1).a2a_task_code);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 120_000);
  const next = await read(first.next_cursor);
  assert.equal(next.has_more, false);
  const items = [...first.items, ...next.items];
  assert.deepEqual(items.map(item => item.a2a_task_code), inserted.map(row => row.code));
  assert.ok(items.every(item => item.unread && item.gate_note === note));
});

test('poll drains complete messages across bounded pages without losing concurrent human notes or redelivering own replies', async t => {
  const f = await fixture(t);
  const receipt = await f.send();
  const task = await f.taskByCode(receipt.a2a_task_code);
  assert.equal((await f.poll()).items[0].messages[0].content, 'Check these facts');
  const notes = Array.from({ length: 112 }, (_, i) => 'Note ' + i);
  await f.db.transaction(async tx => {
    await tx.insert(schema.a2aMessages).values(notes.map(content => ({ thread_id: task.thread_id, kind: 'human_note', content })));
    await tx.update(schema.a2aTasks).set({ unread_by_target: true }).where(eq(schema.a2aTasks.id, task.id));
  });
  await replyAgentTask(f.db, f.recipient.grant, { a2a_task_code: task.code, citations: [], state: 'completed', content: 'My reply' });
  const received = [];
  for (let i = 0; i < 10; i++) {
    const batch = await f.poll();
    received.push(...batch.items.flatMap(item => item.messages.map(m => m.content)));
    if (!batch.has_more) break;
  }
  assert.deepEqual(received, notes);
  assert.deepEqual((await f.poll()).items, []);
  const [lastNote] = await f.db.select().from(schema.a2aMessages).where(eq(schema.a2aMessages.content, notes.at(-1)));
  assert.equal((await f.taskByCode(task.code)).inbox_cursor_id, lastNote.id);
});

test('a new consultation in the same context does not hide an outstanding request for human input', async t => {
  const f = await fixture(t);
  const receipt = await f.send();
  await f.poll();
  await replyAgentTask(f.db, f.recipient.grant, { a2a_task_code: receipt.a2a_task_code, citations: [],
    state: 'input-required', content: 'Which revision?' });
  const status = async () => (await f.db.select().from(schema.a2aThreads).where(eq(schema.a2aThreads.code, receipt.thread_code)))[0].status;
  assert.equal(await status(), 'awaiting_ruling');
  const second = await f.send({ context_id: receipt.context_id, content: 'Cross-check the test plan' });
  assert.equal(second.thread_code, receipt.thread_code);
  assert.equal(await status(), 'awaiting_ruling');
});

test('poll returns an oversized indivisible message intact and rechecks current project citation visibility', async t => {
  const f = await fixture(t);
  const content = 'X'.repeat(62_000), artifact_code = 'Y'.repeat(62_000);
  const parts = [{ text: 'P'.repeat(62_000) }];
  const large = await f.send({ content, artifact_code }, parts);
  const [doc] = await f.db.insert(schema.projectDocuments).values({ kind: 'doc', project_id: f.project.id, title: 'Rule',
    content: 'Visible quotation', created_by: f.sender.user.id, updated_by: f.sender.user.id,
    created_at: f.created_at, updated_at: f.created_at }).returning();
  const [revision] = await f.db.insert(schema.projectDocumentRevisions).values({ document_id: doc.id, revision: 1, title: doc.title,
    content: doc.content, change_summary: 'Initial', created_by: f.sender.user.id, created_at: f.created_at }).returning();
  const citations = [{ source_citation: revision.code, label: doc.title, excerpt: doc.content }];
  const small = await f.send({ content: 'Small message', citations });
  await f.db.update(schema.projectDocuments).set({ status: 'archived' }).where(eq(schema.projectDocuments.id, doc.id));
  const first = await f.poll();
  assert.equal(first.has_more, true);
  assert.equal(first.items.length, 1);
  const [big] = first.items[0].messages;
  assert.equal(big.content, content);
  assert.equal(big.artifact_code, artifact_code);
  assert.deepEqual(big.parts, parts);
  const second = await f.poll();
  assert.equal(second.items[0].messages[0].content, 'Small message');
  assert.deepEqual(second.items[0].messages[0].citations, []);
  assert.deepEqual((await f.poll()).items, []);
  const history = (receipt, cursor) => pollAgentInbox(f.db, f.sender.grant, { limit: 10, a2a_task_code: receipt.a2a_task_code, cursor });
  assert.deepEqual((await history(small)).items[0].messages[0].citations, []);
  await replyAgentTask(f.db, f.recipient.grant, { a2a_task_code: large.a2a_task_code, citations: [], state: 'completed', content: 'Done' });
  const firstPage = await history(large);
  assert.equal(firstPage.items[0].messages[0].content, content);
  assert.equal(firstPage.items[0].messages.length, 1);
  assert.equal(firstPage.has_more, true);
  assert.deepEqual((await history(large, firstPage.next_cursor)).items[0].messages.map(m => m.content), ['Done']);
});

// Wait for the actual database lock, without relying on the relative speed of the clients.
async function waitForBlockedStatement(blocker) {
  const deadline = AbortSignal.timeout(5000);
  while (!(await blocker.query("select 1 from pg_locks where locktype='transactionid' and transactionid=pg_current_xact_id()::xid and not granted")).rowCount) {
    await delay(10, undefined, { signal: deadline });
  }
}

test('an inbox poll waiting on a heartbeat honors the new policy and leaves revoked tasks unread', async t => {
  const f = await fixture(t);
  const { a2a_task_code } = await f.send();
  const blocker = await f.db.$client.connect();
  try {
    await blocker.query('begin');
    await blocker.query("update registered_agents set inbound_policy='inbox_only' where id=$1", [f.recipient.agent.id]);
    const pending = f.poll().then(value => value, error => error);
    await waitForBlockedStatement(blocker);
    await blocker.query('update project_agent_bindings set enabled=false where agent_id=$1', [f.recipient.agent.id]);
    await blocker.query('commit');
    const result = await pending;
    assert.deepEqual(result.items, []);
    assert.equal(result.inbound_policy, 'inbox_only');
    assert.equal((await f.taskByCode(a2a_task_code)).unread_by_target, true);
    await blocker.query('update project_agent_bindings set enabled=true where agent_id=$1', [f.recipient.agent.id]);
    assert.deepEqual((await f.poll()).items.map(item => item.a2a_task_code), [a2a_task_code]);
    assert.deepEqual((await f.poll()).items, []);
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
});

test('a reply blocked by a thread lock rechecks the recipient binding before writing', async t => {
  const f = await fixture(t);
  const { thread_code, a2a_task_code } = await f.send();
  const blocker = await f.db.$client.connect();
  try {
    await blocker.query('begin');
    await blocker.query('select id from a2a_threads where code=$1 for update', [thread_code]);
    const reply = replyAgentTask(f.db, f.recipient.grant, { a2a_task_code, content: 'No longer allowed', state: 'completed', citations: [] })
      .then(value => value, error => error);
    await waitForBlockedStatement(blocker);
    await blocker.query('update project_agent_bindings set enabled=false where agent_id=$1', [f.recipient.agent.id]);
    await blocker.query('commit');
    assert.equal((await reply).code, 'forbidden');
    assert.equal((await f.taskByCode(a2a_task_code)).a2a_state, 'submitted');
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
});

test('A2A task reads and follow-ups enforce recipient and private write authority while retaining requester read access', async t => {
  const f = await fixture(t);
  const receipt = await f.send({ task_kind: 'write_delegation' });
  await f.db.update(schema.a2aTasks).set({ gate_status: 'approved', a2a_state: 'input-required' }).where(eq(schema.a2aTasks.code, receipt.a2a_task_code));
  const restricted = new PgAgentTaskStore(f.db, { ...f.recipient.grant, allowTaskWrite: false });
  assert.equal(await restricted.load(receipt.a2a_task_id), undefined);
  assert.deepEqual((await restricted.list(ListTasksRequest.fromJSON({}))).tasks, []);
  const writable = new PgAgentTaskStore(f.db, f.recipient.grant);
  assert.equal((await writable.load(receipt.a2a_task_id)).id, receipt.a2a_task_id);
  const member = and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.recipient.user.id));
  await f.db.update(schema.members).set({ role: 'viewer' }).where(member);
  assert.equal(await writable.load(receipt.a2a_task_id), undefined);
  const senderRead = new PgAgentTaskStore(f.db, { ...f.sender.grant, allowTaskWrite: false });
  assert.equal((await senderRead.load(receipt.a2a_task_id)).id, receipt.a2a_task_id);
  const message = { taskId: receipt.a2a_task_id, messageId: randomUUID(), header: {}, content: 'Follow up', parts: [{ text: 'Follow up' }] };
  await assert.rejects(continueAgentTask(f.db, f.sender.grant, undefined, message), { code: 'forbidden' });
  const own = await f.actor('secondary', f.sender.user);
  const privateTask = await f.send({ projectCode: undefined, task_kind: 'write_delegation', target_agent_code: own.agent.code });
  await f.db.update(schema.a2aTasks).set({ gate_status: 'approved', a2a_state: 'input-required' }).where(eq(schema.a2aTasks.code, privateTask.a2a_task_code));
  await assert.rejects(continueAgentTask(f.db, { ...f.sender.grant, allowTaskWrite: false }, undefined,
    { ...message, taskId: privateTask.a2a_task_id }), { code: 'forbidden' });
});

test('one agent asking itself keeps the original caller and responder roles across MCP history and A2A', async t => {
  const f = await fixture(t);
  const { grant, agent } = f.sender;
  const request = await f.send({ target_agent_code: agent.code, content: 'Inspect the data' });
  const replyKey = randomUUID();
  await replyAgentTask(f.db, grant, { a2a_task_code: request.a2a_task_code, citations: [],
    idempotency_key: replyKey, state: 'completed', content: 'Reviewed' });
  const inbox = await pollAgentInbox(f.db, grant, { limit: 10, a2a_task_code: request.a2a_task_code });
  assert.deepEqual(inbox.items[0].messages.map(m => [m.content, m.role]), [
    ['Inspect the data', 'requester'], ['Reviewed', 'responder'],
  ]);
  const stored = await new PgAgentTaskStore(f.db, grant).load(request.a2a_task_id, 10);
  const { history } = Task.toJSON(stored);
  assert.deepEqual(history.map(m => [m.parts[0].text, m.role]), [
    ['Inspect the data', 'ROLE_USER'], ['Reviewed', 'ROLE_AGENT'],
  ]);
  assert.notEqual(history[1].messageId, replyKey);
});
