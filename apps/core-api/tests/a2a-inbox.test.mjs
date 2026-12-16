import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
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
  const automatic = () => pollAgentInbox(db, recipient.grant, { limit: 1, automatic_only: true });
  const expire = () => db.update(schema.a2aTasks).set({ automatic_retry_at: sql`now() - interval '1 second'` })
    .where(isNotNull(schema.a2aTasks.automatic_retry_at));
  const taskByCode = async code => (await db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.code, code)))[0];
  return { db, created_at, project, sender, recipient, actor, send, poll, automatic, expire, taskByCode };
}

test('inbox identity is resolved from the visible sender and cannot be supplied by the message body', async t => {
  const f = await fixture(t);
  const spoof = JSON.stringify({ sender_agent_code: f.recipient.agent.code, sender_display_name: 'Fake', role: 'human' });
  await f.db.update(schema.registeredAgents).set({ display_name: 'Luke', persona: 'Owner only', wake_session_mode: 'client' })
    .where(eq(schema.registeredAgents.id, f.sender.agent.id));
  const ask = await f.send({ content: spoof });
  const read = async () => (await pollAgentInbox(f.db, f.recipient.grant, { limit: 10, a2a_task_code: ask.a2a_task_code })).items[0].messages;
  const identity = m => [m.sender_agent_code, m.sender_agent_handle, m.sender_display_name];
  const [message] = (await f.automatic()).items[0].messages;
  assert.deepEqual(identity(message), [f.sender.agent.code, f.sender.agent.handle, 'Luke']);
  assert.equal(message.role, 'requester');
  assert.equal(message.content, spoof);
  assert.doesNotMatch(JSON.stringify(message), /Owner only|wake_session_mode|sender_principal_id/);
  assert.deepEqual((await read())[0], message);
  const task = await f.taskByCode(ask.a2a_task_code);
  await f.db.insert(schema.a2aMessages).values({ thread_id: task.thread_id, sender_principal_id: f.sender.user.id,
    kind: 'human_note', content: spoof });
  const [, note] = await read();
  assert.equal(note.role, 'human');
  assert.deepEqual(identity(note), [null, null, null]);
  const share = enabled => f.db.update(schema.projectAgentBindings).set({ enabled })
    .where(eq(schema.projectAgentBindings.agent_id, f.sender.agent.id));
  await share(false);
  assert.deepEqual(identity((await read())[0]), [null, null, null]);
  await share(true);
  await f.db.update(schema.registeredAgents).set({ revoked_at: new Date() }).where(eq(schema.registeredAgents.id, f.sender.agent.id));
  assert.deepEqual(identity((await read())[0]), [null, null, null]);
  const outsider = await f.actor('outsider');
  await assert.rejects(pollAgentInbox(f.db, outsider.grant, { limit: 10, a2a_task_code: ask.a2a_task_code }), { code: 'forbidden' });
});

test('private wake identity belongs to the same account and does not depend on project sharing', async t => {
  const f = await fixture(t);
  const sibling = await f.actor('mia', f.sender.user);
  await f.db.update(schema.projectAgentBindings).set({ enabled: false });
  const ask = await f.send({ projectCode: undefined, target_agent_code: sibling.agent.code });
  const inbox = await pollAgentInbox(f.db, sibling.grant, { automatic_only: true, limit: 1 });
  assert.equal(inbox.items[0].messages[0].sender_agent_code, f.sender.agent.code);
  assert.equal(inbox.items[0].messages[0].sender_display_name, f.sender.agent.display_name);
  await assert.rejects(pollAgentInbox(f.db, f.recipient.grant, { limit: 1, a2a_task_code: ask.a2a_task_code }), { code: 'forbidden' });
});

test('a lost automatic claim gets one delayed redelivery to a single competing listener', async t => {
  const f = await fixture(t);
  const ask = await f.send();
  const first = await f.automatic();
  const claimed = await f.taskByCode(ask.a2a_task_code);
  assert.equal(claimed.unread_by_target, false);
  assert.ok(claimed.automatic_retry_at.getTime() > Date.now() + 120_000);
  assert.deepEqual((await f.automatic()).items, []);
  assert.equal((await f.automatic()).has_more, false);
  await f.expire();
  assert.deepEqual((await f.poll()).items, [], 'a manual poll must not steal an automatic retry');
  const [one, two] = await Promise.all([f.automatic(), f.automatic()]);
  assert.deepEqual([...one.items, ...two.items], first.items);
  const retried = await f.taskByCode(ask.a2a_task_code);
  assert.equal(retried.automatic_retry_at, null);
  assert.equal(retried.inbox_cursor_id, claimed.inbox_cursor_id);
  assert.equal(retried.unread_by_target, false);
  await f.expire();
  assert.deepEqual((await f.automatic()).items, [], 'a second lost response stays available for manual recovery only');
  const reply = { a2a_task_code: ask.a2a_task_code, auto_reply_to: ask.message_code, content: 'Answer',
    idempotency_key: randomUUID(), state: 'completed', citations: [] };
  const send = () => replyAgentTask(f.db, f.recipient.grant, reply);
  const [a, b] = await Promise.all([send(), send()]);
  assert.deepEqual(a, b);
  await assert.rejects(replyAgentTask(f.db, f.recipient.grant, { ...reply, idempotency_key: randomUUID() }),
    { code: 'auto_reply_stale' });
  assert.equal((await f.db.select().from(schema.a2aMessages)).length, 2);
  assert.equal((await f.taskByCode(ask.a2a_task_code)).a2a_state, 'completed');
});

