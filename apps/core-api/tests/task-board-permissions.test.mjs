import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { listTaskWebBoard } from '@team-synergy/application';
import { closeDb, openDb, schema } from '@team-synergy/persistence';
import { publicCode } from './test-db.mjs';
import { setupTaskWorkflow } from './task-web-fixture.mjs';

const delivery = {
  action: 'record_delivery', artifact_uri: 'https://forge.example/commit/' + 'b'.repeat(40),
  content_hash: 'b'.repeat(40), summary: 'Checked the fixed revision', acceptance_refs: ['AC-1', 'AC-2'],
};

test('board access and visible tasks share a snapshot when a project admin loses access', async t => {
  const { db, project, actors, task } = await setupTaskWorkflow(t);
  const member = eq(schema.members.principal_id, actors.next.id);
  await db.update(schema.members).set({ role: 'admin' }).where(member);
  const read = () => listTaskWebBoard(db, project.code, actors.next.code);
  const before = await read();
  assert.deepEqual(before.map(card => card.task_code), [task.code]);

  // Commit between the scope check and the board query, even with a one-connection read pool.
  const writer = await openDb({ databaseUrl: process.env.TSP_TEST_DATABASE_URL, migrate: false, poolMax: 1 });
  t.after(() => closeDb(writer));
  let added;
  const intercept = client => {
    const execute = client.execute.bind(client);
    t.mock.method(client, 'execute', async query => {
      await writer.transaction(async tx => {
        await tx.delete(schema.members).where(member);
        [added] = await tx.insert(schema.tasks).values({
          feature_id: task.feature_id, title: 'Created after removal', profile: 'builder', source: 'ad-hoc',
          status: 'draft', acceptance: task.acceptance, base_snapshot: 1,
        }).returning();
      });
      return execute(query);
    }, { times: 1 });
  };
  intercept(db);
  const transaction = db.transaction.bind(db);
  t.mock.method(db, 'transaction', (operation, options) => transaction(tx => {
    assert.equal(options?.accessMode, 'read only');
    intercept(tx);
    return operation(tx);
  }, options), { times: 1 });
  const overlapping = await read();
  t.mock.restoreAll();
  assert.ok(added);
  assert.deepEqual(overlapping, before);
  await assert.rejects(read(), { code: 'project_forbidden' });
  const owner = await listTaskWebBoard(db, project.code, actors.owner.code);
  assert.equal(owner.find(card => card.task_code === added.code)?.my_responsibility, 'coordination');
});

test('review assignment survives a loss of write access, but coordination returns to the manager', async t => {
  const { db, project, actors, apply, success, brief, onBoard, inspect } = await setupTaskWorkflow(t);
  const member = eq(schema.members.principal_id, actors.next.id);
  const projectId = eq(schema.projects.id, project.id);
  await success(apply('original', delivery));
  await success(apply('owner', { action: 'assign_review', reviewer_principal_code: actors.next.code }));
  await success(apply('next', { action: 'start_review' }));
  await db.update(schema.projects).set({ member_policy: 'team_write' }).where(projectId);
  await db.update(schema.members).set({ role: 'viewer' }).where(member);
  const expectRemediation = async (unavailable) => {
    const card = await onBoard('owner');
    assert.equal(card.reviewer_code, actors.next.code);
    assert.equal(card.review_status, 'in_progress');
    assert.equal(card.my_responsibility, unavailable ? 'coordination' : null);
    assert.equal(card.reviewer_unavailable, unavailable);
    const { delivery: detail } = await inspect();
    assert.equal(detail.reviewer_code, actors.next.code);
    assert.equal(detail.reviewer_unavailable, unavailable);
    assert.equal(detail.can_assign_review, true);
    const summary = await brief('owner');
    assert.equal(summary.my_coordination_count, unavailable ? 1 : 0);
    assert.equal(summary.items[0]?.reviewer_unavailable, unavailable || undefined);
  };
  await expectRemediation(true);
  assert.equal((await onBoard('next')).my_responsibility, null);
  assert.equal((await brief('next')).my_review_count, 0);
  assert.equal((await apply('next', { action: 'finish_review', submission_code: (await inspect()).delivery.submission_code,
    result: 'pass', acceptance_refs: ['AC-1', 'AC-2'], summary: 'Former reviewer' })).ok, false);
  await db.delete(schema.members).where(member);
  await expectRemediation(false); // Team write access is inherited when no explicit viewer role overrides it.
  assert.equal((await brief('next')).my_review_count, 1);
  await db.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, actors.next.id));
  await expectRemediation(true);
  await db.update(schema.users).set({ status: 'active' }).where(eq(schema.users.id, actors.next.id));
  await db.update(schema.projects).set({ member_policy: 'private' }).where(projectId);
  await expectRemediation(true);
  await success(apply('owner', { action: 'assign_review', reviewer_principal_code: actors.owner.code,
    reason: 'Former reviewer unavailable', confirm_active: true }));
  await db.update(schema.projects).set({ owner_principal_id: actors.owner.id }).where(projectId);
  await db.delete(schema.members).where(eq(schema.members.principal_id, actors.owner.id));
  assert.equal((await onBoard('owner')).reviewer_unavailable, false);
  assert.equal((await brief('owner')).my_review_count, 1);
});

