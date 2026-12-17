import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { ROUNDTABLE_CONTEXT_MAX_BYTES, RoundtableContextSchema } from '@team-synergy/contracts';
import { schema } from '@team-synergy/persistence';
import { runAgentCollaboration } from '../dist/agent-collaboration.js';
import { collaborationCapabilities } from '../dist/remote-mcp-tools.js';
import { pollAgentInbox, replyAgentTask, sendAgentMessage } from '../dist/a2a-messaging.js';
import { buildServer } from '../dist/server.js';
import { openTestDb, closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, racingDelivery } from './test-db.mjs';

const path = '/agent-collab/sessions';
const key = () => ({ idempotency_key: randomUUID() });
async function fixture(t) {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'Projects', created_at });
  const project = await insertProject(db, { name: 'Development', team_id: team.id, created_at });
  const other = await insertProject(db, { name: 'Separate', team_id: team.id, created_at });
  const users = [];
  for (const role of ['owner', 'member', 'viewer']) {
    const u = await insertUser(db, { account: 'work.' + role, display_name: 'User ' + role, created_at });
    const token = randomUUID();
    await db.insert(schema.devices).values({ principal_id: u.id, device_name: role,
      credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    await insertProjectMember(db, { project_id: project.id, principal_id: u.id, role, display_name: role, created_at });
    users.push({ ...u, headers: { authorization: 'Bearer ' + token } });
  }
  const [owner, member, viewer] = users;
  await insertProjectMember(db, { project_id: other.id, principal_id: owner.id, role: 'owner', display_name: 'Owner', created_at });
  const register = async (user, name) => {
    const [a] = await db.insert(schema.registeredAgents).values({ principal_id: user.id,
      handle: '@' + name, handle_key: name.toLowerCase(), display_name: name, portrait: 1,
      inbound_policy: 'auto_readonly', same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'auto_readonly' }).returning();
    await db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: a.id, created_by: user.id });
    const grant = { agentCode: a.code, principalCode: user.code, projectCode: project.code, credentialKind: 'grant',
      connectionCode: a.code, allowTaskWrite: false, allowPersonalMemory: false, allowPersonalPlugins: false };
    return { ...a, grant, user };
  };
  const luke = await register(owner, 'Luke'), mia = await register(owner, 'Mia'), nova = await register(member, 'Nova');
  const guest = await register(viewer, 'Guest');
  const feature = await insertFeature(db, { project_id: project.id, title: 'Interface', created_at });
  const external = await insertFeature(db, { project_id: other.id, title: 'Unrelated', created_at });
  const [front, back, foreign] = await db.insert(schema.tasks).values(['Front', 'Back', 'Hidden'].map((title, i) => ({
    feature_id: i === 2 ? external.id : feature.id, title, profile: 'builder', status: 'ready', acceptance: '[]', base_snapshot: 5,
    assignee_principal_id: i === 1 ? member.id : null,
  }))).returning();
  const api = async (who, suffix, payload, status = 200) => {
    const reply = await app.inject({ method: payload ? 'POST' : 'GET', url: path + suffix, headers: who.headers, payload });
    assert.equal(reply.statusCode, status, reply.body.slice(0, 600));
    assert.match(reply.headers['cache-control'], /no-store/);
    return status === 200 ? reply.json().data : reply.json().error;
  };
  const query = '?project=' + project.code;
  const newSession = (agent, title = 'Build a feature') => ({ ...key(), project_code: project.code,
    initiator_agent_code: agent.code, member_agent_codes: [luke.code, mia.code, nova.code], title });
  const act = (who, s, fields, status) => api(who, '/' + s.collaboration_code + '/actions' + query, command(s, fields), status);
  const agent = (who, cmd) => runAgentCollaboration(db, who.grant, { command: cmd });
  const get = (who, s) => api(who, '/' + s.collaboration_code + query);
  const counts = async (who, suffix = query) => {
    const response = await app.inject({ url: '/agent-collab/pending-count' + suffix, headers: who.headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data;
  };
  return { db, app, project, other, owner, member, viewer, luke, mia, nova, guest, front, back, foreign,
    api, query, newSession, act, agent, get, register, counts };
}
function command(s, fields) {
  return { ...key(), collaboration_code: s.collaboration_code, lead_revision: s.lead_revision, ...fields };
}
function offer(task, target) {
  return { action: 'offer', task_code: task.code, target_agent_code: target.code, brief: 'Check ' + task.title };
}

test('any shared agent can lead its own session, with human authorship, scoped options and retry-safe creation', async t => {
  const f = await fixture(t);
  const { owner, member, viewer, luke, mia, nova, query, api, project, other, newSession } = f;
  const options = await api(owner, '/options' + query);
  assert.deepEqual(options.agents.map(a => a.display_name).sort(), ['Luke', 'Mia', 'Nova']);
  assert.equal(options.agents.find(a => a.agent_code === nova.code).portrait, null);
  assert.equal(options.agents.find(a => a.agent_code === mia.code).portrait, 1);
  assert.equal(options.can_start, true);
  assert.deepEqual(options.tasks.map(t => t.title).sort(), ['Back', 'Front']);
  assert.equal((await api(viewer, '/options' + query)).can_start, false);
  await api(member, '', newSession(luke), 403);
  await api(viewer, '', newSession(f.guest), 403);
  await api(owner, '', { ...newSession(luke), member_agent_codes: [f.guest.code] }, 403);
  const body = newSession(luke);
  const [a, replay] = await Promise.all([api(owner, '', body), api(owner, '', body)]);
  assert.deepEqual(a, replay);
  assert.equal(a.lead_agent_code, luke.code);
  assert.equal(a.initiator_agent_code, luke.code);
  assert.equal(a.events[0].actor_agent_code, null);
  assert.equal(a.events[0].actor_user_code, owner.code);
  assert.equal(a.members.length, 3);
  assert.equal(a.members.every(m => !Object.hasOwn(m, 'id')), true);
  await api(owner, '', { ...body, title: 'Change' }, 409);
  const b = await f.agent(mia, { action: 'start', ...key(), title: 'Other goal', member_agent_codes: [luke.code] });
  assert.equal(b.lead_agent_code, mia.code);
  assert.equal(b.events[0].actor_agent_code, mia.code);
  assert.equal(b.members.find(m => m.agent_code === luke.code).is_mine, false);
  assert.equal((await f.get(member, a)).can_manage, false);
  assert.equal((await f.get(viewer, a)).can_write, false);
  assert.equal((await api(owner, query)).sessions.length, 2);
  await api(owner, '/' + a.collaboration_code + '?project=' + other.code, undefined, 404);
  await api(member, '?project=' + other.code, undefined, 403);
  await api(owner, '/' + b.collaboration_code + '/actions' + query, command(a, { action: 'note', content: 'Wrong scene' }), 422);
  assert.equal((await f.agent(luke, { action: 'list' })).sessions.every(s => s.project_code === project.code), true);
  await assert.rejects(f.agent(luke, { action: 'start', ...key(), title: 'Invalid', member_agent_codes: [], initiator_agent_code: mia.code }), /initiator_agent_code/);
  await assert.rejects(f.agent(luke, command(b, offer(f.front, luke))), { code: 'forbidden' });
  await assert.rejects(f.agent(nova, command(b, { action: 'note', content: 'Outside' })), { code: 'forbidden' });
});

test('offers need personal consent, survive a retry, respect formal ownership, and gate each report on its own decisions', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, mia, nova, front, back, act, agent, api, query } = f;
  const a = await api(owner, '', f.newSession(luke));
  const b = await api(owner, '', f.newSession(mia));
  await act(owner, a, offer(back, mia), 409);
  await act(owner, a, offer(f.foreign, mia), 404);
  await act(member, a, offer(front, nova), 403);
  const first = { ...key(), ...offer(front, mia) };
  const [one, two] = await Promise.all([agent(luke, command(a, first)), agent(luke, command(a, first))]);
  assert.equal(one.assignments.length, 1);
  assert.deepEqual(one.assignments, two.assignments);
  await act(owner, b, offer(front, luke), 409);
  const planned = await act(owner, a, offer(back, nova));
  const [x, y] = planned.assignments.map(job => job.assignment_code);
  assert.equal(planned.task_count, 2);
  assert.equal(planned.pending_count, 1);
  assert.equal((await api(owner, query + '&task=' + front.code)).sessions.length, 1);
  assert.equal((await api(owner, '/options' + query)).tasks.find(task => task.task_code === back.code).can_offer, false);
  await act(owner, a, { action: 'accept', assignment_code: y }, 403);
  await act(owner, b, { action: 'accept', assignment_code: x }, 404);
  await assert.rejects(agent(mia, command(a, { action: 'accept', assignment_code: x })), { name: 'ZodError' });
  await act(owner, a, { action: 'report', assignment_code: x, content: 'Too soon' }, 409);
  await act(owner, a, { action: 'close', content: 'Too soon' }, 409);
  const accepted = await act(owner, a, { action: 'accept', assignment_code: x });
  assert.equal(accepted.assignments[0].state, 'accepted');
  assert.equal(accepted.assignments[0].task_status, 'ready');
  const d1 = await agent(luke, command(a, { action: 'decision', assignment_codes: [x, y, x], content: 'Use v1' }));
  const v1 = d1.events.at(-1).event_code;
  assert.deepEqual(d1.events.at(-1).affected_assignment_codes, [x, y]);
  const acceptedY = await act(member, a, { action: 'accept', assignment_code: y });
  assert.deepEqual(acceptedY.assignments[1].pending_decision_codes, [v1]);
  await act(member, a, { action: 'acknowledge', assignment_code: x, event_code: v1 }, 403);
  const ack = { action: 'acknowledge', assignment_code: x, event_code: v1, ...key() };
  await agent(mia, command(a, ack));
  const d2 = await act(owner, a, { action: 'decision', assignment_codes: [x], content: 'Use v2' });
  const v2 = d2.events.at(-1).event_code;
  const retried = await agent(mia, command(a, ack));
  assert.deepEqual(retried.assignments[0].pending_decision_codes, [v2]);
  assert.deepEqual(retried.assignments[1].pending_decision_codes, [v1]);
  await act(member, a, { action: 'acknowledge', assignment_code: y, event_code: v2 }, 409);
  await act(owner, a, { action: 'report', assignment_code: x, content: 'Outdated' }, 409);
  await agent(mia, command(a, { ...ack, ...key(), event_code: v2 }));
  await agent(nova, command(a, { ...ack, ...key(), assignment_code: y }));
  const report = { action: 'report', assignment_code: x, content: 'Front verified' };
  await assert.rejects(agent(luke, command(a, report)), { code: 'forbidden' });
  await agent(mia, command(a, report));
  const delivered = await act(member, a, { ...report, assignment_code: y, content: 'Back verified' });
  assert.deepEqual(delivered.assignments.map(j => j.result), ['Front verified', 'Back verified']);
  assert.equal(delivered.events.at(-1).target_agent_code, luke.code);
  const closed = await act(owner, a, { action: 'close', content: 'Both done, pending formal verification' });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.can_write, false);
  await act(owner, a, { action: 'note', content: 'Too late' }, 409);
  assert.equal((await f.get(owner, b)).status, 'active');
  assert.deepEqual(await db.select().from(schema.runs), []);
  assert.equal((await db.select().from(schema.tasks)).every(t => t.status === 'ready'), true);
  const audit = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.entity_type, 'agent_collaboration'));
  assert.equal(audit.length, closed.events.length + 1);
  assert.doesNotMatch(JSON.stringify(audit.map(row => row.payload)), /Front verified|Back verified|Use v2/);
});

