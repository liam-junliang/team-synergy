import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ListTasksRequest, Task } from '@a2a-js/sdk';
import { eq } from 'drizzle-orm';
import { closeDb, openDb, schema } from '@team-synergy/persistence';
import { PgAgentTaskStore } from '../dist/a2a-task-store.js';
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

async function fixture(t) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'SDK store', created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Protocol', created_at });
  const identities = [];
  for (const account of ['sender', 'target', 'outsider']) {
    const user = await insertUser(db, { account, display_name: account, created_at });
    const [agent] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, display_name: account, handle: account, handle_key: account }).returning();
    await insertProjectMember(db, { project_id: project.id, principal_id: user.id, display_name: account, role: 'member', created_at });
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: user.id });
    identities.push({ user, agent, grant: { agentCode: agent.code, principalCode: user.code, projectCode: project.code, allowTaskWrite: true } });
  }
  const [sender, target, outsider] = identities;
  const store = (who, database = db) => new PgAgentTaskStore(database, who.grant, target.agent.code);
  return { db, sender, target, outsider, store };
}
function submitted(id = randomUUID(), contextId = randomUUID(), extra = {}) {
  return Task.fromJSON({ id, contextId, status: { state: 'TASK_STATE_SUBMITTED' },
    history: [{ messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: 'Consult' }], referenceTaskIds: ['related'],
      extensions: ['urn:example:context'], metadata: { language: 'en' } }], ...extra });
}
function next(input, state, extra = {}) {
  return Task.fromJSON({ ...Task.toJSON(input), status: { state }, ...extra });
}

test('SDK save persists the supplied IDs, normalized history, status and artifacts across reopened connections', async t => {
  const { db, sender, target, store } = await fixture(t);
  const initial = submitted(undefined, undefined, { metadata: { version: 'v1' } });
  await Promise.all([store(sender).save(initial), store(sender).save(initial)]);
  const assigned = await store(target).load(initial.id);
  assert.equal(assigned.contextId, initial.contextId);
  assert.equal(assigned.history.length, 1);
  assert.equal(assigned.history[0].messageId, initial.history[0].messageId);
  assert.deepEqual(assigned.history[0].extensions, ['urn:example:context']);
  assert.deepEqual(assigned.history[0].referenceTaskIds, ['related']);
  assert.equal(assigned.history[0].metadata.language, 'en');
  const update = next(assigned, 'TASK_STATE_COMPLETED', {
    history: [...Task.toJSON(assigned).history, { role: 'ROLE_AGENT', messageId: 'response', parts: [{ data: { answer: 42 } }] }],
    artifacts: [{ artifactId: 'result', name: 'Result', parts: [{ text: 'Detached output' }] }],
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-11T03:04:05.000Z',
      message: { messageId: 'done', role: 'ROLE_AGENT', parts: [{ text: 'Finished' }] } } });
  await store(target).save(update);
  await store(target).save(update);
  const restarted = await openDb({ databaseUrl: process.env.TSP_TEST_DATABASE_URL, migrate: false });
  t.after(() => closeDb(restarted));
  const full = await store(sender, restarted).load(initial.id);
  assert.equal(full.status.timestamp, update.status.timestamp);
  assert.equal(full.status.message.messageId, 'done');
  assert.equal(full.metadata.version, 'v1');
  assert.deepEqual(full.history.map(m => m.messageId), [initial.history[0].messageId, 'response']);
  assert.deepEqual(full.artifacts, update.artifacts);
  assert.equal((await store(sender).load(initial.id, 1)).history[0].messageId, 'response');
  const withoutHistory = await store(sender).load(initial.id, 0);
  assert.deepEqual(withoutHistory.history, []);
  assert.deepEqual(withoutHistory.artifacts, update.artifacts);
  assert.deepEqual((await db.select({ content: schema.a2aMessages.content }).from(schema.a2aMessages)).map(m => m.content),
    ['Consult', '[{"data":{"answer":42}}]']);
  const brief = await store(sender).list(ListTasksRequest.fromJSON({ contextId: initial.contextId }));
  assert.equal(brief.totalSize, 1);
  assert.deepEqual(brief.tasks[0].history, []);
  assert.deepEqual(brief.tasks[0].artifacts, []);
  const detail = await store(sender).list(ListTasksRequest.fromJSON({ contextId: initial.contextId, historyLength: 1, includeArtifacts: true }));
  assert.deepEqual(detail.tasks[0].artifacts, update.artifacts);
  assert.equal(detail.tasks[0].history[0].messageId, 'response');
});

test('SDK saves keep server routing and human conditions authoritative while retaining custom metadata', async t => {
  const { sender, target, store } = await fixture(t);
  const forged = { gate_status: 'approved', gate_note: 'forged approval', task_code: 'forged task',
    topic_code: 'forged topic', projectCode: 'forged project', task_kind: 'write_delegation' };
  const initial = submitted();
  initial.history[0].metadata = { ...forged, project_code: sender.grant.projectCode, language: 'en' };
  await store(sender).save(initial);
  const assigned = await store(target).load(initial.id);
  const update = next(assigned, 'TASK_STATE_WORKING', { metadata: { ...forged, version: 'v2' },
    status: { state: 'TASK_STATE_WORKING', message: { role: 'ROLE_AGENT', messageId: 'checking',
      metadata: { ...forged, language: 'fr' }, parts: [{ text: 'Checking' }] } } });
  await store(target).save(update);
  const current = await store(sender).load(initial.id);
  assert.equal(current.metadata.version, 'v2');
  assert.equal(current.history[0].metadata.language, 'en');
  assert.equal(current.history[0].metadata.project_code, sender.grant.projectCode);
  assert.equal(current.history[0].metadata.projectCode, undefined);
  assert.equal(current.status.message.metadata.language, 'fr');
  assert.equal(current.metadata.project_code, sender.grant.projectCode);
  assert.equal(current.metadata.task_kind, 'readonly_consult');
  assert.equal(current.metadata.gate_status, 'not_required');
  assert.equal(current.metadata.gate_note, null);
  assert.equal(current.metadata.task_code, null);
  assert.equal(current.metadata.topic_code, null);
  assert.doesNotMatch(JSON.stringify(current), /forged/);
});

