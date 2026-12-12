import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createRequirementUseCases } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

test('revisions to either linked requirement reach the task and its dependent conversation, while a pending gate stays closed', async t => {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const created_at = new Date().toISOString();
  const owner = await insertUser(db, { account: 'drift.owner', display_name: 'Owner', created_at });
  const team = await insertTeam(db, { name: 'Drift', created_at });
  const project = await insertProject(db, { name: 'A2A', team_id: team.id, created_at });
  await insertProjectMember(db, { project_id: project.id, principal_id: owner.id, role: 'owner', display_name: 'Owner', created_at });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Contract', created_at });
  const requirements = createRequirementUseCases(db);
  const links = [];
  for (const title of ['Ledger format', 'Revision references']) {
    const result = await requirements.createRequirement({ principalCode: owner.code, featureCode: feature.code, title, body: 'First revision' });
    assert.ok(result.ok, JSON.stringify(result));
    const [requirement] = await db.select().from(schema.requirements).where(eq(schema.requirements.title, title));
    links.push(requirement);
  }
  const tasks = await db.insert(schema.tasks).values(['Upstream', 'Dependent', 'Unrelated'].map((title, index) => ({
    feature_id: feature.id, title, profile: 'builder', status: 'assigned', acceptance: '[]', base_snapshot: 1,
    requirement_id: index === 0 ? links[0].id : null,
  }))).returning();
  await db.insert(schema.taskRequirements).values(links.map((req, order) => ({
    task_id: tasks[0].id, requirement_id: req.id, sort_order: order,
  })));
  await db.insert(schema.taskDependencies).values({ task_id: tasks[1].id, depends_on_task_id: tasks[0].id });
  const [agent] = await db.insert(schema.registeredAgents).values({
    principal_id: owner.id, handle_key: 'drift', handle: 'drift', display_name: 'Reviewer',
  }).returning();
  const threads = [];
  for (const formal of tasks) {
    const [thread] = await db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'public',
      owner_principal_id: owner.id, project_id: project.id, task_id: formal.id, title: formal.title }).returning();
    threads.push(thread);
    await db.insert(schema.a2aTasks).values(['pending', 'not_required'].map(gate => ({ a2a_task_id: randomUUID(),
      thread_id: thread.id, requester_principal_id: owner.id, requester_agent_id: agent.id, target_principal_id: owner.id,
      target_agent_id: agent.id, task_kind: gate === 'pending' ? 'write_delegation' : 'readonly_consult', gate_status: gate, unread_by_target: false })));
  }
  for (const requirement of links) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const revised = await requirements.updateRequirement({ principalCode: owner.code, requirementCode: requirement.code, body: 'Second revision' });
      assert.ok(revised.ok, JSON.stringify(revised));
    }
  }
  for (const [index, thread] of threads.entries()) {
    const messages = await db.select().from(schema.a2aMessages).where(eq(schema.a2aMessages.thread_id, thread.id));
    assert.equal(messages.length, index === 2 ? 0 : 2);
    if (index !== 2) assert.deepEqual(new Set(messages.map(m => m.content)), new Set(links.map(r => 'Upstream Drift · ' + r.code + ' · r2')));
    const delegates = await db.select().from(schema.a2aTasks).where(eq(schema.a2aTasks.thread_id, thread.id));
    for (const d of delegates) assert.equal(d.unread_by_target, index !== 2 && d.gate_status === 'not_required');
  }
});