test('missing reviewer does not interrupt evidence collection by the assignee', async t => {
  const { db, actors, apply, success, brief, onBoard, inspect } = await setupTaskWorkflow(t);
  await success(apply('original', delivery));
  await success(apply('next', { action: 'start_review' }));
  await success(apply('next', { action: 'finish_review', result: 'request_evidence',
    submission_code: (await inspect()).delivery.submission_code, acceptance_refs: ['AC-2'], summary: 'Supply the log' }));
  await db.update(schema.members).set({ role: 'viewer' }).where(eq(schema.members.principal_id, actors.next.id));
  assert.equal((await brief('owner')).my_coordination_count, 0);
  assert.equal((await onBoard('original')).my_responsibility, 'execution');
  assert.equal((await brief('original')).items[0].needs_evidence, true);
  await success(apply('original', { ...delivery, summary: 'Added the missing log' }));
  assert.equal((await brief('owner')).items[0]?.reviewer_unavailable, true);
  assert.equal((await onBoard('owner')).my_responsibility, 'coordination');
});

test('a verifier profile is an executor before submission and a reviewer after submission', async t => {
  const { db, actors, task, taskUrl, call, apply, success, brief, onBoard, inspect, current } = await setupTaskWorkflow(t);
  await db.update(schema.tasks).set({ profile: 'verifier' }).where(eq(schema.tasks.id, task.id));
  const claim = async (actor, id) => success(call(actor, taskUrl + '/claim', {
    run_code: publicCode(id), workspace_code: publicCode(id + 1), profile: 'verifier', workspace_path: '/test-only/' + actor,
    base_snapshot: (await current()).base_snapshot, git_base: 'a'.repeat(40),
  }));
  await claim('original', 700);
  const active = await onBoard('original');
  assert.equal(active.execution_health, (await inspect()).execution.execution_health);
  assert.equal(active.my_responsibility, 'execution');
  assert.equal(active.reviewer_code, null);
  assert.equal(active.review_updated_at, null);
  assert.equal(active.review_status, null);
  await success(apply('owner', { action: 'recover_execution', assignee_principal_code: actors.original.code,
    confirm_active: true, reason: 'Switch to human delivery' }));
  await success(apply('original', delivery));
  await claim('next', 702);
  const review = await onBoard('next');
  assert.equal(review.reviewer_code, actors.next.code);
  assert.equal(review.review_status, 'in_progress');
  assert.equal(review.my_responsibility, 'review');
  assert.equal((await brief('next')).my_review_count, 1);
  await db.update(schema.members).set({ role: 'viewer' }).where(eq(schema.members.principal_id, actors.next.id));
  assert.equal((await onBoard('owner')).my_responsibility, 'coordination');
  assert.equal((await brief('owner')).items[0]?.reviewer_unavailable, true);
});

