import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { listThreads, pendingThreadCount } from '../dist/agent-collab-read.js';
import { buildServer } from '../dist/server.js';
import { openTestDb, racingDelivery, closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser } from './test-db.mjs';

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

test('pending counts match the visible inbox without loading private previews or counting a thread twice', async () => {
  const f = await fixture();
  const path = '/agent-collab/pending-count';
  const project = '?project=' + f.project.code;
  const first = await f.delegate();
  const second = await f.delegate();
  await f.delegate(f.personal);
  async function check(who, query, count) {
    const response = await f.call('GET', path + query, who);
    assert.equal(response.statusCode, 200, response.body);
    assert.match(response.headers['cache-control'], /no-store/);
    assert.deepEqual(response.json().data, { thread_count: count });
    const list = await f.ok('GET', '/agent-collab/threads?scope=pending' + query.replace('?', '&'), who);
    assert.equal(list.threads.length, count);
  }
  await check(f.owner, '', 1);
  await check(f.owner, project, 0);
  await check(f.admin, '', 0);
  await check(f.member, project, 1);
  await f.ok('POST', first.gateUrl, f.member, { decision: 'reject', note: 'Already covered' });
  await check(f.member, project, 1);
  await f.ok('POST', second.gateUrl, f.member, { decision: 'approve' });
  await check(f.member, project, 0);
  await f.db.update(schema.a2aThreads).set({ status: 'awaiting_ruling' }).where(eq(schema.a2aThreads.id, f.shared.id));
  await check(f.owner, '', 2);
  await check(f.owner, project, 1);
  await f.delegate();
  await f.db.delete(schema.members).where(eq(schema.members.principal_id, f.member.id));
  await check(f.member, '', 0);
  assert.equal((await f.call('GET', path + project, f.member)).statusCode, 403);
  assert.equal((await f.call('GET', path + '?scope=private')).statusCode, 422);
  assert.equal((await f.call('GET', path, { headers: {} })).statusCode, 401);
});

test('pending reads resolve inherited and explicit permissions once for all active projects', async () => {
  const f = await fixture();
  await f.db.insert(schema.teamMembers).values({ principal_id: f.member.id, team_id: f.project.team_id,
    role: 'member', display_name: 'Team member', created_at: f.created_at });
  await f.db.update(schema.projects).set({ member_policy: 'team_write' }).where(eq(schema.projects.team_id, f.project.team_id));
  await f.db.update(schema.members).set({ role: 'viewer' }).where(eq(schema.members.principal_id, f.member.id));
  await f.db.update(schema.a2aThreads).set({ status: 'awaiting_ruling', owner_principal_id: f.member.id })
    .where(eq(schema.a2aThreads.id, f.shared.id));
  const [inherited] = await f.db.insert(schema.a2aThreads).values({
    a2a_context_id: randomUUID(), visibility: 'public', project_id: f.other.id, owner_principal_id: f.member.id,
    title: 'Inherited write', status: 'awaiting_ruling',
  }).returning();
  const visits = [];
  async function measure(read) {
    let calls = 0;
    const count = () => { calls++; };
    f.db.$client.on('acquire', count);
    try { return await read(); }
    finally { f.db.$client.off('acquire', count); visits.push(calls); }
  }
  const count = await measure(() => pendingThreadCount(f.db, f.member));
  const list = await measure(() => listThreads(f.db, f.member, { scope: 'pending' }));
  assert.equal(count.thread_count, 1);
  assert.deepEqual(list.map(thread => thread.thread_code), [inherited.code]);
  await f.db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, f.other.id));
  assert.deepEqual(await f.ok('GET', '/agent-collab/pending-count', f.member), { thread_count: 0 });
  await f.delegate();
  assert.deepEqual((await f.ok('GET', '/agent-collab/threads?scope=pending', f.member))
    .threads.map(thread => thread.thread_code), [f.shared.code]);
  assert.ok(visits.every(calls => calls <= 2), 'at most one membership read and one thread read each, got ' + visits);
});