test('refusal, withdrawal and reassignment leave permanent, distinct records and never bind a stale acceptance', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, mia, nova, front, act, api } = f;
  const a = await api(owner, '', f.newSession(luke));
  const b = await api(owner, '', f.newSession(mia));
  const races = await Promise.allSettled([f.agent(luke, command(a, offer(front, mia))), f.agent(mia, command(b, offer(front, luke)))]);
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(races.find(r => r.status === 'rejected').reason.code, 'conflict');
  const s = races.find(r => r.status === 'fulfilled').value;
  const prev = s.assignments[0].assignment_code;
  const refusal = await act(owner, s, { action: 'decline', assignment_code: prev, content: 'Busy' });
  assert.equal(refusal.pending_count, 1);
  assert.equal(refusal.assignments[0].can_reoffer, true);
  assert.deepEqual(await f.counts(owner), { thread_count: 0, session_count: 1 });
  assert.equal((await f.get(member, s)).assignments[0].can_reoffer, false);
  const next = await act(owner, s, offer(front, nova));
  assert.equal(next.assignments[0].can_reoffer, false);
  assert.equal(next.pending_count, 0);
  assert.deepEqual(await f.counts(owner), { thread_count: 0 });
  const current = next.assignments[1].assignment_code;
  assert.notEqual(prev, current);
  await act(owner, s, { action: 'accept', assignment_code: prev }, 409);
  await db.update(schema.tasks).set({ assignee_principal_id: owner.id }).where(eq(schema.tasks.id, front.id));
  await act(member, s, { action: 'accept', assignment_code: current }, 409);
  const withdrawn = await act(owner, s, { action: 'cancel_assignment', assignment_code: current, content: 'Owner changed' });
  assert.equal(withdrawn.assignments[0].can_reoffer, false, 'old refusals stay historical after withdrawal');
  const self = await act(owner, s, offer(front, s.lead_agent_code === luke.code ? luke : mia));
  assert.deepEqual(self.assignments.map(j => j.state), ['declined', 'cancelled', 'offered']);
  assert.equal(self.task_count, 1);
  await db.update(schema.tasks).set({ status: 'closed' }).where(eq(schema.tasks.id, front.id));
  await act(owner, s, { action: 'accept', assignment_code: self.assignments[2].assignment_code }, 409);
  await act(owner, s, { action: 'cancel_assignment', assignment_code: self.assignments[2].assignment_code });
  await act(owner, s, offer(front, luke), 409);
});