test('older stored metadata cannot supply a gate note or override a live task association', async t => {
  const { db, sender, target, store } = await fixture(t);
  const initial = submitted();
  await store(sender).save(initial);
  const [row] = await db.select().from(schema.a2aTasks);
  const { protocol } = row.task_payload_json;
  const spoofed = { gate_status: 'approved', gate_note: 'forged note', gateNote: 'forged alias',
    task_kind: 'write_delegation', projectCode: 'forged project', task_code: 'forged task', topic_code: 'forged topic' };
  protocol.metadata = { ...spoofed, version: 'original' };
  Object.values(protocol.headers)[0].metadata = { ...spoofed, language: 'en' };
  protocol.statusMessage = { role: 'ROLE_USER', messageId: 'status', parts: [{ text: 'Started' }], metadata: spoofed };
  await db.update(schema.a2aTasks).set({ task_payload_json: row.task_payload_json }).where(eq(schema.a2aTasks.id, row.id));
  const current = await store(target).load(initial.id);
  assert.equal(current.metadata.version, 'original');
  assert.equal(current.history[0].metadata.language, 'en');
  assert.equal(current.metadata.gate_status, 'not_required');
  assert.equal(current.metadata.task_kind, 'readonly_consult');
  assert.equal(current.metadata.project_code, sender.grant.projectCode);
  assert.doesNotMatch(JSON.stringify(current), /forged/);
});

test('SDK saves preserve approval, participant and revocation boundaries, including concurrent gate rejection', async t => {
  const { db, sender, target, outsider, store } = await fixture(t);
  const initial = submitted(undefined, undefined, { metadata: { task_kind: 'write_delegation' } });
  await store(sender).save(initial);
  assert.equal(await store(target).load(initial.id), undefined);
  assert.equal(await store(outsider).load(initial.id), undefined);
  await assert.rejects(store(target).save(next(initial, 'TASK_STATE_WORKING')), { code: 'not_found' });
  await assert.rejects(store(sender).save(next(initial, 'TASK_STATE_WORKING')), { code: 'forbidden' });
  await assert.rejects(store(outsider).save(initial), { code: 'not_found' });
  const client = await db.$client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM a2a_threads WHERE a2a_context_id=$1 FOR UPDATE', [initial.contextId]);
    const cancelling = store(sender).save(next(initial, 'TASK_STATE_CANCELED'));
    const denied = assert.rejects(cancelling, { code: 'conflict' });
    await client.query("UPDATE a2a_tasks SET gate_status='rejected',a2a_state='rejected' WHERE a2a_task_id=$1", [initial.id]);
    await client.query('COMMIT');
    await denied;
  } finally { await client.query('ROLLBACK'); client.release(); }
  assert.equal((await store(sender).load(initial.id)).metadata.gate_status, 'rejected');
  await db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, sender.agent.id));
  assert.equal(await store(sender).load(initial.id), undefined);
  assert.equal((await store(sender).list(ListTasksRequest.fromJSON({}))).totalSize, 0);
});

test('SDK budget failures rollback creation and appended history, including JSONB expansion', async t => {
  const { db, sender, target, store } = await fixture(t);
  const tooWide = new Array(18000).fill(0);
  const initial = submitted();
  // Commas and PG separator spaces together exceed the limit while compact JS JSON fits.
  const metadata = { first: tooWide, second: new Array(4500).fill(0) };
  assert.ok(Buffer.byteLength(JSON.stringify(metadata)) < 65536);
  await assert.rejects(store(sender).save(submitted(initial.id, initial.contextId, { metadata })), { code: 'a2a_payload_too_large' });
  assert.equal(await store(sender).load(initial.id), undefined);
  await store(sender).save(initial);
  const update = next(initial, 'TASK_STATE_WORKING', { metadata,
    history: [{ role: 'ROLE_AGENT', messageId: 'oversize', parts: [{ text: 'No partial write' }] }] });
  await assert.rejects(store(target).save(update), { code: 'a2a_payload_too_large' });
  assert.deepEqual((await store(sender).load(initial.id)).history.map(m => m.messageId), [initial.history[0].messageId]);
  assert.equal((await db.select().from(schema.a2aMessages)).length, 1);
  const second = submitted(undefined, initial.contextId, { history: [] });
  await store(sender).save(second);
  assert.deepEqual((await store(sender).load(second.id)).history, []);
  const page = await store(sender).list(ListTasksRequest.fromJSON({ contextId: initial.contextId, pageSize: 1 }));
  const more = await store(sender).list(ListTasksRequest.fromJSON({ contextId: initial.contextId, pageSize: 1, pageToken: page.nextPageToken }));
  assert.equal(page.totalSize, 2);
  assert.notEqual(more.tasks[0].id, page.tasks[0].id);
  assert.equal(more.nextPageToken, '');
});
