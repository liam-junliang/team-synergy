import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { ListTasksRequest } from '@a2a-js/sdk';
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
  const poll = () => pollAgentInbox(db, recipient.grant, 10);
  const taskByCode = async code => (await db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.code, code)))[0];
  return { db, created_at, project, sender, recipient, actor, send, poll, taskByCode };
}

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

test('poll returns an oversized indivisible message intact and rechecks current project citation visibility', async t => {
  const f = await fixture(t);
  const content = 'X'.repeat(62_000), artifact_code = 'Y'.repeat(62_000);
  const parts = [{ text: 'P'.repeat(62_000) }];
  await f.send({ content, artifact_code }, parts);
  const [doc] = await f.db.insert(schema.projectDocuments).values({ kind: 'doc', project_id: f.project.id, title: 'Rule',
    content: 'Visible quotation', created_by: f.sender.user.id, updated_by: f.sender.user.id,
    created_at: f.created_at, updated_at: f.created_at }).returning();
  const [revision] = await f.db.insert(schema.projectDocumentRevisions).values({ document_id: doc.id, revision: 1, title: doc.title,
    content: doc.content, change_summary: 'Initial', created_by: f.sender.user.id, created_at: f.created_at }).returning();
  const citations = [{ source_citation: revision.code, label: doc.title, excerpt: doc.content }];
  await f.send({ content: 'Small message', citations });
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