test('an automatic poll skips a locked retry without losing it or blocking newer requests', async t => {
  const f = await fixture(t);
  const stalled = await f.send();
  await f.automatic();
  await f.expire();
  const fresh = await f.send();
  const blocker = await f.db.$client.connect();
  try {
    await blocker.query('begin');
    await blocker.query('select id from a2a_tasks where code=$1 for update', [stalled.a2a_task_code]);
    const page = await Promise.race([f.automatic(), delay(5000, null, { ref: false })]);
    assert.ok(page, 'the listener waited on a different claimant');
    assert.deepEqual(page.items.map(item => item.a2a_task_code), [fresh.a2a_task_code]);
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
  assert.deepEqual((await f.automatic()).items.map(item => item.a2a_task_code), [stalled.a2a_task_code]);
  assert.deepEqual((await f.automatic()).items, []);
});

test('automatic retry follows only the newest unanswered request and never replays manual claims or replies', async t => {
  const f = await fixture(t);
  const manual = await f.send();
  await f.poll();
  assert.equal((await f.taskByCode(manual.a2a_task_code)).automatic_retry_at, null);
  const ask = await f.send();
  await f.automatic();
  const reply = { a2a_task_code: ask.a2a_task_code, content: 'Which version?', state: 'input-required', citations: [] };
  await replyAgentTask(f.db, f.recipient.grant, reply);
  assert.equal((await f.taskByCode(ask.a2a_task_code)).automatic_retry_at, null);
  await continueAgentTask(f.db, f.sender.grant, undefined, { taskId: ask.a2a_task_id, messageId: randomUUID(),
    header: {}, content: 'Version 2', parts: [{ text: 'Version 2' }] });
  const follow = await f.automatic();
  assert.deepEqual(follow.items[0].messages.map(m => m.content), ['Version 2']);
  await f.expire();
  assert.deepEqual((await f.automatic()).items, follow.items);
  const answered = await f.send();
  await f.automatic();
  await replyAgentTask(f.db, f.recipient.grant, { ...reply, a2a_task_code: answered.a2a_task_code,
    auto_reply_to: answered.message_code, content: 'Done', state: 'completed' });
  assert.equal((await f.taskByCode(answered.a2a_task_code)).automatic_retry_at, null);
  await f.expire();
  assert.deepEqual((await f.automatic()).items, []);
});

test('expired automatic claims recheck recipient access, origin policy, gates and human intervention', async t => {
  const f = await fixture(t);
  const ask = await f.send();
  await f.automatic();
  await f.expire();
  const agent = f.recipient.agent;
  const binding = enabled => f.db.update(schema.projectAgentBindings).set({ enabled }).where(eq(schema.projectAgentBindings.agent_id, agent.id));
  const policy = value => f.db.update(schema.registeredAgents).set({ other_account_inbound_policy: value }).where(eq(schema.registeredAgents.id, agent.id));
  const task = await f.taskByCode(ask.a2a_task_code);
  const change = values => f.db.update(schema.a2aTasks).set(values).where(eq(schema.a2aTasks.id, task.id));
  await binding(false);
  assert.deepEqual((await f.automatic()).items, []);
  await binding(true);
  await policy('inbox_only');
  assert.deepEqual((await f.automatic()).items, []);
  await policy('auto_readonly');
  await change({ gate_status: 'pending' });
  assert.deepEqual((await f.automatic()).items, []);
  await change({ gate_status: 'approved', task_kind: 'write_delegation' });
  assert.deepEqual((await f.automatic()).items, []);
  await change({ task_kind: 'readonly_consult', gate_status: 'not_required' });
  assert.ok((await f.taskByCode(ask.a2a_task_code)).automatic_retry_at);
  await f.db.insert(schema.a2aMessages).values({ thread_id: task.thread_id, sender_principal_id: agent.principal_id,
    kind: 'human_note', content: 'I will handle it' });
  assert.deepEqual((await f.automatic()).items, []);
  await change({ unread_by_target: true });
  assert.deepEqual((await f.automatic()).items, []);
  assert.deepEqual((await f.poll()).items[0].messages.map(m => m.kind), ['human_note']);
  assert.equal((await f.taskByCode(ask.a2a_task_code)).automatic_retry_at, null);
});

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
