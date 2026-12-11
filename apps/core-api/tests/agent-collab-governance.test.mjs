import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import { openTestDb, closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser } from './test-db.mjs';

const fixtures = [];
afterEach(async () => {
  for (const { db, app } of fixtures.splice(0)) { await app.close(); await closeTestDb(db); }
});

async function fixture() {
  const db = await openTestDb(), app = await buildServer({ db, logger: false });
  fixtures.push({ db, app });
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'Governance', created_at });
  const project = await insertProject(db, { name: 'Collaboration', team_id: team.id, created_at });
  const other = await insertProject(db, { name: 'Unrelated', team_id: team.id, created_at });
  const users = [];
  for (const [role, admin] of [['owner', false], ['member', false], ['viewer', true]]) {
    const user = await insertUser(db, { account: 'collab.' + role, display_name: role, is_system_admin: admin, created_at });
    const token = randomUUID();
    await db.insert(schema.devices).values({ principal_id: user.id, device_name: role, credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    await insertProjectMember(db, { project_id: project.id, principal_id: user.id, role, display_name: role, created_at });
    const [agent] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, handle: '@' + role, handle_key: role,
      display_name: 'Agent ' + role, last_heartbeat_at: new Date() }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: agent.id, created_by: user.id });
    users.push({ ...user, agent, headers: { authorization: 'Bearer ' + token } });
  }
  const [owner, member, admin] = users;
  const feature = await insertFeature(db, { project_id: project.id, title: 'Feature', created_at });
  const requirements = await db.insert(schema.requirements).values(['One', 'Two'].map(title =>
    ({ title, feature_id: feature.id, owner_principal_id: owner.id }))).returning();
  const [task] = await db.insert(schema.tasks).values({ feature_id: feature.id, title: 'Formal task', profile: 'builder', status: 'assigned',
    requirement_id: requirements[0].id, acceptance: 'Formal acceptance', base_snapshot: 5 }).returning();
  await db.insert(schema.taskRequirements).values(requirements.map((req, index) =>
    ({ task_id: task.id, requirement_id: req.id, sort_order: index })));
  const [topic] = await db.insert(schema.requirementTopics).values({ project_id: project.id, title: 'Planning', created_by: owner.id, created_at, updated_at: created_at }).returning();
  async function createThread(visibility) {
    const [thread] = await db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility, owner_principal_id: owner.id,
      project_id: visibility === 'public' ? project.id : null, task_id: visibility === 'public' ? task.id : null,
      topic_id: visibility === 'public' ? topic.id : null, title: visibility === 'public' ? 'Shared contract' : 'Secret title', base_snapshot: 5 }).returning();
    return thread;
  }
  const shared = await createThread('public'), personal = await createThread('private');
  await db.insert(schema.a2aMessages).values({ thread_id: personal.id, kind: 'agent_message', sender_agent_id: owner.agent.id,
    sender_principal_id: owner.id, content: 'Private draft should stay private' });
  async function delegate(thread = shared, gate = 'pending', state = 'submitted') {
    const recipient = thread.visibility === 'public' ? member : owner;
    const [delegation] = await db.insert(schema.a2aTasks).values({ a2a_task_id: randomUUID(), thread_id: thread.id,
      requester_principal_id: owner.id, requester_agent_id: owner.agent.id, target_principal_id: recipient.id, target_agent_id: recipient.agent.id,
      task_kind: 'write_delegation', gate_status: gate, a2a_state: state, unread_by_target: false }).returning();
    const [message] = await db.insert(schema.a2aMessages).values({ a2a_task_id: delegation.id, thread_id: thread.id, kind: 'agent_message',
      sender_principal_id: owner.id, sender_agent_id: owner.agent.id, sender_profile: 'builder', content: 'Review specification' }).returning();
    return { delegation, message, gateUrl: '/agent-collab/messages/' + message.code + '/gate' };
  }
  const call = async (method, url, who = owner, payload) => app.inject({ method, url, headers: who.headers, payload });
  const ok = async (...args) => {
    const response = await call(...args);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data;
  };
  const detail = thread => '/agent-collab/threads/' + thread.code;
  return { db, call, ok, owner, member, admin, project, other, task, topic, requirements, shared, personal, detail, delegate, created_at };
}