test('handoff requires the nominated receiver, reroutes pending coordination only in this session, and fences the previous lead', async t => {
  const f = await fixture(t);
  const { owner, member, luke, mia, nova, api, act, agent, front } = f;
  const a = await api(owner, '', f.newSession(luke));
  const b = await api(owner, '', f.newSession(mia));
  const old = command(a, offer(front, mia));
  const planned = await agent(luke, old);
  const assignment_code = planned.assignments[0].assignment_code;
  await act(owner, a, { action: 'accept', assignment_code });
  const asked = await agent(mia, command(a, { action: 'question', assignment_code, target_agent_code: nova.code, content: 'Check scope' }));
  const event_code = asked.questions[0].event_code;
  const escalated = await act(owner, a, { action: 'escalate', event_code });
  assert.equal(escalated.questions[0].target_agent_code, luke.code);
  const pending = await agent(luke, command(a, { action: 'transfer', target_agent_code: nova.code }));
  assert.equal(pending.lead_agent_code, luke.code);
  assert.equal(pending.pending_lead_agent_code, nova.code);
  assert.equal((await f.get(member, a)).can_accept_transfer, true);
  await act(owner, pending, { action: 'accept_transfer' }, 403);
  await act(owner, a, { action: 'close', content: 'Stale' }, 409);
  const accepted = command(pending, { action: 'accept_transfer' });
  const after = await agent(nova, accepted);
  assert.equal(after.lead_agent_code, nova.code);
  assert.equal(after.initiator_agent_code, luke.code);
  assert.equal(after.creator_user_code, owner.code);
  assert.equal(after.pending_lead_agent_code, null);
  assert.equal(after.assignments[0].agent_code, mia.code);
  assert.equal(after.assignments[0].state, 'accepted');
  assert.equal(after.questions[0].target_agent_code, nova.code);
  assert.equal(after.questions[0].can_answer, true);
  assert.equal((await agent(nova, accepted)).lead_revision, after.lead_revision);
  assert.equal((await agent(luke, old)).assignments.length, 1);
  await assert.rejects(agent(luke, command(pending, offer(f.back, nova))), { code: 'conflict' });
  await assert.rejects(agent(luke, command(after, offer(f.back, nova))), { code: 'forbidden' });
  const answer = await agent(nova, command(after, { action: 'answer', event_code, content: 'Agreed' }));
  assert.equal(answer.events.at(-1).target_agent_code, mia.code);
  assert.equal(answer.questions[0].target_agent_code, nova.code);
  const resolved = await agent(nova, command(after, { action: 'resolve', event_code }));
  assert.equal(resolved.questions[0].target_agent_code, nova.code);
  const result = await agent(mia, command(after, { action: 'report', assignment_code, content: 'Ready' }));
  assert.equal(result.events.at(-1).target_agent_code, nova.code);
  assert.deepEqual(await f.get(owner, b), b);
  const another = await agent(nova, command(result, { action: 'transfer', target_agent_code: mia.code }));
  await assert.rejects(agent(luke, command(another, { action: 'accept_transfer' })), { code: 'forbidden' });
  const refused = await agent(mia, command(another, { action: 'decline_transfer' }));
  assert.equal(refused.lead_agent_code, nova.code);
  const cancelled = await act(member, refused, { action: 'transfer', target_agent_code: luke.code });
  assert.equal((await act(member, cancelled, { action: 'cancel_transfer' })).pending_lead_agent_code, null);
  await act(owner, cancelled, { action: 'accept_transfer' }, 409);
  const current = await f.get(owner, a);
  const back = await act(member, current, { action: 'transfer', target_agent_code: luke.code });
  const restored = await act(owner, back, { action: 'accept_transfer' });
  assert.equal(restored.questions[0].target_agent_code, nova.code);
  assert.equal(restored.lead_agent_code, luke.code);
});

test('notes stay quiet, targeted questions use one existing inbox delivery and a completed reply remains on the original question', async t => {
  const f = await fixture(t);
  const { owner, member, db, luke, mia, nova, api, act, agent, front, get } = f;
  const a = await api(owner, '', f.newSession(luke));
  const b = await api(owner, '', f.newSession(mia));
  const assignment_code = (await act(owner, a, offer(front, mia))).assignments[0].assignment_code;
  const post = { action: 'note', assignment_code, content: '@Nova just an update' };
  await agent(mia, command(a, post));
  await act(member, a, { ...post, content: 'Human note' });
  assert.equal((await db.select().from(schema.a2aTasks)).length, 0);
  const ask = command(a, { action: 'question', content: 'What is the supported value?', assignment_code, target_agent_code: nova.code });
  const question = await agent(mia, ask);
  await agent(mia, ask);
  await assert.rejects(agent(mia, { ...ask, ...key() }), { code: 'conflict' });
  const { event_code, thread_code } = question.questions[0];
  assert.ok(thread_code);
  assert.equal(question.questions[0].state, 'pending');
  assert.equal((await get(member, a)).pending_count, 1);
  assert.equal((await get(owner, b)).questions.length, 0);
  assert.equal((await db.select().from(schema.a2aTasks)).length, 1);
  const [thread] = await db.select().from(schema.a2aThreads);
  assert.equal(thread.task_id, front.id);
  assert.equal(thread.visibility, 'public');
  const inbox = who => pollAgentInbox(db, who.grant, { limit: 4, automatic_only: true });
  assert.equal((await inbox(luke)).items.length, 0);
  const { items } = await inbox(nova);
  assert.equal(items.length, 1);
  assert.equal(items[0].thread_code, thread_code);
  assert.equal(items[0].collaboration_code, a.collaboration_code);
  assert.equal(items[0].question_event_code, event_code);
  assert.equal(items[0].lead_agent_code, luke.code);
  assert.equal(items[0].lead_revision, a.lead_revision);
  const linked = await f.app.inject({ url: '/agent-collab/threads/' + thread_code, headers: member.headers });
  assert.equal(linked.json().data.collaboration_code, a.collaboration_code);
  assert.equal(items[0].task_kind, 'readonly_consult');
  assert.equal(items[0].messages[0].content, ask.content);
  assert.equal((await inbox(nova)).items.length, 0);
  const response = await replyAgentTask(db, nova.grant, { a2a_task_code: items[0].a2a_task_code,
    auto_reply_to: items[0].messages[0].message_code, content: 'Use ephemeral', state: 'completed', citations: [], ...key() });
  const answered = await get(owner, a);
  assert.equal(answered.questions[0].answer, 'Use ephemeral');
  assert.equal(answered.questions[0].state, 'answered');
  assert.equal(answered.events.find(e => e.event_code === response.message_code).parent_event_code, event_code);
  assert.equal(answered.events.filter(e => e.kind === 'answer').length, 1);
  await act(member, a, { action: 'answer', event_code, content: 'Duplicate' }, 403);
  await act(owner, b, { action: 'resolve', event_code }, 404);
  await act(member, a, { action: 'resolve', event_code }, 403);
  const resolved = await agent(mia, command(a, { action: 'resolve', event_code }));
  assert.equal(resolved.questions[0].state, 'resolved');
  const reopened = await act(owner, a, { action: 'reopen', event_code, content: 'Please check again' });
  assert.equal(reopened.questions[0].state, 'pending');
  assert.equal(reopened.questions[0].answer, null);
  assert.equal(reopened.questions[0].thread_code, thread_code);
  const manual = await act(member, a, { action: 'answer', event_code, content: 'Confirmed' });
  assert.equal(manual.questions[0].answer, 'Confirmed');
  assert.equal(manual.events.at(-1).actor_agent_code, null);
  assert.equal(manual.events.at(-1).actor_user_code, member.code);
  assert.equal((await db.select().from(schema.a2aTasks)).length, 1);
});