test('a missing or inactive executor goes back to coordination until access is restored', async t => {
  const { db, actors, task, brief, onBoard, inspect } = await setupTaskWorkflow(t);
  const assignee = eq(schema.users.id, actors.original.id);
  const member = eq(schema.members.principal_id, actors.original.id);
  const scope = eq(schema.tasks.id, task.id);
  async function expectRecovery() {
    const card = await onBoard('owner');
    const summary = await brief('owner');
    assert.equal(card.my_responsibility, 'coordination');
    assert.equal(card.assignee_unavailable, true);
    assert.equal(summary.items[0]?.assignee_unavailable, true);
    assert.equal(summary.my_coordination_count, 1);
    assert.equal((await inspect()).delivery.assignee_unavailable, true);
    assert.equal((await onBoard('next')).my_responsibility, null);
    assert.deepEqual((await brief('viewer')).items, []);
  }
  await db.update(schema.users).set({ status: 'disabled' }).where(assignee);
  for (const status of ['assigned', 'running', 'self_tested']) {
    await db.update(schema.tasks).set({ status }).where(scope);
    await expectRecovery();
  }
  await db.update(schema.users).set({ status: 'active' }).where(assignee);
  await db.update(schema.members).set({ role: 'viewer' }).where(member);
  await expectRecovery();
  await db.update(schema.members).set({ role: 'member' }).where(member);
  assert.equal((await onBoard('owner')).assignee_unavailable, false);
  assert.equal((await brief('owner')).my_coordination_count, 0);
  assert.equal((await onBoard('original')).my_responsibility, 'execution');
  assert.equal((await brief('original')).my_execution_count, 1);
  await db.update(schema.tasks).set({ assignee_principal_id: null }).where(scope);
  await expectRecovery();
});

test('handing over a review preserves requested evidence and fallback responsibility for disabled authors', async t => {
  const { db, actors, success, apply, brief, onBoard, inspect } = await setupTaskWorkflow(t);
  await success(apply('original', delivery));
  await success(apply('next', { action: 'start_review' }));
  const submission_code = (await inspect()).delivery.submission_code;
  await success(apply('next', { action: 'finish_review', result: 'request_evidence',
    submission_code, acceptance_refs: ['AC-2'], summary: 'Supply the missing log' }));
  await success(apply('owner', { action: 'assign_review', reviewer_principal_code: actors.owner.code, reason: 'Taking over the review' }));
  const { delivery: detail } = await inspect();
  assert.equal(detail.reviewer_code, actors.owner.code);
  assert.equal(detail.review_status, 'needs_evidence');
  assert.equal(detail.review_reason, 'Supply the missing log');
  assert.equal(detail.submission_code, submission_code);
  assert.equal(detail.can_start_review, false);
  assert.equal((await apply('owner', { action: 'start_review' })).ok, false);
  assert.equal((await brief('original')).items[0].needs_evidence, true);
  assert.deepEqual((await brief('owner')).items, []);
  const assignee = eq(schema.users.id, actors.original.id);
  await db.update(schema.users).set({ status: 'disabled' }).where(assignee);
  const help = (await brief('owner')).items[0];
  assert.equal(help.responsibility, 'coordination');
  assert.equal(help.assignee_unavailable, true);
  assert.equal(help.needs_evidence, true);
  assert.equal((await onBoard('owner')).my_responsibility, 'coordination');
  assert.equal((await inspect()).delivery.assignee_unavailable, true);
  assert.deepEqual((await brief('next')).items, []);
  await db.update(schema.users).set({ status: 'active' }).where(assignee);
  assert.deepEqual((await brief('owner')).items, []);
  assert.equal((await onBoard('original')).my_responsibility, 'execution');
  await db.update(schema.users).set({ status: 'disabled' }).where(assignee);
  await success(apply('owner', { action: 'supplement_evidence', submission_code, acceptance_refs: ['AC-2'], summary: 'Here is the log from our test run' }));
  assert.equal((await onBoard('owner')).my_responsibility, 'review');
  assert.equal((await brief('owner')).my_review_count, 1);
  assert.equal((await inspect()).delivery.assignee_unavailable, false);
  await success(apply('owner', { action: 'start_review' }));
});

test('delivery brief filters work by responsibility, retains counts and rejects ambiguous paging', async t => {
  const { project, call, success, task } = await setupTaskWorkflow(t);
  const path = '/projects/' + project.code + '/delivery-brief?';
  const page = query => call('original', path + query);
  const mine = await success(page('responsibility=execution&limit=1&offset=0'));
  assert.equal(mine.items[0].task_code, task.code);
  assert.equal(mine.next_offset, undefined);
  const reviews = await success(page('responsibility=review'));
  assert.equal(reviews.my_execution_count, 1);
  assert.deepEqual(reviews.items, []);
  for (const invalid of ['limit=0', 'limit=51', 'limit=2&limit=4', 'offset=', 'offset=-1', 'offset=2.5', 'offset=1e3', 'responsibility=other', 'principal=owner']) {
    assert.equal((await page(invalid)).error?.code, 'validation_failed', invalid);
  }
});