test('private thread ACL includes only its owner, public reads and actions track live project membership', async () => {
  const f = await fixture(), { message } = await f.delegate();
  const url = '/agent-collab/threads', summary = '/tasks/' + f.task.code + '/agent-collab-summary';
  const privateResult = await f.ok('GET', url + '?scope=private');
  assert.deepEqual(privateResult.threads.map(t => t.thread_code), [f.personal.code]);
  for (const stranger of [f.member, f.admin]) {
    const denied = await f.call('GET', f.detail(f.personal), stranger);
    assert.equal(denied.statusCode, 404, denied.body);
    assert.doesNotMatch(denied.body, /Secret title|Private draft/);
    assert.deepEqual((await f.ok('GET', url + '?scope=private', stranger)).threads, []);
    assert.deepEqual((await f.ok('GET', url + '?q=Private', stranger)).threads, []);
  }
  const pending = await f.ok('GET', url + '?scope=pending&project=' + f.project.code + '&task=' + f.task.code, f.member);
  assert.deepEqual(pending.threads.map(t => t.thread_code), [f.shared.code]);
  assert.deepEqual((await f.ok('GET', url + '?scope=pending', f.owner)).threads, []);
  const visible = await f.ok('GET', f.detail(f.shared), f.admin);
  assert.equal(visible.messages[0].message_code, message.code);
  assert.equal(visible.messages[0].delegation.can_viewer_decide_gate, false);
  assert.deepEqual(visible.topology.nodes.map(n => [n.handle, n.online]), [['@member', true], ['@owner', true]]);
  assert.equal(visible.topology.edges[0].to_agent_code, f.member.agent.code);
  assert.deepEqual(visible.linked_requirements.map(r => r.requirement_code), f.requirements.map(r => r.code));
  assert.equal(visible.can_viewer_ruling, false);
  assert.equal(visible.can_viewer_adopt, false);
  assert.equal((await f.call('POST', f.detail(f.shared) + '/rulings', f.admin, { content: 'No write permission' })).statusCode, 403);
  assert.deepEqual(await f.ok('GET', summary, f.admin), { task_code: f.task.code, public_thread_count: 1, message_count: 1,
    pending_action_count: 1, latest_thread_code: f.shared.code, participants: ['@member','@owner'] });
  await f.db.delete(schema.members).where(and(eq(schema.members.project_id, f.project.id), eq(schema.members.principal_id, f.admin.id)));
  for (const path of [f.detail(f.shared), summary, url + '?project=' + f.project.code]) {
    assert.equal((await f.call('GET', path, f.admin)).statusCode, 403);
  }
  assert.deepEqual((await f.ok('GET', url, f.admin)).threads, []);
  assert.equal((await f.call('POST', f.detail(f.shared) + '/rulings', { headers: { 'x-principal-code': f.owner.code } },
    { content: 'Impersonation' })).statusCode, 401);
});

test('only the target owner decides once, refusal is a platform receipt with zero deliverable work', async () => {
  const f = await fixture(), approved = await f.delegate(), rejected = await f.delegate();
  for (const stranger of [f.owner, f.admin]) {
    assert.equal((await f.call('POST', approved.gateUrl, stranger, { decision: 'approve' })).statusCode, 403);
  }
  const decisions = await Promise.all([1,2].map(() => f.call('POST', approved.gateUrl, f.member, { decision: 'approve', note: 'Reviewed' })));
  assert.deepEqual(decisions.map(r => r.statusCode).sort(), [200, 409], decisions.map(r => r.body).join('\n'));
  const denied = await f.ok('POST', rejected.gateUrl, f.member, { decision: 'reject', note: 'Declined by human' });
  assert.equal(denied.messages.filter(m => m.protocol_meta === 'gate.rejected' && m.sender_agent_code === null && m.sender_user_code === null).length, 1);
  const rows = await f.db.select().from(schema.a2aTasks).orderBy(schema.a2aTasks.id);
  assert.deepEqual(rows.map(d => [d.gate_status,d.a2a_state,d.unread_by_target,d.gate_decided_by]), [
    ['approved','submitted',true,f.member.id], ['rejected','rejected',false,f.member.id],
  ]);
  assert.ok(rows.every(r => r.gate_decided_at));
  assert.deepEqual((await f.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.entity_type, 'a2a_thread'))).map(a => a.action).sort(),
    ['a2a.gate.approved','a2a.gate.rejected']);
  const left = await f.delegate();
  await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.owner.agent.id));
  assert.equal((await f.call('POST', left.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  const [pending] = await f.db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.id, left.delegation.id));
  assert.equal(pending.gate_status, 'pending');
  assert.equal(pending.unread_by_target, false);
});