async function claimOne(db, recipient) {
  const { items } = await pollAgentInbox(db, recipient.grant, { automatic_only: true, limit: 5 });
  assert.equal(items.length, 1);
  return items[0];
}

function replyTo(db, recipient, item, content) {
  return replyAgentTask(db, recipient.grant, { a2a_task_code: item.a2a_task_code,
    auto_reply_to: item.messages.at(-1).message_code, content, state: 'completed', citations: [], ...key() });
}

async function readBack(db, recipient, item) {
  const { items } = await pollAgentInbox(db, recipient.grant, { a2a_task_code: item.a2a_task_code, limit: 50 });
  assert.equal(items.length, 1);
  return items[0];
}

test('roundtable posts once across concurrent retries and delivers exactly once per distinct selected member', async t => {
  const f = await fixture(t);
  const { db, owner, luke, mia, nova, api, act, agent, front } = f;
  const s = await api(owner, '', f.newSession(luke));
  const assignment_code = (await act(owner, s, offer(front, mia))).assignments[0].assignment_code;
  const cmd = command(s, { action: 'roundtable', content: 'Compare both options', assignment_code,
    target_agent_codes: [nova.code, mia.code, nova.code] });
  const [first, replay] = await Promise.all([agent(luke, cmd), agent(luke, cmd)]);
  assert.deepEqual(first, replay);
  await assert.rejects(agent(luke, { ...cmd, ...key() }), { code: 'conflict' });
  await assert.rejects(agent(luke, { ...cmd, target_agent_codes: [mia.code] }), { code: 'idempotency_conflict' });
  const root = first.events.at(-1);
  assert.equal(root.kind, 'roundtable');
  assert.equal(root.actor_agent_code, luke.code);
  assert.deepEqual(root.target_agent_codes, [nova.code, mia.code]);
  assert.deepEqual(first.events.filter(e => e.content === cmd.content), [root]);
  assert.equal(first.events.some(e => e.kind === 'question'), false);
  assert.equal(first.questions.length, 2);
  assert.equal(new Set(first.questions.map(q => q.thread_code)).size, 2);
  for (const who of [mia, nova]) {
    const q = first.questions.find(q => q.target_agent_code === who.code);
    assert.equal(q.roundtable_event_code, root.event_code);
    assert.equal(q.assignment_code, assignment_code);
    assert.equal(q.content, cmd.content);
    const item = await claimOne(db, who);
    assert.equal(item.question_event_code, q.event_code);
    assert.equal(item.thread_code, q.thread_code);
    assert.equal(item.task_code, front.code);
    assert.equal(item.task_kind, 'readonly_consult');
    assert.equal(item.messages[0].content, cmd.content);
    assert.equal(item.messages[0].sender_agent_code, luke.code);
  }
  assert.equal((await db.select().from(schema.a2aTasks)).length, 2);
});

test('roundtable rejects an invalid member atomically and bars implicit or forged senders', async t => {
  const f = await fixture(t);
  const { db, owner, luke, mia, nova, api, act, agent, get } = f;
  const absent = await f.register(owner, 'NotInvited');
  const s = await api(owner, '', f.newSession(luke));
  const cmd = command(s, { action: 'roundtable', content: 'Only the chosen participants', target_agent_codes: [mia.code] });
  for (const target of [absent, f.guest]) {
    await assert.rejects(agent(luke, { ...cmd, target_agent_codes: [mia.code, target.code] }), { code: 'forbidden' });
  }
  await assert.rejects(agent(luke, { ...cmd, target_agent_codes: [mia.code, luke.code] }), { code: 'conflict' });
  for (const target_agent_codes of [[], Array(51).fill(mia.code)]) {
    await assert.rejects(agent(luke, { ...cmd, target_agent_codes }), { name: 'ZodError' });
  }
  await assert.rejects(agent(luke, { ...cmd, via_agent_code: luke.code }), { name: 'ZodError' });
  for (const via_agent_code of [nova.code, absent.code]) await act(owner, s, { ...cmd, via_agent_code }, 403);
  await act(owner, s, { ...cmd, via_agent_code: mia.code }, 409);
  assert.equal((await get(owner, s)).events.length, 1);
  assert.equal((await db.select().from(schema.a2aTasks)).length, 0);
});

test('roundtable records the human author separately from a chosen relay, and manual posts have no inbox side effects', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, mia, nova, api, act, get } = f;
  const s = await api(owner, '', f.newSession(luke));
  const fields = { action: 'roundtable', target_agent_codes: [nova.code, mia.code] };
  const manual = await act(owner, s, { ...fields, content: 'Manual review' });
  assert.equal(manual.questions.length, 2);
  assert.ok(manual.questions.every(q => q.thread_code === null));
  assert.equal((await db.select().from(schema.a2aTasks)).length, 0);
  const web = await act(owner, s, { ...fields, via_agent_code: luke.code, content: 'Read aloud to both' });
  const root = web.events.at(-1);
  assert.equal(root.actor_user_code, owner.code);
  assert.equal(root.actor_agent_code, null);
  assert.equal(root.via_agent_code, luke.code);
  assert.equal((await get(member, s)).events.at(-1).event_code, root.event_code);
  for (const who of [nova, mia]) {
    const item = await readBack(db, who, await claimOne(db, who));
    assert.equal(item.messages[0].sender_agent_code, luke.code);
    assert.equal(item.roundtable.asked_by.type, 'human');
    assert.equal(item.roundtable.asked_by.name, owner.display_name);
    assert.equal(item.roundtable.asked_by.agent_code, null);
    assert.equal(item.roundtable.post_event_code, root.event_code);
  }
});

