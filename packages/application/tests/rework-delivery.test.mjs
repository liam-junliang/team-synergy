import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import {
  createDefectUseCases, createProjectStructureUseCases, createProjectUseCases, createVerificationUseCases,
} from '../dist/index.js';
import { insertFeature, insertTask, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function onHolder(holder) {
  const tx = drizzle(holder, { schema });
  tx.transaction = work => work(tx);
  return tx;
}

async function setup() {
  const { db } = fixture;
  const { project, users } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
  ] });
  const owner = users.owner;
  const principalCode = owner.code;
  const access = { principalCode, projectCode: project.code };
  const projectRow = { project_id: project.id, created_at: 't0', updated_at: 't0' };
  const [phase] = await db.insert(schema.projectPhases).values({ ...projectRow, name: 'Pilot' }).returning();
  const [milestone] = await db.insert(schema.projectMilestones).values({
    ...projectRow, phase_id: phase.id, name: 'Launch', start_date: '2026-08-01', target_date: '2026-08-31',
  }).returning();
  const feature = await insertFeature(db, { projectId: project.id, milestoneId: milestone.id, title: 'Export' });
  const [defect] = await db.insert(schema.defects).values({
    feature_id: feature.id, title: 'Wrong CSV', description: 'Missing values', severity: 'medium',
    status: 'triaged', reported_by: owner.id,
  }).returning();
  const acceptance = [{ id: 'AC-1', text: 'Export includes all values' }];
  const task = await insertTask(db, { featureId: feature.id, title: 'Original', profile: 'builder', acceptance,
    status: 'verified', source: 'defect-fix', defectId: defect.id });
  const repair = { source: 'defect-fix', defectCode: defect.code };
  const create = (input = {}, store = db) => createProjectUseCases(store).createTask({
    principalCode, featureCode: feature.code, title: 'Follow-up', profile: 'builder', acceptance, source: 'ad-hoc', ...input,
  });
  const close = (store = db, taskCode = task.code) => createVerificationUseCases(store).closeTask({ principalCode, taskCode, baseSnapshot: 0 });
  const edit = async input => success(await createProjectUseCases(db).updateFeature({ principalCode, featureCode: feature.code, ...input }));
  const structure = createProjectStructureUseCases(db);
  const complete = () => structure.updateMilestone({ principalCode, milestoneCode: milestone.code, status: 'completed' });
  const summary = async () => success(await structure.listMilestones(access))[0];
  const status = async () => (await db.select().from(schema.features).where(eq(schema.features.id, feature.id)))[0].status;
  const events = () => db.select().from(schema.auditEvents).where(eq(schema.auditEvents.entity_type, 'feature')).orderBy(schema.auditEvents.id);
  return { db, owner, task, create, close, repair, edit, complete, summary, status, events };
}

test('failed retest opens a new round of work before the milestone can complete', async () => {
  const { db, owner, task, repair, create, close, complete, summary, status, events } = await setup();
  const defects = createDefectUseCases(db);
  const transition = async to => success(await defects.transitionDefect({
    principalCode: owner.code, defectCode: repair.defectCode, fixTaskCode: task.code, to,
  }));
  await transition('fixing');
  success(await close());
  await transition('retest');
  await transition('triaged');
  const [defect] = await defects.listDefects({ principalCode: owner.code });
  assert.ok(defect.round_code);
  const input = { ...repair, expectedRoundCode: defect.round_code, idempotencyKey: 'follow-up' };
  assert.equal((await create({ ...input, expectedRoundCode: null })).error?.code, 'defect_transition_invalid');
  assert.equal(await status(), 'delivered');
  const next = success(await create(input));
  assert.equal(await status(), 'active');
  assert.equal((await complete()).error?.code, 'milestone_completion_blocked');
  const milestone = await summary();
  assert.deepEqual([milestone.feature_count, milestone.delivered_feature_count, milestone.task_total, milestone.closed_task_count],
    [1, 0, 2, 1]);
  const reopened = (await events()).at(-1);
  assert.equal(reopened.action, 'feature.reopened');
  assert.equal(JSON.parse(reopened.payload).derived_from_task, next.task_code);
  assert.deepEqual([reopened.principal_id, reopened.from_state, reopened.to_state], [owner.id, 'delivered', 'active']);

  await db.update(schema.tasks).set({ status: 'verified' }).where(eq(schema.tasks.code, next.task_code));
  success(await close(db, next.task_code));
  assert.deepEqual(success(await create(input)), next);
  assert.equal(await status(), 'delivered');
  assert.deepEqual((await events()).map(row => row.action), ['feature.delivered', 'feature.reopened', 'feature.delivered']);
  assert.equal(success(await complete()).delivered_feature_count, 1);
});