test('notes and rulings wake only eligible active delegations and leave formal task workflow untouched', async () => {
  const f = await fixture();
  for (const [gate,state] of [['pending','submitted'],['rejected','rejected'],['approved','completed'],['approved','working'],['not_required','submitted']]) {
    await f.delegate(f.shared,gate,state);
  }
  for (const kind of ['note','ruling']) {
    const result = await f.ok('POST', f.detail(f.shared) + '/rulings', f.member, { kind, content: 'Read on next turn: ' + kind });
    assert.equal(result.messages.at(-1).kind, 'human_' + kind);
    assert.equal(result.messages.at(-1).sender_user_code, f.member.code);
    assert.deepEqual((await f.db.select().from(schema.a2aTasks).orderBy(schema.a2aTasks.id)).map(t => t.unread_by_target),
      [false,false,false,true,true]);
  }
  const [task] = await f.db.select().from(schema.tasks).where(eq(schema.tasks.id, f.task.id));
  assert.equal(task.status, f.task.status);
  assert.equal(task.base_snapshot, f.task.base_snapshot);
});

test('publication copies only curated text and authorized citations, adoption writes attributable project records', async () => {
  const f = await fixture(), publish = f.detail(f.personal) + '/publish-excerpt';
  const source = async project => {
    const [doc] = await f.db.insert(schema.projectDocuments).values({ project_id: project.id, kind: 'doc', title: 'Reference', content: 'Public rule',
      created_by: f.owner.id, updated_by: f.owner.id, created_at: f.created_at, updated_at: f.created_at }).returning();
    const [revision] = await f.db.insert(schema.projectDocumentRevisions).values({ document_id: doc.id, revision: 1, title: doc.title, content: doc.content,
      change_summary: 'Initial', created_by: f.owner.id, created_at: f.created_at }).returning();
    return { doc, revision };
  };
  const local = await source(f.project), foreign = await source(f.other);
  const body = { project_code: f.project.code, task_code: f.task.code, topic_code: f.topic.code, summary_markdown: 'Reviewed public conclusion',
    citations: [{ source_citation: local.revision.code, label: 'Supporting material', excerpt: 'Public rule' }] };
  assert.equal((await f.call('POST', publish, f.admin, body)).statusCode, 404);
  assert.equal((await f.call('POST', publish, f.owner, { ...body, citations: [{ source_citation: foreign.revision.code, label: 'Foreign' }] })).statusCode, 403);
  assert.equal((await f.call('POST', publish, f.owner, { ...body, citations: [{ ...body.citations[0], excerpt: 'Private draft' }] })).statusCode, 422);
  const published = await f.ok('POST', publish, f.owner, body);
  const path = '/agent-collab/threads/' + published.thread_code, adopt = path + '/adopt';
  assert.equal((await f.call('POST', publish, f.owner, body)).statusCode, 409);
  const publicDetail = await f.ok('GET', path, f.admin);
  assert.equal(publicDetail.messages.length, 1);
  assert.equal(publicDetail.messages[0].content, body.summary_markdown);
  assert.deepEqual(publicDetail.messages[0].citations, body.citations);
  assert.deepEqual(publicDetail.participants, []);
  assert.doesNotMatch(JSON.stringify(publicDetail), new RegExp('Secret title|Private draft|' + f.personal.code));
  assert.equal((await f.ok('GET', f.detail(f.personal))).excerpt_published_thread_code, published.thread_code);
  for (const target of ['proposal','evidence','experience']) {
    const adopted = await f.ok('POST', adopt, f.member, { target, summary: 'Adopted ' + target });
    assert.ok(adopted.adopted_targets.includes(target));
    assert.ok(adopted.messages.at(-1).artifact_code);
    assert.equal((await f.call('POST', adopt, f.member, { target, summary: 'Repeat' })).statusCode, 409);
  }
  const [evidence] = await f.db.select().from(schema.evidences).where(eq(schema.evidences.task_id, f.task.id));
  assert.equal(evidence.summary, 'Adopted evidence');
  assert.equal(evidence.result, 'inconclusive');
  assert.ok(evidence.report_uri.includes(published.thread_code));
  const [entry] = await f.db.select().from(schema.requirementTopicEntries).where(eq(schema.requirementTopicEntries.topic_id, f.topic.id));
  assert.equal(entry.entry_type, 'alternative');
  assert.equal(entry.source_entity_code, published.thread_code);
  const [formal] = await f.db.select().from(schema.tasks).where(eq(schema.tasks.id, f.task.id));
  assert.equal(formal.status, 'assigned');
  await f.db.update(schema.projectDocuments).set({ status: 'archived' }).where(eq(schema.projectDocuments.id, local.doc.id));
  assert.deepEqual((await f.ok('GET', path, f.admin)).messages[0].citations, []);
});