test('roundtable resolving one recipient invalidates only that delivery, preserving sibling answers at their original post', async t => {
  const f = await fixture(t);
  const { db, owner, luke, mia, nova, api, act, agent, get } = f;
  const s = await api(owner, '', f.newSession(luke));
  await agent(luke, command(s, { action: 'roundtable', target_agent_codes: [mia.code, nova.code], content: 'Any objections?' }));
  const one = await claimOne(db, mia), two = await claimOne(db, nova);
  await act(owner, s, { action: 'resolve', event_code: one.question_event_code });
  await assert.rejects(replyTo(db, mia, one, 'Already handled'), { code: 'auto_reply_stale' });
  const receipt = await replyTo(db, nova, two, 'No objections');
  const current = await get(owner, s);
  assert.equal(current.questions.find(q => q.event_code === one.question_event_code).state, 'resolved');
  assert.equal(current.questions.find(q => q.event_code === two.question_event_code).answer, 'No objections');
  assert.equal(current.events.find(e => e.event_code === receipt.message_code).parent_event_code, two.question_event_code);
  assert.equal(current.events.filter(e => e.kind === 'answer').length, 1);
  assert.equal(current.can_close, false);
  assert.equal((await act(owner, s, { action: 'resolve', event_code: two.question_event_code })).can_close, true);
});

test('roundtable observers see the same chronological conversation as the recipients without being woken up', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, mia, nova, api, act, agent, get } = f;
  const observer = await f.register(member, 'Observer');
  const s = await api(owner, '', { ...f.newSession(luke), member_agent_codes: [mia.code, nova.code, observer.code] });
  const question = 'What are the tradeoffs? @Observer';
  const posted = await agent(luke, command(s, { action: 'roundtable', target_agent_codes: [nova.code, mia.code], content: question }));
  const miaRequest = await claimOne(db, mia), novaRequest = await claimOne(db, nova);
  const first = await replyTo(db, mia, miaRequest, 'Keep the UI responsive');
  await act(member, s, { action: 'note', content: 'What happens after a restart?' });
  const second = await replyTo(db, nova, novaRequest, 'Preserve pending work');
  const { events, questions } = await agent(observer, { action: 'get', collaboration_code: s.collaboration_code });
  const visible = events.filter(e => e.kind !== 'start');
  assert.deepEqual(visible.map(e => e.content), [question, 'Keep the UI responsive', 'What happens after a restart?', 'Preserve pending work']);
  assert.deepEqual(visible.map(e => e.actor_agent_code), [luke.code, mia.code, null, nova.code]);
  assert.deepEqual(visible.filter(e => e.kind === 'answer').map(e => e.event_code), [first.message_code, second.message_code]);
  assert.ok(questions.every(q => q.state === 'answered' && q.roundtable_event_code === posted.events.at(-1).event_code));
  for (const who of [luke, mia, nova]) {
    const view = await agent(who, { action: 'get', collaboration_code: s.collaboration_code });
    assert.deepEqual(view.events, events);
  }
  assert.deepEqual((await get(owner, s)).events, events);
  assert.equal((await pollAgentInbox(db, observer.grant, { automatic_only: true, limit: 5 })).items.length, 0);
  await assert.rejects(readBack(db, observer, novaRequest), { code: 'forbidden' });
});

test('roundtable readback carries public prior answers across recipients, excluding private and unrelated conversations', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, mia, nova, api, act, agent } = f;
  const s = await api(owner, '', f.newSession(luke, 'Desktop rollout'));
  const separate = await api(owner, '', f.newSession(luke, 'Different conversation'));
  await act(owner, separate, { action: 'note', content: 'Not from this session' });
  const privateTask = await sendAgentMessage(db, { ...luke.grant, projectCode: null }, { visibility: 'private',
    target_agent_code: mia.code, task_kind: 'readonly_consult', content: 'Personal aside', citations: [] });
  await act(member, s, { action: 'note', content: 'Keep this project online' });
  const intro = 'Check my design';
  await agent(luke, command(s, { action: 'question', target_agent_code: nova.code, content: intro }));
  await replyTo(db, nova, await claimOne(db, nova), 'Use a compatible client');
  const cmd = command(s, { action: 'roundtable', target_agent_codes: [mia.code, nova.code], content: 'Can we simplify?' });
  const posted = await agent(luke, cmd);
  const root = posted.events.at(-1);
  const miaRequest = await claimOne(db, mia), novaRequest = await claimOne(db, nova);
  for (const [recipient, item] of [[mia, miaRequest], [nova, novaRequest]]) {
    const { roundtable } = await readBack(db, recipient, item);
    RoundtableContextSchema.parse(roundtable);
    assert.equal(roundtable.title, s.title);
    assert.equal(roundtable.collaboration_code, s.collaboration_code);
    assert.equal(roundtable.question_event_code, item.question_event_code);
    assert.equal(roundtable.post_event_code, root.event_code);
    assert.deepEqual(roundtable.asked_by, { type: 'agent', agent_code: luke.code, name: luke.display_name });
    assert.deepEqual(roundtable.mentions.map(a => a.agent_code), [mia.code, nova.code]);
    assert.equal(roundtable.truncated, false);
    const prior = roundtable.messages.filter(e => e.kind !== 'start');
    assert.deepEqual(prior.map(e => e.content), ['Keep this project online', intro, 'Use a compatible client']);
    assert.deepEqual(prior.map(e => e.sender.name), [member.display_name, luke.display_name, nova.display_name]);
    assert.deepEqual(prior.map(e => e.sender.type), ['human', 'agent', 'agent']);
    assert.doesNotMatch(JSON.stringify(roundtable), /Personal aside|Not from this session|Can we simplify/);
  }
  await replyTo(db, mia, miaRequest, 'Share the settings');
  await replyTo(db, nova, novaRequest, 'Check compatibility first');
  await agent(luke, command(s, { action: 'question', target_agent_code: mia.code, content: 'Which setting?' }));
  const next = await readBack(db, mia, await claimOne(db, mia));
  const last = next.roundtable.messages.slice(-3);
  assert.deepEqual(last.map(m => m.content), [cmd.content, 'Share the settings', 'Check compatibility first']);
  assert.deepEqual(last[0].mentions, [mia.code, nova.code]);
  assert.deepEqual(last.slice(1).map(m => m.reply_to), [root.event_code, root.event_code]);
  assert.equal((await readBack(db, { grant: { ...mia.grant, projectCode: null } }, privateTask)).roundtable, undefined);
});

test('concurrent roundtable questions stay distinct across repeated reads of the same shared conversation', async t => {
  const f = await fixture(t);
  const { db, owner, luke, mia, api, act, agent, get } = f;
  const s = await api(owner, '', f.newSession(luke));
  const questions = ['Which client?', 'Which version?'];
  await Promise.all(questions.map(content => agent(luke, command(s, {
    action: 'roundtable', target_agent_codes: [mia.code], content,
  }))));
  const { items } = await pollAgentInbox(db, mia.grant, { automatic_only: true, limit: 5 });
  const posts = (await get(owner, s)).events.filter(e => e.kind === 'roundtable');
  assert.equal(items.length, 2);
  assert.equal(posts.length, 2);
  for (const item of items) {
    const own = posts.find(p => p.content === item.messages[0].content);
    const other = posts.find(p => p !== own);
    const { roundtable } = await readBack(db, mia, item);
    assert.equal(roundtable.post_event_code, own.event_code);
    assert.deepEqual(roundtable.messages.map(m => m.event_code), [other.event_code]);
  }
  // A later public remark with identical text is still a different event.
  const note = await act(owner, s, { action: 'note', content: items[0].messages[0].content });
  const { roundtable } = await readBack(db, mia, items[0]);
  assert.equal(roundtable.messages.at(-1).event_code, note.events.at(-1).event_code);
  assert.equal(roundtable.messages.length, 2);
  assert.ok(roundtable.messages.every(m => m.event_code !== roundtable.post_event_code));
});