test('creators waiting behind the last close see its delivery and reopen it exactly once', async () => {
  const { create, close, repair, status, events } = await setup();
  const result = await fixture.overlap(async holder => {
    success(await close(onHolder(holder)));
  }, () => Promise.all([create(repair), create()]));
  result.forEach(success);
  assert.equal(await status(), 'active');
  assert.deepEqual((await events()).map(row => row.action), ['feature.delivered', 'feature.reopened']);
});

test('milestone completion waits for an in-flight follow-up and sees the reopened feature', async () => {
  const { create, close, complete, summary } = await setup();
  success(await close());
  const result = await fixture.overlap(async holder => {
    success(await create({}, onHolder(holder)));
  }, complete);
  assert.equal(result.error?.code, 'milestone_completion_blocked', JSON.stringify(result));
  assert.equal((await summary()).delivered_feature_count, 0);
});

test('concurrent creators share active features and reopen an auto-delivery only once', async () => {
  const { create, close, status, events } = await setup();
  success(await close());
  for (const active of [false, true]) {
    const result = await fixture.overlap(async holder => {
      success(await create({}, onHolder(holder)));
    }, () => create({}), (_holder, blocked) => {
      if (active) assert.equal(blocked, undefined, 'active features allow concurrent task creation');
    });
    success(result);
    assert.equal(await status(), 'active');
  }
  assert.deepEqual((await events()).map(row => row.action), ['feature.delivered', 'feature.reopened']);
});

test('renaming or rescheduling an auto-delivered feature does not turn delivery into a manual override', async () => {
  const { create, close, edit, status } = await setup();
  success(await close());
  await edit({ title: 'CSV export', status: 'delivered' });
  await edit({ startDate: '2026-08-08', endDate: '2026-08-15' });
  success(await create());
  assert.equal(await status(), 'active');
});

test('manual delivery and archival are preserved even after a previous automatic delivery', async () => {
  const { create, close, edit, status, events } = await setup();
  success(await close());
  await edit({ status: 'active' });
  await edit({ status: 'delivered' });
  await edit({ title: 'Manually reviewed' });
  success(await create());
  assert.equal(await status(), 'delivered');
  await edit({ status: 'archived' });
  success(await create());
  assert.equal(await status(), 'archived');
  assert.ok(!(await events()).some(row => row.action === 'feature.reopened'));
});

test('an older feature edit with unknown previous status keeps its delivery intact', async () => {
  const { db, create, close, status, events } = await setup();
  success(await close());
  const [delivery] = await events();
  await db.insert(schema.auditEvents).values({
    action: 'feature.updated', entity_type: 'feature', entity_id: delivery.entity_id, principal_id: delivery.principal_id,
    base_snapshot: 0, payload: JSON.stringify({ status: 'delivered' }),
  });
  success(await create());
  assert.equal(await status(), 'delivered');
});

test('failure to audit a reopening rolls back the task, feature and receipt together', async () => {
  const { db, create, close, status, summary } = await setup();
  success(await close());
  await db.execute(sql`alter table audit_events add constraint reject_reopen_test check (action <> 'feature.reopened')`);
  try {
    const result = await create({ idempotencyKey: 'retry' });
    assert.equal(result.error?.code, 'internal_error');
    assert.equal(await status(), 'delivered');
    assert.equal((await summary()).task_total, 1);
    assert.deepEqual(await db.select().from(schema.commandReceipts), []);
    assert.deepEqual(await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.created')), []);
  } finally {
    await db.execute(sql`alter table audit_events drop constraint reject_reopen_test`);
  }
});
