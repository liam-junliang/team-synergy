import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectUseCases, createVerificationUseCases } from '../dist/index.js';
import { insertFeature, insertProject, insertTask, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function setup() {
  const db = fixture.db;
  const { project, users, team } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
  ] });
  const owner = users.owner;
  const feature = await insertFeature(db, { projectId: project.id, title: 'Exports' });
  const acceptance = [{ id: 'AC-1', text: 'An export is available' }];
  const task = title => insertTask(db, { featureId: feature.id, title, profile: 'builder', acceptance, status: 'verified' });
  const close = (row, store = db) => createVerificationUseCases(store).closeTask({
    taskCode: row.code, principalCode: owner.code, baseSnapshot: row.base_snapshot,
  });
  const create = (input, store = db) => createProjectUseCases(store).createTask({
    featureCode: feature.code, title: 'Repair', profile: 'builder', principalCode: owner.code,
    source: 'ad-hoc', acceptance, ...input,
  });
  const [defect] = await db.insert(schema.defects).values({
    feature_id: feature.id, title: 'No download', status: 'triaged', severity: 'medium', description: 'No file', reported_by: owner.id,
  }).returning();
  return { db, team, project, feature, owner, task, close, create, defect };
}

const { overlap } = fixture;

// Keep the first commit open. All queries, locks and writes still run on PostgreSQL.
function heldTransaction(db, holder) {
  const firstDb = drizzle(db.$client, { schema });
  firstDb.transaction = work => work(drizzle(holder, { schema }));
  return firstDb;
}

test('two concurrent final closes deliver their feature and record exactly one delivery event', async () => {
  const { db, feature, task, close } = await setup();
  const first = await task('First'), last = await task('Last');
  const result = await overlap(async holder => {
    const closed = await close(first, heldTransaction(db, holder));
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }, () => close(last));
  assert.equal(result.ok, true, JSON.stringify(result));
  const [current] = await db.select().from(schema.features).where(eq(schema.features.id, feature.id));
  assert.equal(current.status, 'delivered');
  const events = await db.select().from(schema.auditEvents).orderBy(schema.auditEvents.id);
  assert.deepEqual(events.map(event => event.action), ['task.closed', 'task.closed', 'feature.delivered']);
  assert.equal(JSON.parse(events[2].payload).derived_from_task, last.code);
});

test('closing the previous last task observes a pending repair after its creator commits', async () => {
  const { db, feature, task, close, create, defect } = await setup();
  const last = await task('Previous last');
  const result = await overlap(async holder => {
    const created = await create({ source: 'defect-fix', defectCode: defect.code }, heldTransaction(db, holder));
    assert.equal(created.ok, true, JSON.stringify(created));
  }, () => close(last));
  assert.equal(result.ok, true, JSON.stringify(result));
  const [current] = await db.select().from(schema.features).where(eq(schema.features.id, feature.id));
  assert.equal(current.status, 'active');
  assert.deepEqual((await db.select().from(schema.auditEvents).orderBy(schema.auditEvents.id)).map(row => row.action),
    ['task.created', 'task.closed']);
});

test('closure waits for a defect review to release the feature before locking the task', async () => {
  const { feature, task, close } = await setup();
  const row = await task('Under review');
  const result = await overlap(
    holder => holder.query('select id from features where id = $1 for share', [feature.id]),
    () => close(row),
    holder => holder.query('select id from tasks where id = $1 for share nowait', [row.id]));
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('creation without a request key cannot land in a feature moved to a different project', async () => {
  const { db, team, feature, create } = await setup();
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const result = await overlap(
    holder => holder.query('update features set project_id = $1 where id = $2', [other.id, feature.id]),
    () => create({}));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'project_forbidden');
  assert.deepEqual(await db.select().from(schema.tasks), []);
});

for (const action of ['create', 'close']) {
  test(`ordinary task ${action} checks the account after a concurrent deactivation`, async () => {
    const { db, task, owner, create, close } = await setup();
    const original = await task('First');
    const result = await overlap(holder => holder.query("update users set status = 'disabled' where id = $1", [owner.id]),
      action === 'close' ? () => close(original) : () => create({}));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'project_forbidden');
    assert.deepEqual(await db.select().from(schema.tasks), [original]);
    assert.deepEqual(await db.select().from(schema.auditEvents), []);
  });
}

test('closing a task moved to another project during the row wait changes neither feature', async () => {
  const { db, team, task, close } = await setup();
  const original = await task('Moved');
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const sibling = await insertFeature(db, { projectId: other.id, title: 'Other export' });
  const result = await overlap(holder => holder.query('update tasks set feature_id = $1 where id = $2', [sibling.id, original.id]),
    () => close(original));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'project_forbidden');
  assert.deepEqual((await db.select().from(schema.features)).map(row => row.status), ['active', 'active']);
  assert.equal((await db.select().from(schema.tasks))[0].status, 'verified');
  assert.deepEqual(await db.select().from(schema.auditEvents), []);
});

test('a rejected defect cannot receive a new task after the receipt wait', async () => {
  const { db, owner, create, defect } = await setup();
  const command = { source: 'defect-fix', defectCode: defect.code, idempotencyKey: 'pending-repair' };
  const result = await overlap(
    holder => holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${owner.id}:${command.idempotencyKey}`]),
    () => create(command), holder => holder.query("update defects set status = 'rejected' where id = $1", [defect.id]));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'defect_transition_invalid');
  for (const table of [schema.tasks, schema.commandReceipts, schema.auditEvents]) {
    assert.deepEqual(await db.select().from(table), []);
  }
});

test('a replay waiting on its request key rechecks deactivation before returning the receipt', async () => {
  const { db, owner, create } = await setup();
  const command = { idempotencyKey: 'replay' };
  const original = await create(command);
  assert.equal(original.ok, true, JSON.stringify(original));
  const result = await overlap(
    holder => holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${owner.id}:${command.idempotencyKey}`]),
    () => create(command), holder => holder.query("update users set status = 'disabled' where id = $1", [owner.id]));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'project_forbidden');
  assert.equal((await db.select().from(schema.commandReceipts)).length, 1);
});

test('a reassigned defect cannot receive a task in its former feature after the receipt wait', async () => {
  const { db, project, owner, create, defect } = await setup();
  const other = await insertFeature(db, { projectId: project.id, title: 'Imports' });
  const command = { source: 'defect-fix', defectCode: defect.code, idempotencyKey: 'moved-repair' };
  const result = await overlap(
    holder => holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [`task.create:${owner.id}:${command.idempotencyKey}`]),
    () => create(command), holder => holder.query('update defects set feature_id = $1 where id = $2', [other.id, defect.id]));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'defect_feature_mismatch');
  assert.deepEqual(await db.select().from(schema.tasks), []);
});

test('a closed defect still replays its original receipt but refuses fresh repair drafts', async () => {
  const { db, create, defect } = await setup();
  const command = { source: 'defect-fix', defectCode: defect.code, idempotencyKey: 'original-repair' };
  const original = await create(command);
  assert.equal(original.ok, true, JSON.stringify(original));
  await db.update(schema.defects).set({ status: 'closed' }).where(eq(schema.defects.id, defect.id));
  assert.deepEqual(await create(command), original);
  const fresh = await create({ ...command, idempotencyKey: undefined });
  assert.equal(fresh.ok, false, JSON.stringify(fresh));
  assert.equal(fresh.error.code, 'defect_transition_invalid');
  for (const table of [schema.tasks, schema.commandReceipts, schema.auditEvents]) {
    assert.equal((await db.select().from(table)).length, 1);
  }
});