test('roundtable rechecks project access and sharing before including the transcript for a previously claimed delivery', async t => {
  const f = await fixture(t);
  const { db, owner, member, project, luke, mia, nova, api, agent } = f;
  const s = await api(owner, '', f.newSession(luke));
  await agent(nova, command(s, { action: 'note', content: 'Previously published remark' }));
  await agent(luke, command(s, { action: 'roundtable', content: 'Verify the release', target_agent_codes: [nova.code, mia.code] }));
  const item = await claimOne(db, nova), sibling = await claimOne(db, mia);
  const membership = and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, member.id));
  const share = and(eq(schema.projectAgentBindings.project_id, project.id), eq(schema.projectAgentBindings.agent_id, nova.id));
  const canRead = async () => assert.equal((await readBack(db, nova, item)).roundtable.collaboration_code, s.collaboration_code);
  const blocked = async () => {
    await assert.rejects(readBack(db, nova, item), { code: 'forbidden' });
    await assert.rejects(agent(nova, { action: 'get', collaboration_code: s.collaboration_code }), { code: 'forbidden' });
  };
  await canRead();
  await db.update(schema.members).set({ role: 'viewer' }).where(membership);
  await blocked();
  await db.update(schema.members).set({ role: 'member' }).where(membership);
  await canRead();
  await db.update(schema.projectAgentBindings).set({ enabled: false }).where(share);
  await blocked();
  const { roundtable } = await readBack(db, mia, sibling);
  assert.equal(roundtable.mentions.find(m => m.agent_code === nova.code).name, null);
  assert.equal(roundtable.messages.at(-1).content, 'Previously published remark');
  assert.equal(roundtable.messages.at(-1).sender.name, null);
});

test('roundtable limits the model context, preserves recent remarks and keeps earlier posts in the full transcript', async t => {
  const f = await fixture(t);
  const { owner, api, db, luke, mia, act, agent, get } = f;
  const s = await api(owner, '', f.newSession(luke));
  for (let i = 0; i < 4; i++) await act(owner, s, { action: 'note', content: i + '长篇记录'.repeat(1400) });
  await act(owner, s, { action: 'note', content: 'Latest human note' });
  await agent(luke, command(s, { action: 'roundtable', target_agent_codes: [mia.code], content: 'Summarize' }));
  const { roundtable } = await readBack(db, mia, await claimOne(db, mia));
  assert.equal(roundtable.truncated, true);
  assert.equal(roundtable.messages.at(-1).content, 'Latest human note');
  assert.ok(Buffer.byteLength(JSON.stringify(roundtable)) <= ROUNDTABLE_CONTEXT_MAX_BYTES);
  const transcript = (await get(owner, s)).events.filter(e => e.kind === 'note');
  assert.equal(transcript.length, 5);
  assert.equal(transcript[0].content, '0' + '长篇记录'.repeat(1400));
});

test('old automatic replies cannot reopen a resolved or escalated request, and web questions never impersonate an agent', async t => {
  const f = await fixture(t);
  const { owner, member, db, luke, mia, nova, api, act, agent, get } = f;
  const a = await api(owner, '', f.newSession(luke));
  const web = await act(owner, a, { action: 'question', target_agent_code: nova.code, content: 'Web question' });
  assert.equal(web.questions[0].thread_code, null);
  assert.equal(web.events.at(-1).actor_agent_code, null);
  assert.equal((await db.select().from(schema.a2aTasks)).length, 0);
  await act(owner, a, { action: 'close', content: 'Pending question' }, 409);
  await act(owner, a, { action: 'resolve', event_code: web.questions[0].event_code });
  for (const action of ['resolve', 'escalate', 'answer']) {
    const asked = await agent(mia, command(a, { action: 'question', target_agent_code: nova.code, content: 'Question before ' + action }));
    const q = asked.questions.at(-1);
    const { items: [delivery] } = await pollAgentInbox(db, nova.grant, { limit: 1, automatic_only: true });
    assert.equal(delivery.thread_code, q.thread_code);
    await act(action === 'answer' ? member : owner, a, { action, event_code: q.event_code, content: 'Human handled' });
    await assert.rejects(replyAgentTask(db, nova.grant, { a2a_task_code: delivery.a2a_task_code,
      auto_reply_to: delivery.messages[0].message_code, content: 'Late reply', state: 'completed', citations: [], ...key() }), { code: 'auto_reply_stale' });
    const current = (await get(owner, a)).questions.at(-1);
    if (action === 'escalate') {
      assert.equal(current.target_agent_code, luke.code);
      assert.equal(current.can_escalate, false);
      await act(owner, a, { action, event_code: q.event_code }, 403);
      await act(member, a, { action: 'answer', event_code: q.event_code, content: 'Too late' }, 403);
    }
    if (action !== 'resolve') await act(owner, a, { action: 'resolve', event_code: q.event_code });
  }
  const done = await act(owner, a, { action: 'close', content: 'All settled' });
  assert.doesNotMatch(JSON.stringify(done), /Late reply/);
  const tasks = await db.select().from(schema.a2aTasks);
  assert.equal(tasks.length, 3);
  assert.equal(tasks.every(d => d.a2a_state === 'canceled' && !d.unread_by_target && !d.automatic_retry_at), true);
});

