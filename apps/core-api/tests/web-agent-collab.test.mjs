import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { hashPassword } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';
import { openWebAgentClient } from './web-agent-client.mjs';

test('the collaboration web client governs threads and reads adopted artifacts through the core HTTP API', async t => {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  const { api, network, login } = await openWebAgentClient(t, app);
  t.after(() => closeTestDb(db));
  const created_at = new Date().toISOString();
  const password = 'CollabBrowser123!';
  const password_hash = await hashPassword(password);
  const owner = await insertUser(db, { account: 'web.owner', display_name: 'Owner', password_hash, created_at });
  const member = await insertUser(db, { account: 'web.member', display_name: 'Reviewer', password_hash, created_at });
  const team = await insertTeam(db, { name: 'Collaboration', owner_principal_id: owner.id, created_at });
  const project = await insertProject(db, { name: 'Workbench', team_id: team.id, owner_principal_id: owner.id, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: member.id, role: 'member', display_name: member.display_name, created_at });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Workflow', created_at });
  const [task] = await db.insert(schema.tasks).values({
    feature_id: feature.id, title: 'Task to collect evidence', profile: 'builder', status: 'assigned', acceptance: '[]', base_snapshot: 5,
  }).returning();
  const [topic] = await db.insert(schema.requirementTopics).values({
    project_id: project.id, title: 'Planning', created_by: owner.id, created_at, updated_at: created_at,
  }).returning();
  const [personal, shared] = await db.insert(schema.a2aThreads).values([
    { a2a_context_id: randomUUID(), owner_principal_id: owner.id, visibility: 'private', title: 'Private design' },
    { a2a_context_id: randomUUID(), owner_principal_id: owner.id, visibility: 'public', title: 'Design review', status: 'awaiting_gate',
      project_id: project.id, task_id: task.id },
  ]).returning();
  const [requester, recipient] = await db.insert(schema.registeredAgents).values([owner, member].map(user => ({
    principal_id: user.id, handle: '@' + user.account, handle_key: user.account, display_name: user.display_name,
  }))).returning();
  await db.insert(schema.projectAgentBindings).values([requester, recipient].map(agent => ({
    project_id: project.id, agent_id: agent.id, created_by: agent.principal_id,
  })));
  const delegations = await db.insert(schema.a2aTasks).values([1, 2].map(() => ({ a2a_task_id: randomUUID(), thread_id: shared.id,
    requester_principal_id: owner.id, requester_agent_id: requester.id, target_principal_id: member.id, target_agent_id: recipient.id,
    task_kind: 'write_delegation', gate_status: 'pending', a2a_state: 'submitted', unread_by_target: false }))).returning();
  await db.insert(schema.a2aMessages).values([
    { thread_id: personal.id, kind: 'agent_message', sender_principal_id: owner.id, sender_agent_id: requester.id, content: 'private working notes' },
    ...delegations.map(delegation => ({ thread_id: shared.id, a2a_task_id: delegation.id, kind: 'agent_message',
      sender_principal_id: owner.id, sender_agent_id: requester.id, content: 'Check the design & approve' })),
  ]);
  let excerptCode;

  await t.test('public, private, pending, project, task and escaped search filters match the human session', async () => {
    await login(member.account, password);
    const matches = await network.listCollabThreads({ scope: 'pending', project: project.code, task: task.code, q: 'design & approve' });
    assert.deepEqual(matches.map(thread => thread.thread_code), [shared.code]);
    assert.deepEqual(await network.listCollabThreads({ scope: 'private' }), []);
    await assert.rejects(network.getCollabThread(personal.code), { status: 404 });
    const detail = await network.getCollabThread(matches[0].thread_code);
    assert.equal(detail.linked_task.task_code, task.code);
    assert.equal(detail.topology.edges[0].to_agent_code, recipient.code);
    assert.equal(detail.messages[0].delegation.can_viewer_decide_gate, true);
    assert.equal((await network.getTaskAgentCollabSummary(task.code)).pending_action_count, 2);
    const approved = await network.resolveDelegationGate(detail.messages[0].message_code, { decision: 'approve', note: 'Read the contract first' });
    assert.equal(approved.messages[0].delegation.gate_status, 'approved');
    assert.equal(approved.messages[0].delegation.gate_note, 'Read the contract first');
    assert.ok(approved.messages[0].delegation.gate_decided_at);
    assert.equal(approved.messages.at(-1).protocol_meta, 'gate.approved');
    await assert.rejects(network.resolveDelegationGate(detail.messages[0].message_code, { decision: 'reject' }), { status: 409 });
    const denied = await network.resolveDelegationGate(detail.messages[1].message_code, { decision: 'reject', note: 'Already assigned' });
    assert.equal(denied.messages[1].delegation.gate_status, 'rejected');
    assert.equal(denied.messages[1].delegation.gate_note, 'Already assigned');
    assert.equal(denied.messages.at(-1).protocol_meta, 'gate.rejected');
    assert.deepEqual(await network.listCollabThreads({ scope: 'pending', project: project.code, task: task.code }), []);
    for (const kind of ['ruling', 'note']) {
      const changed = await network.createThreadRuling(shared.code, { kind, content: 'Reviewed ' + kind });
      assert.equal(changed.messages.at(-1).kind, 'human_' + kind);
      assert.equal(changed.messages.at(-1).sender_user_code, member.code);
    }
  });

  await t.test('publishing returns a new project thread and preserves the private original', async () => {
    await login(owner.account, password);
    assert.deepEqual((await network.listCollabThreads({ scope: 'private' })).map(t => t.thread_code), [personal.code]);
    const destination = (await api.listProjects()).find(row => row.code === project.code);
    const [option] = await api.listTasks('', destination.code);
    const published = await network.publishPrivateExcerpt(personal.code, { project_code: destination.code, task_code: option.code,
      title: 'Published excerpt', summary_markdown: 'Share only this conclusion', citations: [] });
    excerptCode = published.thread_code;
    assert.notEqual(excerptCode, personal.code);
    assert.equal(published.visibility, 'public');
    assert.equal(published.task_code, task.code);
    assert.deepEqual(published.messages.map(message => message.content), ['Share only this conclusion']);
    assert.equal((await network.getCollabThread(personal.code)).excerpt_published_thread_code, excerptCode);
  });

  await t.test('each adoption returns a real artifact or curation receipt and is visible on a fresh read', async () => {
    await login(member.account, password);
    await assert.rejects(network.adoptThreadConclusion(excerptCode, { target: 'proposal', summary: 'Missing topic' }), { status: 422 });
    assert.deepEqual((await network.getCollabThread(excerptCode)).adopted_targets, []);
    const [topicOption] = await api.listRequirementTopics(project.code);
    const proposed = await network.adoptThreadConclusion(excerptCode, { target: 'proposal', topic_code: topicOption.topic_code, summary: 'Review this alternative' });
    const entry = (await api.getRequirementTopic(topic.code)).entries.find(row => row.entry_code === proposed.messages.at(-1).artifact_code);
    assert.equal(entry.source_entity_code, excerptCode);
    assert.equal(entry.content, 'Review this alternative');
    const evidenced = await network.adoptThreadConclusion(excerptCode, { target: 'evidence', task_code: task.code, summary: 'Observation for review' });
    const formalTask = await api.getTask(task.code);
    assert.equal(formalTask.status, task.status);
    assert.equal(formalTask.base_snapshot, task.base_snapshot);
    const [evidence] = formalTask.evidences;
    assert.equal(evidence.evidence_code, evidenced.messages.at(-1).artifact_code);
    assert.equal(evidence.report_uri, '/agent/collab?thread=' + excerptCode);
    assert.equal(evidence.result, 'inconclusive');
    const curated = await network.adoptThreadConclusion(excerptCode, { target: 'experience', summary: 'Curate this observation' });
    const receipt = curated.messages.at(-1);
    const [audit] = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.code, receipt.artifact_code));
    assert.equal(audit.action, 'a2a.adopt.experience');
    assert.equal(audit.principal_id, member.id);
    assert.equal(receipt.protocol_meta, 'adopt.experience');
    const summary = await network.getTaskAgentCollabSummary(task.code);
    assert.equal(summary.public_thread_count, 2);
    assert.equal(summary.pending_action_count, 0);
    assert.equal(summary.latest_thread_code, excerptCode);
    assert.deepEqual((await network.getCollabThread(excerptCode)).adopted_targets.sort(), ['evidence', 'experience', 'proposal']);
  });

  await t.test('a historical topicless receipt can be attached to a real topic exactly once', async () => {
    await db.update(schema.a2aThreads).set({ adopted_targets_json: ['proposal'] }).where(eq(schema.a2aThreads.id, shared.id));
    const [receipt] = await db.insert(schema.auditEvents).values({ principal_id: member.id, entity_type: 'a2a_thread',
      entity_id: shared.id, base_snapshot: 0, action: 'a2a.adopt.proposal', payload: '{"target":"proposal","artifact_code":null}' }).returning();
    await db.insert(schema.a2aMessages).values({ thread_id: shared.id, kind: 'system_event', sender_principal_id: member.id,
      content: 'Old proposal receipt', protocol_meta: 'adopt.proposal', artifact_title: '采纳回执', artifact_code: receipt.code });
    const input = { target: 'proposal', topic_code: topic.code, summary: 'Attach the historical finding' };
    const attached = await network.adoptThreadConclusion(shared.code, input);
    const artifact = attached.messages.at(-1);
    assert.equal(artifact.artifact_title, '议题提案');
    assert.ok((await api.getRequirementTopic(topic.code)).entries.some(entry => entry.entry_code === artifact.artifact_code));
    await assert.rejects(network.adoptThreadConclusion(shared.code, input), { status: 409 });
  });
});
