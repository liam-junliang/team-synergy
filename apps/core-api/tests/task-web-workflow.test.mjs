import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { hashPassword } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { publicCode } from './test-db.mjs';
import { setupTaskWorkflow } from './task-web-fixture.mjs';

test('web task recovery, human delivery, reassigned review, and close work through authenticated API', async (t) => {
  const { db, created_at, actors, feature, task, taskUrl, workflow, board, call, success, inspect, current, brief, apply, onBoard }
    = await setupTaskWorkflow(t);
  assert.equal((await call(null, workflow)).ok, false);
  assert.equal((await brief('original')).my_execution_count, 1);
  assert.equal((await onBoard('original')).my_responsibility, 'execution');
  assert.deepEqual((await brief('viewer')).items, []);

  const run_code = publicCode(401);
  await success(call('original', taskUrl + '/claim', {
    run_code, workspace_code: publicCode(402), profile: 'builder', workspace_path: '/test-only/workspace',
    base_snapshot: 7, git_base: 'a'.repeat(40),
  }));
  const before = await inspect();
  assert.equal(before.execution.run_code, run_code);
  assert.equal(before.execution.execution_health, 'unknown');
  assert.equal(before.execution.recovery_requires_confirmation, true);
  assert.equal((await inspect('viewer')).execution.can_recover, false);
  assert.equal((await success(call('owner', board))).find(row => row.task_code === task.code).execution_health, 'unknown');
  const recovery = { action: 'recover_execution', assignee_principal_code: actors.next.code, reason: 'Original executor became unavailable' };
  assert.equal((await apply('viewer', { ...recovery, confirm_active: true })).ok, false);
  assert.equal((await apply('owner', recovery)).ok, false);
  assert.equal((await success(apply('owner', { ...recovery, confirm_active: true }))).status, 'assigned');
  const [ended] = await db.select().from(schema.runs).where(eq(schema.runs.code, run_code));
  assert.equal(ended.status, 'cancelled');
  assert.ok(ended.finished_at);
  assert.equal((await current()).assignee_principal_code, actors.next.code);
  assert.deepEqual((await brief('original')).items, []);
  assert.equal((await brief('next')).items[0].task_code, task.code);

  const submitted = await success(apply('next', {
    action: 'record_delivery', artifact_uri: 'https://forge.example/test/project/commit/' + 'b'.repeat(40),
    content_hash: 'b'.repeat(40), summary: 'Reproduced on the fixed revision and ran regression tests',
    acceptance_refs: ['AC-1', 'AC-2'],
  }));
  assert.equal(submitted.status, 'submitted');
  assert.equal((await inspect('next')).delivery.can_start_review, false);
  assert.equal((await success(call('owner', board))).find(row => row.task_code === task.code).review_status, 'waiting');
  assert.equal((await brief('owner')).my_coordination_count, 1);
  assert.equal((await onBoard('owner')).my_responsibility, 'coordination');
  assert.deepEqual((await brief('original')).items, []);
  assert.deepEqual((await brief('viewer')).items, []);
  const assignment = { action: 'assign_review', reviewer_principal_code: actors.original.code };
  await success(apply('owner', assignment));
  await success(apply('original', { action: 'start_review' }));
  const inReview = (await success(call('owner', board))).find(row => row.task_code === task.code);
  assert.equal(inReview.review_status, 'in_progress');
  assert.equal(inReview.reviewer_code, actors.original.code);
  assert.equal((await brief('original')).my_review_count, 1);
  assert.deepEqual((await brief('next')).items, []);
  const submission = (await inspect()).delivery.submission_code;
  await success(apply('original', { action: 'finish_review', result: 'request_evidence',
    submission_code: submission, acceptance_refs: ['AC-2'], summary: 'Please include the regression log' }));
  assert.equal((await onBoard('next')).review_status, 'needs_evidence');
  assert.equal((await onBoard('next')).my_responsibility, 'execution');
  assert.equal((await onBoard('original')).my_responsibility, null);
  assert.equal((await brief('original')).my_review_count, 0);
  assert.deepEqual((await brief('owner')).items, []);
  assert.deepEqual((await brief('next')).items, [
    { task_code: task.code, title: task.title, status: 'submitted', responsibility: 'execution', needs_evidence: true },
  ]);
  await success(apply('next', {
    action: 'record_delivery', artifact_uri: 'https://forge.example/test/project/commit/' + 'b'.repeat(40),
    content_hash: 'b'.repeat(40), summary: 'Attached the log for the same revision', acceptance_refs: ['AC-2'],
  }));
  assert.equal((await onBoard('next')).my_responsibility, null);
  assert.equal((await onBoard('original')).my_responsibility, 'review');
  assert.equal((await brief('original')).my_review_count, 1);
  assert.equal((await brief('next')).my_execution_count, 0);
  await success(apply('original', { action: 'start_review' }));
  const replacement = { action: 'assign_review', reviewer_principal_code: actors.owner.code };
  assert.equal((await apply('owner', replacement)).ok, false);
  await success(apply('owner', { ...replacement, confirm_active: true, reason: 'Reviewer is unavailable' }));
  await success(apply('owner', { action: 'start_review' }));
  assert.deepEqual((await brief('original')).items, []);
  assert.deepEqual((await brief('owner')).items, [
    { task_code: task.code, title: task.title, status: 'submitted', responsibility: 'review' },
  ]);
  const verify = { action: 'finish_review', submission_code: (await inspect()).delivery.submission_code,
    result: 'pass', summary: 'Reviewed the pinned commit and both acceptance criteria' };
  assert.equal((await apply('original', { ...verify, acceptance_refs: ['AC-1', 'AC-2'] })).ok, false);
  assert.equal((await apply('owner', { ...verify, acceptance_refs: ['AC-1'] })).ok, false);
  assert.equal((await apply('owner', { ...verify, submission_code: publicCode(900), acceptance_refs: ['AC-1', 'AC-2'] })).ok, false);
  assert.equal((await success(apply('owner', { ...verify, acceptance_refs: ['AC-1', 'AC-2'] }))).status, 'verified');
  assert.equal((await brief('owner')).my_coordination_count, 1);
  assert.equal((await onBoard('owner')).my_responsibility, 'coordination');
  assert.equal((await onBoard('viewer')).my_responsibility, null);
  assert.equal((await brief('next')).my_coordination_count, 0);
  const evidence = await success(call('owner', taskUrl + '/evidences'));
  assert.ok(evidence.some(item => item.type === 'verifier_review' && item.result === 'pass'));
  assert.equal((await success(call('owner', taskUrl + '/close', { base_snapshot: (await current()).base_snapshot }))).status, 'closed');
  const closed = await brief('owner');
  assert.equal(closed.closed, 1);
  assert.equal(closed.my_review_count, 0);
  assert.equal(closed.my_coordination_count, 0);
  for (const state of ['draft', 'ready']) {
    const [draft] = await db.insert(schema.tasks).values({
      feature_id: feature.id, title: 'Please assign me', profile: 'builder', source: 'ad-hoc',
      status: state, acceptance: '[]', base_snapshot: 1, created_at,
    }).returning();
    const summary = await brief('owner');
    assert.equal(summary.items.find(row => row.task_code === draft.code)?.responsibility, 'coordination');
    assert.equal((await success(call('owner', board))).find(row => row.task_code === draft.code)?.my_responsibility, 'coordination');
    assert.deepEqual((await brief('viewer')).items, []);
    assert.deepEqual((await brief('original')).items, []);
  }
  assert.deepEqual(closed.items, []);
  for (const status of ['failed', 'blocked']) {
    const [row] = await db.insert(schema.tasks).values({
      feature_id: feature.id, title: 'Check the blocker', profile: 'builder', source: 'ad-hoc',
      status, acceptance: '[]', assignee_principal_id: actors.original.id, base_snapshot: 1, created_at,
    }).returning();
    for (const [actor, expected] of [['owner', 'coordination'], ['original', 'execution'], ['next', null], ['viewer', null]]) {
      const item = (await brief(actor)).items.find(item => item.task_code === row.code);
      const card = (await success(call(actor, board))).find(item => item.task_code === row.code);
      assert.equal(item?.responsibility ?? null, expected, actor + ': brief for ' + status);
      assert.equal(card.my_responsibility, expected, actor + ': board for ' + status);
    }
  }
});