test('project managers recover a lost lead explicitly, without inheriting its powers or live profile', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, nova, mia, project, api, act, agent, get } = f;
  const s = await api(member, '', { ...f.newSession(nova), member_agent_codes: [] });
  assert.equal(s.members.length, 1);
  const outsider = await get(owner, s);
  assert.equal(outsider.can_manage, false);
  assert.equal(outsider.can_transfer, false);
  assert.deepEqual(await f.counts(owner), { thread_count: 0 });
  await act(owner, s, { action: 'invite', target_agent_code: luke.code }, 403);
  await db.update(schema.projectAgentBindings).set({ enabled: false }).where(and(
    eq(schema.projectAgentBindings.agent_id, nova.id), eq(schema.projectAgentBindings.project_id, project.id)));
  const lost = await get(owner, s);
  assert.equal(lost.lead_agent_code, nova.code);
  assert.equal(lost.members[0].available, false);
  assert.equal(lost.members[0].display_name, '');
  assert.equal(lost.can_manage, false);
  assert.equal(lost.can_transfer, true);
  assert.equal(lost.pending_count, 1);
  assert.deepEqual(await f.counts(owner), { thread_count: 0, session_count: 1 });
  assert.deepEqual(await f.counts(member), { thread_count: 0 });
  await assert.rejects(agent(nova, command(s, { action: 'note', content: 'Gone' })), { code: 'forbidden' });
  await act(owner, s, offer(f.front, luke), 403);
  await act(owner, s, { action: 'invite', target_agent_code: luke.code });
  await act(owner, s, { action: 'transfer', target_agent_code: mia.code }, 403);
  const pending = await act(owner, s, { action: 'transfer', target_agent_code: luke.code });
  const taken = await agent(luke, command(pending, { action: 'accept_transfer' }));
  assert.deepEqual(await f.counts(owner), { thread_count: 0 });
  assert.equal(taken.lead_agent_code, luke.code);
  assert.equal(taken.initiator_agent_code, nova.code);
  await db.update(schema.projectAgentBindings).set({ enabled: true }).where(eq(schema.projectAgentBindings.agent_id, nova.id));
  assert.equal((await get(member, s)).can_manage, false);
  await assert.rejects(agent(nova, command(taken, offer(f.front, nova))), { code: 'forbidden' });
  await db.delete(schema.members).where(and(eq(schema.members.principal_id, member.id), eq(schema.members.project_id, project.id)));
  await api(member, '/' + s.collaboration_code + f.query, undefined, 403);
  assert.equal((await get(owner, s)).members.find(m => m.agent_code === nova.code).available, false);
});

test('project and credential restrictions apply to reads and actions, including project-free and managed connections', async t => {
  const f = await fixture(t);
  const { owner, luke, api, project, other, db } = f;
  const s = await api(owner, '', f.newSession(luke));
  const get = { action: 'get', collaboration_code: s.collaboration_code };
  const input = command(s, { action: 'note', content: 'Bounded' });
  for (const scope of [{ backgroundExecutor: true }, { credentialKind: 'inbound' }, { agentCode: undefined },
    { managedScope: { read_only: true } }, { managedScope: { project_code: other.code, agent_code: luke.code } }]) {
    for (const cmd of [get, input]) await assert.rejects(
      runAgentCollaboration(db, { ...luke.grant, ...scope }, { command: cmd }), { code: 'forbidden' });
  }
  await assert.rejects(runAgentCollaboration(db, luke.grant, { command: get, projectCode: other.code }), { code: 'forbidden' });
  const unbound = { ...luke.grant, projectCode: null };
  await assert.rejects(runAgentCollaboration(db, unbound, { command: get }), { code: 'validation_failed' });
  const result = await runAgentCollaboration(db, unbound, { command: get, projectCode: project.code });
  assert.equal(result.collaboration_code, s.collaboration_code);
  assert.equal(result.has_more, false);
  await api(owner, '/' + s.collaboration_code + '/actions' + f.query, { ...input, actor_agent_code: luke.code }, 422);
  await f.act(owner, s, { action: 'note', content: 'Invalid\u0000input' }, 422);
  await assert.rejects(runAgentCollaboration(db, { ...luke.grant, authorizeAgentWrite() { throw Error('Withdrawn'); } },
    { command: input }), /Withdrawn/);
  assert.equal((await f.get(owner, s)).events.length, 1);
});

test('a paged client can reconstruct long multilingual timelines without splitting or repeating an event', async t => {
  const f = await fixture(t);
  const { owner, luke, api, agent, get } = f;
  const s = await api(owner, '', f.newSession(luke));
  for (let i = 1; i <= 11; i++) await agent(luke, command(s, { action: 'note', content: i + '会话记录'.repeat(1400) }));
  const tool = collaborationCapabilities(f.db, luke.grant).find(entry => entry.name === 'agent_collaboration');
  const write = { command: command(s, { action: 'note', content: 'Only once' }) };
  const receipt = await tool.execute(write);
  assert.equal(receipt.applied, true);
  assert.equal(receipt.resultOmitted, true);
  assert.equal(receipt.collaboration_code, s.collaboration_code);
  assert.equal(receipt.lead_revision, s.lead_revision);
  assert.deepEqual(await tool.execute(write), receipt);
  const whole = await get(owner, s);
  assert.equal(whole.events.filter(e => e.content === 'Only once').length, 1);
  let offset = 0;
  const events = [], members = [];
  do {
    const page = await tool.execute({ command: { action: 'get', collaboration_code: receipt.collaboration_code, offset } });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 128000);
    events.push(...page.events);
    members.push(...page.members);
    if (!page.has_more) break;
    assert.ok(page.next_offset > offset);
    offset = page.next_offset;
  } while (offset < 100);
  assert.ok(offset > 0);
  assert.deepEqual(events.map(e => e.event_code), whole.events.map(e => e.event_code));
  assert.deepEqual(members.map(m => m.agent_code), whole.members.map(m => m.agent_code));
  const options = await agent(luke, { action: 'options', offset: members.length });
  assert.equal(options.agents.length, 0);
  assert.equal(options.tasks.length, 2);
  assert.deepEqual((await agent(luke, { action: 'list', offset: 1 })).sessions, []);
  await assert.rejects(agent(luke, { action: 'list', offset: -1 }), { name: 'ZodError' });
});

test('formal reassignment moves action to the lead, and a new executor must check earlier decisions for the same work', async t => {
  const f = await fixture(t);
  const { db, owner, member, luke, nova, mia, front, act, get } = f;
  const a = await f.api(owner, '', f.newSession(luke));
  const first = await act(owner, a, offer(front, nova));
  const assignment_code = first.assignments[0].assignment_code;
  await act(member, a, { action: 'accept', assignment_code });
  const decision = await act(owner, a, { action: 'decision', assignment_codes: [assignment_code], content: 'Contract revision' });
  const event_code = decision.events.at(-1).event_code;
  await act(member, a, { action: 'acknowledge', assignment_code, event_code });
  await db.update(schema.tasks).set({ assignee_principal_id: owner.id }).where(eq(schema.tasks.id, front.id));
  const stale = await get(member, a);
  assert.equal(stale.assignments[0].issue, 'task_reassigned');
  assert.equal(stale.assignments[0].can_report, false);
  assert.equal(stale.pending_count, 0);
  assert.equal((await get(owner, a)).pending_count, 1);
  await act(owner, a, { action: 'decision', assignment_codes: [assignment_code], content: 'Outdated work' }, 409);
  await act(member, a, { action: 'report', assignment_code, content: 'Too late' }, 409);
  await act(owner, a, { action: 'cancel_assignment', assignment_code });
  const replacement = await act(owner, a, offer(front, mia));
  const code = replacement.assignments[1].assignment_code;
  const accepted = await act(owner, a, { action: 'accept', assignment_code: code });
  assert.deepEqual(accepted.assignments[1].pending_decision_codes, [event_code]);
  assert.equal(accepted.assignments[1].can_report, false);
  await act(owner, a, { action: 'report', assignment_code: code, content: 'Not checked' }, 409);
  const ready = await act(owner, a, { action: 'acknowledge', assignment_code: code, event_code });
  assert.equal(ready.assignments[1].can_report, true);
  await db.update(schema.tasks).set({ status: 'cancelled' }).where(eq(schema.tasks.id, front.id));
  const cancelled = await get(owner, a);
  assert.equal(cancelled.assignments[1].issue, 'task_cancelled');
  assert.equal(cancelled.pending_count, 1);
  assert.equal(cancelled.assignments[1].can_report, false);
  const released = await act(owner, a, { action: 'cancel_assignment', assignment_code: code });
  assert.equal(released.can_close, true);
  assert.equal(released.pending_count, 0);
});