async function checkPending(f, actor, ...expected) {
  for (const project of ['', '?project=' + f.project.code]) {
    const count = await f.ok('GET', '/agent-collab/pending-count' + project, actor);
    const list = await f.ok('GET', '/agent-collab/threads?scope=pending' + project.replace('?', '&'), actor);
    assert.equal(count.thread_count, expected.length);
    assert.deepEqual(list.threads.map(thread => thread.thread_code), expected);
  }
}

test('revoking a target keeps denial available only to its owner and clears the pending item on denial', async () => {
  const f = await fixture(), request = await f.delegate();
  const read = async actor => (await f.ok('GET', f.detail(f.shared), actor)).messages[0].delegation;
  const active = await read(f.member);
  assert.equal(active.can_viewer_decide_gate, true);
  assert.equal(active.can_viewer_reject_gate, true);
  await f.ok('PATCH', '/agents/' + f.member.agent.code, f.member, { revoked: true });
  const held = await read(f.member);
  assert.equal(held.can_viewer_decide_gate, false);
  assert.equal(held.can_viewer_reject_gate, true);
  assert.equal((await f.call('POST', request.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  await checkPending(f, f.member, f.shared.code);
  for (const stranger of [f.owner, f.admin]) {
    await checkPending(f, stranger);
    assert.equal((await read(stranger)).can_viewer_reject_gate, false);
    assert.equal((await f.call('POST', request.gateUrl, stranger, { decision: 'reject' })).statusCode, 403);
  }
  const result = await f.ok('POST', request.gateUrl, f.member, { decision: 'reject' });
  assert.equal(result.messages[0].delegation.can_viewer_reject_gate, false);
  assert.equal(result.status, 'rejected');
  await checkPending(f, f.member);
  assert.equal((await f.call('POST', request.gateUrl, f.member, { decision: 'reject' })).statusCode, 409);
  assert.equal((await f.db.select().from(schema.a2aTasks))[0].unread_by_target, false);
});

test('an owner downgraded to viewer loses ruling work but can still decline a delegation', async () => {
  const f = await fixture();
  await f.db.update(schema.a2aThreads).set({ status: 'awaiting_ruling', owner_principal_id: f.member.id })
    .where(eq(schema.a2aThreads.id, f.shared.id));
  const detail = () => f.ok('GET', f.detail(f.shared), f.member);
  await checkPending(f, f.owner);
  await checkPending(f, f.member, f.shared.code);
  assert.equal((await detail()).can_viewer_ruling, true);
  await f.db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, f.project.id),
    eq(schema.members.principal_id, f.member.id)));
  assert.equal((await detail()).can_viewer_ruling, false);
  await checkPending(f, f.member);
  assert.equal((await f.call('POST', f.detail(f.shared) + '/rulings', f.member, { kind: 'ruling', content: 'Proceed' })).statusCode, 403);
  const request = await f.delegate();
  await checkPending(f, f.member, f.shared.code);
  const permission = (await detail()).messages[0].delegation;
  assert.equal(permission.can_viewer_decide_gate, false);
  assert.equal(permission.can_viewer_reject_gate, true);
  assert.equal((await f.call('POST', request.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  await f.ok('POST', request.gateUrl, f.member, { decision: 'reject' });
  await checkPending(f, f.member);
});

test('private thread ACL includes only its owner, public reads and actions track live project membership', async () => {
  const f = await fixture(), { message } = await f.delegate();
  const url = '/agent-collab/threads', summary = '/tasks/' + f.task.code + '/agent-collab-summary';
  await f.db.update(schema.registeredAgents).set({ portrait: 0 }).where(eq(schema.registeredAgents.id, f.owner.agent.id));
  await f.db.update(schema.registeredAgents).set({ portrait: 2 }).where(eq(schema.registeredAgents.id, f.member.agent.id));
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
  assert.deepEqual(visible.topology.nodes.map(n => n.portrait), [null, null]);
  for (const [viewer, portraits] of [[f.owner, [null, 0]], [f.member, [2, null]]]) {
    const own = await f.ok('GET', f.detail(f.shared), viewer);
    assert.deepEqual(own.topology.nodes.map(n => n.portrait), portraits);
  }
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

test('gate eligibility cannot borrow the requester’s write role from a different project', async () => {
  const f = await fixture();
  const pending = await f.delegate();
  await insertProjectMember(f.db, { project_id: f.other.id, principal_id: f.owner.id, role: 'member',
    display_name: 'Other project', created_at: new Date().toISOString() });
  await f.db.update(schema.members).set({ role: 'viewer' }).where(and(eq(schema.members.project_id, f.project.id),
    eq(schema.members.principal_id, f.owner.id)));
  const detail = await f.ok('GET', f.detail(f.shared), f.member);
  assert.equal(detail.messages[0].delegation.can_viewer_decide_gate, false);
  assert.equal(detail.messages[0].delegation.can_viewer_reject_gate, true);
  assert.equal((await f.call('POST', pending.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  await f.ok('POST', pending.gateUrl, f.member, { decision: 'reject' });
});

test('gate guidance follows both participants and preserves refusal when authorization or sharing changes', async () => {
  const f = await fixture();
  const pending = await f.delegate();
  const check = async allowed => {
    const detail = await f.ok('GET', f.detail(f.shared), f.member);
    const current = detail.messages.find(m => m.message_code === pending.message.code).delegation;
    assert.equal(current.can_viewer_decide_gate, allowed);
    assert.equal(current.can_viewer_reject_gate, true);
    if (!allowed) assert.equal((await f.call('POST', pending.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  };
  await check(true);
  for (const participant of [f.owner, f.member]) {
    const share = enabled => f.db.update(schema.projectAgentBindings).set({ enabled })
      .where(eq(schema.projectAgentBindings.agent_id, participant.agent.id));
    await share(false);
    await check(false);
    await share(true);
    await check(true);
  }
  await f.db.update(schema.users).set({ must_change_password: true }).where(eq(schema.users.id, f.owner.id));
  await check(false);
  await f.db.update(schema.users).set({ must_change_password: false }).where(eq(schema.users.id, f.owner.id));
  await check(true);
  await f.ok('PATCH', '/agents/' + f.owner.agent.code, f.owner, { revoked: true });
  await check(false);
  const rejected = await f.ok('POST', pending.gateUrl, f.member, { decision: 'reject' });
  assert.equal(rejected.messages[0].delegation.gate_status, 'rejected');
});

test('only the target owner decides once, refusal is a platform receipt with zero deliverable work', async () => {
  const f = await fixture(), approved = await f.delegate(), rejected = await f.delegate();
  for (const stranger of [f.owner, f.admin]) {
    assert.equal((await f.call('POST', approved.gateUrl, stranger, { decision: 'approve' })).statusCode, 403);
  }
  const decisions = await Promise.all([1,2].map(() => f.call('POST', approved.gateUrl, f.member, { decision: 'approve', note: 'Reviewed' })));
  assert.deepEqual(decisions.map(r => r.statusCode).sort(), [200, 409], decisions.map(r => r.body).join('\n'));
  const denied = await f.ok('POST', rejected.gateUrl, f.member, { decision: 'reject', note: 'Declined by human' });
  assert.equal(denied.status, 'active', 'rejecting one request must keep the approved sibling active');
  assert.equal(denied.messages.filter(m => m.protocol_meta === 'gate.rejected' && m.sender_agent_code === null && m.sender_user_code === null).length, 1);
  const rows = await f.db.select().from(schema.a2aTasks).orderBy(schema.a2aTasks.id);
  assert.deepEqual(rows.map(d => [d.gate_status,d.a2a_state,d.unread_by_target,d.gate_decided_by]), [
    ['approved','submitted',true,f.member.id], ['rejected','rejected',false,f.member.id],
  ]);
  assert.ok(rows.every(r => r.gate_decided_at));
  assert.deepEqual((await f.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.entity_type, 'a2a_thread'))).map(a => a.action).sort(),
    ['a2a.gate.approved','a2a.gate.rejected']);
  const left = await f.delegate();
  await f.db.update(schema.users).set({ must_change_password: true }).where(eq(schema.users.id, f.owner.id));
  assert.equal((await f.call('POST', left.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  await f.db.update(schema.users).set({ must_change_password: false }).where(eq(schema.users.id, f.owner.id));
  await f.db.update(schema.projectAgentBindings).set({ enabled: false }).where(eq(schema.projectAgentBindings.agent_id, f.owner.agent.id));
  assert.equal((await f.call('POST', left.gateUrl, f.member, { decision: 'approve' })).statusCode, 403);
  const [pending] = await f.db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.id, left.delegation.id));
  assert.equal(pending.gate_status, 'pending');
  assert.equal(pending.unread_by_target, false);
});

test('a decision on one delegation preserves pending approvals, input requests and subsequent rulings in the same thread', async () => {
  const f = await fixture();
  const first = await f.delegate(), second = await f.delegate();
  const question = await f.delegate(f.shared, 'approved', 'input-required');
  const reject = request => f.ok('POST', request.gateUrl, f.member, { decision: 'reject' });
  const ruling = kind => f.ok('POST', f.detail(f.shared) + '/rulings', f.owner, { kind, content: 'Adopt version 2.' });
  assert.equal((await reject(first)).status, 'awaiting_gate');
  assert.equal((await reject(second)).status, 'awaiting_ruling');
  assert.equal((await ruling('note')).status, 'awaiting_ruling');
  assert.equal((await ruling('ruling')).status, 'active');
  const [resumed] = await f.db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.id, question.delegation.id));
  assert.equal(resumed.a2a_state, 'submitted');
  assert.equal(resumed.unread_by_target, true);
  const final = await f.delegate();
  assert.equal((await reject(final)).status, 'active', 'later decisions must not resurrect a resolved ruling');
  assert.deepEqual((await f.ok('GET', '/agent-collab/threads?scope=pending', f.owner)).threads, []);
  const allDeclined = await f.delegate(f.personal);
  assert.equal((await f.ok('POST', allDeclined.gateUrl, f.owner, { decision: 'reject' })).status, 'rejected');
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

for (const change of ['already moved', 'moving linked task', 'moving explicit task', 'moving feature', 'suspending account']) {
  test(`adopting evidence rechecks the target before creating a receipt when ${change}`, async () => {
    const f = await fixture();
    const outside = await insertFeature(f.db, { project_id: f.other.id, title: 'External', created_at: f.created_at });
    const payload = { target: 'evidence', summary: 'From a different scope',
      ...(change === 'moving explicit task' && { task_code: f.task.code }) };
    const adopt = () => f.call('POST', f.detail(f.shared) + '/adopt', f.member, payload);
    if (change === 'already moved') {
      await f.db.update(schema.tasks).set({ feature_id: outside.id }).where(eq(schema.tasks.id, f.task.id));
    }
    const response = change === 'already moved' ? await adopt() : await racingDelivery(
      holder => change === 'moving feature'
        ? holder.query('update features set project_id=$1 where id=$2', [f.other.id, f.task.feature_id])
        : change === 'suspending account'
          ? holder.query("update users set status='disabled' where id=$1", [f.member.id])
          : holder.query('update tasks set feature_id=$1 where id=$2', [outside.id, f.task.id]), adopt);
    if (change === 'suspending account') assert.ok([401, 403].includes(response.statusCode), response.body);
    else assert.equal(response.statusCode, 404, response.body);
    const [thread] = await f.db.select().from(schema.a2aThreads).where(eq(schema.a2aThreads.id, f.shared.id));
    assert.deepEqual(thread.adopted_targets_json, []);
    assert.deepEqual(await f.db.select().from(schema.evidences), []);
    assert.deepEqual(await f.db.select().from(schema.a2aMessages).where(eq(schema.a2aMessages.thread_id, f.shared.id)), []);
    assert.deepEqual(await f.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'a2a.adopt.evidence')), []);
  });
}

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