test('an executor can supplement the exact native Git submission from the web without resubmitting its artifact', async t => {
  const { app, db, actors, task, taskUrl, workflow, call, success, inspect, apply, onBoard } = await setupTaskWorkflow(t);
  const sha = 'c'.repeat(40);
  const evidence = { acceptance_refs: ['AC-2'], summary: 'Regression log for the original commit' };
  const supplement = { action: 'supplement_evidence', submission_code: publicCode(900), ...evidence };
  const manual = { action: 'record_delivery', artifact_uri: 'git:' + sha, content_hash: sha, ...evidence };
  assert.equal((await apply('original', manual)).error.code, 'validation_failed');
  assert.equal((await apply('original', { ...manual, artifact_uri: 'https://example.com/commit/' + sha,
    author_principal_code: actors.next.code })).error.code, 'task_delivery_author_forbidden');
  assert.equal((await apply('original', supplement)).error.code, 'task_delivery_state_invalid');
  const run_code = publicCode(501);
  await success(call('original', taskUrl + '/claim', { run_code, workspace_code: publicCode(502),
    profile: 'builder', workspace_path: '/test-only/workspace', base_snapshot: task.base_snapshot, git_base: 'a'.repeat(40) }));
  const native = await success(call('original', taskUrl + '/submit', {
    run_code, artifact: { kind: 'commit', uri: manual.artifact_uri, content_hash: sha },
    evidence: { type: 'self_test', result: 'pass', acceptance_refs: ['AC-1'], summary: 'First check passed' },
  }));
  const original = (await inspect()).delivery;
  assert.equal(original.submission_uri, manual.artifact_uri);
  assert.equal(original.submission_code, native.artifact_code);
  const command = { ...supplement, submission_code: original.submission_code };
  assert.equal((await apply('original', command)).error.code, 'task_delivery_state_invalid');
  await success(apply('next', { action: 'start_review' }));
  const request = await success(apply('next', { action: 'finish_review', result: 'request_evidence',
    submission_code: original.submission_code, acceptance_refs: ['AC-2'], summary: 'Please attach the regression log' }));
  assert.equal((await onBoard('original')).my_responsibility, 'execution');
  assert.equal((await apply('original', supplement)).error.code, 'task_review_submission_changed');
  assert.equal((await apply('next', command)).error.code, 'task_delivery_forbidden');
  assert.equal((await apply('viewer', command)).error.code, 'project_forbidden');
  assert.equal((await apply('original', { ...command, acceptance_refs: ['unknown'] })).error.code, 'acceptance_refs_unknown');
  for (const extra of [{ artifact_uri: 'https://example.com' }, { content_hash: sha },
    { author_principal_code: actors.next.code }, { acceptance_refs: [] }]) {
    assert.equal((await apply('original', { ...command, ...extra })).error.code, 'validation_failed');
  }
  const password = 'BrowserFixture123!';
  await db.update(schema.users).set({ password_hash: await hashPassword(password) }).where(eq(schema.users.id, actors.original.id));
  const headers = { host: 'localhost:8080', origin: 'http://localhost:8080' };
  const login = await app.inject({ method: 'POST', url: '/auth/web/login', headers,
    payload: { account: actors.original.account, password, device_name: 'test browser' } });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ');
  const send = () => app.inject({ method: 'POST', url: workflow, headers: {
    ...headers, cookie, 'x-csrf-token': login.json().data.csrf_token,
  }, payload: { ...command, base_snapshot: request.base_snapshot } }).then(response => response.json());
  const results = await Promise.all([send(), send()]);
  assert.deepEqual(results.map(result => result.ok ? result.data.status : result.error.code).sort(), ['base_snapshot_mismatch', 'submitted']);
  const resumed = (await inspect('next')).delivery;
  for (const key of ['submission_code', 'submission_uri', 'submission_content_hash', 'submission_author_code', 'submission_registrar_code']) {
    assert.equal(resumed[key], original[key], key);
  }
  assert.equal(resumed.reviewer_code, actors.next.code);
  assert.equal(resumed.can_start_review, true);
  assert.equal((await onBoard('next')).my_responsibility, 'review');
  assert.equal((await apply('original', command)).error.code, 'task_delivery_state_invalid');
  const changes = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.web_evidence_supplemented'));
  assert.equal(changes.length, 1);
  assert.equal(changes[0].principal_id, actors.original.id);
  const audit = JSON.parse(changes[0].payload);
  assert.equal(audit.source, 'web');
  assert.equal(audit.artifact_code, original.submission_code);
  assert.equal((await db.select().from(schema.artifacts)).length, 1);
  assert.equal((await db.select().from(schema.taskWebSubmissions)).length, 0);
  const supplemental = await db.select().from(schema.evidences).where(eq(schema.evidences.code, audit.evidence_code));
  assert.equal(supplemental[0].summary, evidence.summary);
  await success(apply('next', { action: 'start_review' }));
  assert.equal((await success(apply('next', { ...command, action: 'finish_review', result: 'pass',
    summary: 'Verified both checks', acceptance_refs: ['AC-1', 'AC-2'] }))).status, 'verified');
});