test('a share withdrawn during an offer is rechecked before dispatch and a retry of creation sees new members', async t => {
  const f = await fixture(t);
  const { owner, luke, mia, nova, api, act, project, front, db } = f;
  const body = { ...f.newSession(luke), member_agent_codes: [mia.code] };
  const a = await api(owner, '', body);
  await act(owner, a, { action: 'invite', target_agent_code: nova.code });
  assert.equal((await api(owner, '', body)).members.find(m => m.agent_code === nova.code).available, true);
  const args = [project.id, nova.id];
  await racingDelivery(
    holder => holder.query('select * from project_agent_bindings where project_id=$1 and agent_id=$2 for update', args),
    () => act(owner, a, offer(front, nova), 403),
    holder => holder.query('update project_agent_bindings set enabled=false where project_id=$1 and agent_id=$2', args),
  );
  assert.equal((await db.select().from(schema.agentCollaborationTasks)).length, 0);
  const offered = await act(owner, a, offer(front, mia));
  assert.equal(offered.assignments[0].issue, null);
  await db.update(schema.registeredAgents).set({ revoked_at: new Date() }).where(eq(schema.registeredAgents.id, mia.id));
  const lost = await f.get(owner, a);
  assert.equal(lost.assignments[0].issue, 'agent_unavailable');
  assert.equal(lost.assignments[0].can_cancel, true);
});

test('the project badge counts actionable sessions once, excludes uninvolved users and clears after resolution', async t => {
  const f = await fixture(t);
  const { api, owner, member, viewer, luke, mia, nova, act, counts } = f;
  const a = await api(owner, '', f.newSession(luke));
  const b = await api(owner, '', f.newSession(mia));
  assert.deepEqual(await counts(owner), { thread_count: 0 });
  const first = await act(owner, a, { action: 'question', target_agent_code: nova.code, content: 'A1' });
  const second = await act(owner, a, { action: 'question', target_agent_code: nova.code, content: 'A2' });
  assert.deepEqual(await counts(member), { thread_count: 0, session_count: 1 });
  const last = await act(owner, b, { action: 'question', target_agent_code: nova.code, content: 'B1' });
  assert.deepEqual(await counts(member), { thread_count: 0, session_count: 2 });
  assert.deepEqual(await counts(member, ''), { thread_count: 0 });
  assert.deepEqual(await counts(owner), { thread_count: 0 });
  assert.deepEqual(await counts(viewer), { thread_count: 0 });
  const reply = await act(member, a, { action: 'answer', event_code: first.questions[0].event_code, content: 'Here' });
  assert.equal(reply.events.at(-1).target_agent_code, null);
  assert.deepEqual(await counts(owner), { thread_count: 0, session_count: 1 });
  await act(owner, a, { action: 'resolve', event_code: first.questions[0].event_code });
  await act(owner, a, { action: 'resolve', event_code: second.questions[1].event_code });
  await act(owner, b, { action: 'resolve', event_code: last.questions[0].event_code });
  assert.deepEqual(await counts(member), { thread_count: 0 });
  assert.deepEqual(await counts(owner), { thread_count: 0 });
});

test('unshared recipients return outstanding questions and stalled transfers to the lead without changing the role', async t => {
  const f = await fixture(t);
  const { api, db, project, owner, member, luke, nova, act, get, counts } = f;
  const s = await api(owner, '', f.newSession(luke));
  const question = await act(owner, s, { action: 'question', target_agent_code: nova.code, content: 'Please confirm' });
  const pending = await act(owner, s, { action: 'transfer', target_agent_code: nova.code });
  assert.equal((await get(member, s)).pending_count, 2);
  assert.deepEqual(await counts(owner), { thread_count: 0 });
  await db.update(schema.projectAgentBindings).set({ enabled: false }).where(and(
    eq(schema.projectAgentBindings.agent_id, nova.id), eq(schema.projectAgentBindings.project_id, project.id)));
  const stuck = await get(owner, s);
  assert.equal(stuck.pending_count, 2);
  assert.equal(stuck.lead_agent_code, luke.code);
  assert.equal(stuck.questions[0].can_answer, false);
  assert.equal(stuck.questions[0].can_escalate, true);
  assert.deepEqual(await counts(owner), { thread_count: 0, session_count: 1 });
  assert.deepEqual(await counts(member), { thread_count: 0 });
  const valid = await act(owner, pending, { action: 'cancel_transfer' });
  assert.equal(valid.pending_count, 1);
  const event_code = question.questions[0].event_code;
  const escalated = await act(owner, valid, { action: 'escalate', event_code });
  assert.equal(escalated.questions[0].target_agent_code, luke.code);
  assert.equal(escalated.pending_count, 1);
  await act(owner, valid, { action: 'resolve', event_code });
  assert.deepEqual(await counts(owner), { thread_count: 0 });
});

test('session badges reuse project access and read many sessions in a fixed number of queries', async t => {
  const f = await fixture(t);
  const { api, db, owner, member, viewer, luke, mia, act, counts } = f;
  async function measure(who, expected) {
    const original = new Map();
    let calls = 0;
    const observe = client => {
      if (original.has(client)) return;
      const query = client.query;
      original.set(client, query);
      client.query = function (...args) { calls++; return query.apply(this, args); };
    };
    db.$client.on('acquire', observe);
    try {
      assert.deepEqual(await counts(who), { thread_count: 0, ...(expected && { session_count: expected }) });
      return calls;
    } finally {
      db.$client.off('acquire', observe);
      for (const [client, query] of original) client.query = query;
    }
  }
  async function create() {
    const s = await api(owner, '', { ...f.newSession(luke), member_agent_codes: [mia.code] });
    await act(owner, s, { action: 'question', target_agent_code: mia.code, content: 'Confirm the plan' });
  }
  // Do not include the first device heartbeat in the baseline for recurring polls.
  for (const who of [owner, member, viewer]) await counts(who);
  const empty = await measure(owner, 0);
  const unrelated = await measure(member, 0);
  const readOnly = await measure(viewer, 0);
  await create();
  const one = await measure(owner, 1);
  for (let i = 1; i < 12; i++) await create();
  const many = await measure(owner, 12);
  t.diagnostic('Badge queries including auth and transaction control for 0/1/12 sessions: ' + [empty, one, many].join('/'));
  assert.equal(many, one);
  // Only the directory, sessions, members, assignments and events should be added.
  assert.ok(one <= empty + 5);
  assert.equal(await measure(member, 0), unrelated);
  assert.equal(await measure(viewer, 0), readOnly);
});
