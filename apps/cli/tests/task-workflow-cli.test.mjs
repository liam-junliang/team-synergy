import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { schema } from '@team-synergy/persistence';
import { createHttpTestContext, insertMember, insertProject, insertTeam, insertUser, testCode } from './http-test-helpers.mjs';

async function fixture(t) {
  const ctx = await createHttpTestContext(import.meta.url);
  t.after(() => ctx.cleanup());
  const { db } = ctx;
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { code: testCode(1000) });
  const project = await insertProject(db, { code: testCode(1001), teamId: team.id });
  const actors = {};
  for (const [role, number, projectRole = role] of [['owner', 1002], ['member', 1004], ['reviewer', 1007, 'member']]) {
    const user = await insertUser(db, { code: testCode(number), account: 'cli.' + role, displayName: role });
    await insertMember(db, { principalId: user.id, projectId: project.id, role: projectRole, displayName: role });
    const token = 'isolated-task-workflow-cli-' + role;
    await db.insert(schema.devices).values({ code: testCode(number + 1), principal_id: user.id,
      device_name: role, credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    actors[role] = { user, token };
  }
  const [feature] = await db.insert(schema.features).values({
    code: testCode(1006), project_id: project.id, title: 'Workflow fixture', status: 'active',
  }).returning();
  async function createTask(number, status, acceptance = [{ id: 'AC-1', text: 'Check output' }, { id: 'AC-2', text: 'Check regression' }]) {
    const [task] = await db.insert(schema.tasks).values({
      code: testCode(number), feature_id: feature.id, title: 'Workflow task', profile: 'builder', source: 'ad-hoc',
      status, base_snapshot: 7, assignee_principal_id: status === 'assigned' ? actors.member.user.id : null, created_at,
      acceptance: JSON.stringify(acceptance),
    }).returning();
    return task;
  }
  async function runCli(role, args) {
    const result = await ctx.runCli(['task', ...args], { TSP_TOKEN: actors[role].token, TSP_DEVICE_TOKEN: '' });
    assert.ok(result.out, result.err);
    const envelope = JSON.parse(result.out);
    assert.equal(result.status, envelope.ok ? 0 : 1, result.out);
    return envelope;
  }
  async function post(role, task, action, body) {
    const response = await fetch(ctx.apiUrl + '/tasks/' + task.code + '/' + action, {
      method: 'POST', headers: { authorization: 'Bearer ' + actors[role].token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.json();
  }
  return { actors, createTask, runCli, post, tmp: ctx.tmp };
}

function success(response) {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.data;
}

test('CLI workflow inspects a Run and cancels it only after confirmation with its current snapshot', async t => {
  const { createTask, runCli, post } = await fixture(t);
  const task = await createTask(1010, 'assigned');
  const runCode = testCode(1011);
  success(await post('member', task, 'claim', {
    run_code: runCode, workspace_code: testCode(1012), profile: 'builder',
    workspace_path: '/isolated/test/workspace', git_base: 'a'.repeat(40), base_snapshot: task.base_snapshot,
  }));
  const { execution } = success(await runCli('owner', ['workflow', task.code]));
  assert.equal(execution.run_code, runCode);
  assert.equal(execution.can_cancel_execution, true);
  assert.equal(execution.cancellation_requires_confirmation, true);

  const attempt = ['cancel', task.code, '--execution', '--reason', '已有替代方案'];
  assert.equal((await runCli('owner', attempt)).error.code, 'base_snapshot_required');
  const flags = [...attempt, '--base-snapshot', String(execution.base_snapshot), '--idempotency-key', 'cancel-1011'];
  assert.equal((await runCli('owner', flags)).error.code, 'task_execution_confirmation_required');
  const receipt = success(await runCli('owner', [...flags, '--confirm-active']));
  assert.equal(receipt.status, 'cancelled');
  assert.deepEqual(receipt.stopped_run_codes, [runCode]);
  const current = success(await runCli('owner', ['status', task.code]));
  assert.equal(current.status, 'cancelled');
  assert.equal(current.runs.find(run => run.run_code === runCode).status, 'cancelled');
  assert.deepEqual(success(await runCli('owner', [...flags, '--confirm-active'])), receipt);

  const draft = await createTask(1013, 'draft');
  assert.equal(success(await runCli('owner', ['cancel', draft.code, '--reason', '撤回草稿'])).status, 'cancelled');
});

test('CLI review pins the submission, rejects partial coverage and closes a verified task', async t => {
  const { createTask, runCli, post } = await fixture(t);
  const task = await createTask(1010, 'assigned');
  const submitted = success(await post('member', task, 'web-workflow', {
    action: 'record_delivery', base_snapshot: task.base_snapshot,
    artifact_uri: 'https://example.test/commits/' + 'b'.repeat(40), content_hash: 'b'.repeat(40),
    summary: '自测两项均通过', acceptance_refs: ['AC-1', 'AC-2'],
  }));
  const { delivery } = success(await runCli('owner', ['workflow', task.code]));
  assert.equal(delivery.can_start_review, true);
  const start = ['review-start', task.code, '--base-snapshot', String(submitted.base_snapshot)];
  assert.equal((await runCli('member', start)).error.code, 'task_review_self');
  const started = success(await runCli('owner', start));
  const finish = ['review-finish', task.code, '--base-snapshot', String(started.base_snapshot), '--result', 'pass',
    '--summary', '验收固定提交', '--report-uri', 'https://example.test/reviews/1010'];
  assert.equal((await runCli('owner', [...finish, '--submission-code', testCode(9999),
    '--acceptance-refs', 'AC-1,AC-2'])).error.code, 'task_review_submission_changed');
  const pinned = [...finish, '--submission-code', delivery.submission_code];
  assert.equal((await runCli('owner', [...pinned, '--acceptance-refs', 'AC-1'])).error.code, 'acceptance_coverage_incomplete');
  const verified = success(await runCli('owner', [...pinned, '--acceptance-refs', 'AC-1, AC-2']));
  assert.equal(verified.status, 'verified');

  const close = ['close', task.code, '--base-snapshot'];
  assert.equal((await runCli('owner', [...close, String(started.base_snapshot)])).error.code, 'base_snapshot_mismatch');
  assert.equal(success(await runCli('owner', [...close, String(verified.base_snapshot)])).status, 'closed');
});

test('CLI review-assign requires a manager, an independent reviewer and confirmation before taking over active review', async t => {
  const { actors, createTask, runCli, post } = await fixture(t);
  const task = await createTask(1030, 'assigned');
  const submitted = success(await post('member', task, 'web-workflow', {
    action: 'record_delivery', base_snapshot: task.base_snapshot,
    artifact_uri: 'https://example.test/commit/' + 'd'.repeat(40), content_hash: 'd'.repeat(40),
    summary: '已复测两项验收标准', acceptance_refs: ['AC-1', 'AC-2'],
  }));
  const assign = (role, snapshot, reviewer, ...flags) => runCli(role, [
    'review-assign', task.code, '--base-snapshot', String(snapshot), '--reviewer', reviewer, ...flags,
  ]);
  const initial = submitted.base_snapshot;
  assert.equal((await assign('owner', initial, 'invalid')).error.code, 'validation_failed');
  assert.equal((await assign('member', initial, actors.reviewer.user.code)).error.code, 'task_review_manage_forbidden');
  assert.equal((await assign('owner', initial, actors.member.user.code)).error.code, 'task_review_self');
  const assigned = success(await assign('owner', initial, actors.reviewer.user.code));
  const start = success(await runCli('reviewer', ['review-start', task.code, '--base-snapshot', String(assigned.base_snapshot)]));
  const reason = ['--reason', '原验收人休假，确认交接'];
  const next = actors.owner.user.code;
  assert.equal((await assign('owner', initial, next, ...reason, '--confirm-active')).error.code, 'base_snapshot_mismatch');
  assert.equal((await assign('owner', start.base_snapshot, next, '--confirm-active')).error.code, 'task_review_replacement_confirmation_required');
  assert.equal((await assign('owner', start.base_snapshot, next, ...reason)).error.code, 'task_review_replacement_confirmation_required');
  const changed = success(await assign('owner', start.base_snapshot, next, ...reason, '--confirm-active'));
  assert.equal(changed.status, 'submitted');
  const after = success(await runCli('owner', ['workflow', task.code])).delivery;
  assert.equal(after.reviewer_code, next);
  assert.equal(after.can_start_review, true);
  assert.equal((await runCli('reviewer', ['review-start', task.code, '--base-snapshot', String(changed.base_snapshot)])).error.code, 'task_review_assigned');
});

test('CLI task supplement returns a native Git submission to the same reviewer and rejects stale or mismatched evidence', async t => {
  const { createTask, runCli, post } = await fixture(t);
  const task = await createTask(1020, 'assigned');
  const run = testCode(1021);
  const sha = 'c'.repeat(40);
  success(await post('member', task, 'claim', {
    run_code: run, workspace_code: testCode(1022), profile: 'builder',
    workspace_path: '/isolated/test/workspace', git_base: 'a'.repeat(40), base_snapshot: task.base_snapshot,
  }));
  const submitted = success(await runCli('member', ['submit', task.code, '--run-code', run,
    '--artifact-kind', 'commit', '--artifact-uri', 'git:' + sha, '--artifact-hash', sha,
    '--evidence-type', 'self_test', '--evidence-result', 'pass', '--acceptance-refs', 'AC-1,AC-2',
    '--evidence-summary', '两项通过，回归日志尚未附上']));
  const current = success(await runCli('owner', ['workflow', task.code]));
  assert.equal(current.delivery.submission_code, submitted.artifact_code);
  const startReview = snapshot => runCli('owner', ['review-start', task.code, '--base-snapshot', String(snapshot)]);
  const started = success(await startReview(current.base_snapshot));
  const requested = success(await runCli('owner', ['review-finish', task.code, '--base-snapshot', String(started.base_snapshot),
    '--result', 'request_evidence', '--submission-code', submitted.artifact_code, '--summary', '请提供回归日志']));
  const waiting = success(await runCli('member', ['workflow', task.code])).delivery;
  assert.equal(waiting.review_status, 'needs_evidence');
  assert.equal(waiting.can_record_delivery, true);
  const supplement = (snapshot, submission, refs = 'AC-1, AC-2') => runCli('member',
    ['supplement', task.code, '--base-snapshot', String(snapshot), '--submission-code', submission,
      '--summary', '保留原提交，回归日志编号 QA-42，两项均通过', '--acceptance-refs', refs]);
  assert.equal((await supplement(started.base_snapshot, waiting.submission_code)).error.code, 'base_snapshot_mismatch');
  assert.equal((await supplement(requested.base_snapshot, testCode(9999))).error.code, 'task_review_submission_changed');
  assert.equal((await supplement(requested.base_snapshot, waiting.submission_code, 'AC-1, ')).error.code, 'validation_failed');
  const added = success(await supplement(requested.base_snapshot, waiting.submission_code));
  assert.equal(added.status, 'submitted');
  assert.equal((await supplement(requested.base_snapshot, waiting.submission_code)).error.code, 'base_snapshot_mismatch');
  const resumed = success(await runCli('owner', ['workflow', task.code])).delivery;
  assert.equal(resumed.submission_code, submitted.artifact_code);
  assert.equal(resumed.submission_uri, 'git:' + sha);
  assert.equal(resumed.reviewer_code, waiting.reviewer_code);
  assert.equal(resumed.can_start_review, true);
  const restarted = success(await startReview(added.base_snapshot));
  const verified = success(await runCli('owner', ['review-finish', task.code, '--base-snapshot', String(restarted.base_snapshot),
    '--result', 'pass', '--submission-code', resumed.submission_code, '--summary', '核对 QA-42 和原提交通过', '--acceptance-refs', 'AC-1,AC-2']));
  assert.equal(verified.status, 'verified');
});

test('CLI review and supplement keep all 101 historical IDs, including commas and long IDs, on the same submission', async t => {
  const { createTask, runCli, post, tmp } = await fixture(t);
  const refs = Array.from({ length: 101 }, (_, i) => i === 0 ? 'AC,1' : '项'.repeat(350) + i);
  const task = await createTask(1040, 'assigned', refs.map(id => ({ id, text: 'Check' })));
  const delivery = success(await post('member', task, 'web-workflow', {
    action: 'record_delivery', base_snapshot: task.base_snapshot,
    artifact_uri: 'https://example.test/commit/' + 'a'.repeat(40), content_hash: 'a'.repeat(40),
    summary: 'Checked the original delivery', acceptance_refs: refs,
  }));
  const { submission_code } = success(await runCli('owner', ['workflow', task.code])).delivery;
  const start = snapshot => runCli('owner', ['review-start', task.code, '--base-snapshot', String(snapshot)]);
  const started = success(await start(delivery.base_snapshot));
  const requested = success(await runCli('owner', ['review-finish', task.code, '--base-snapshot', String(started.base_snapshot),
    '--result', 'request_evidence', '--submission-code', submission_code, '--summary', 'Supply the missing log']));
  const supplement = ['supplement', task.code, '--base-snapshot', String(requested.base_snapshot), '--submission-code', submission_code,
    '--summary', 'Log QA-42 confirms the result'];
  const json = JSON.stringify([refs[0]]);
  for (const flags of [['--acceptance-refs-json', json, '--acceptance-refs', 'AC'],
    ['--acceptance-refs-json', '["AC,1",null]'], ['--acceptance-refs-json', '["AC,1"," "]'], ['--acceptance-refs-json', 'broken']]) {
    assert.equal((await runCli('member', [...supplement, ...flags])).error.code, 'validation_failed');
  }
  const added = success(await runCli('member', [...supplement, '--acceptance-refs-json', json]));
  const restarted = success(await start(added.base_snapshot));
  const finish = ['review-finish', task.code, '--base-snapshot', String(restarted.base_snapshot), '--submission-code', submission_code,
    '--result', 'pass', '--summary', 'Independently reviewed all items'];
  assert.equal((await runCli('owner', [...finish, '--acceptance-refs-json', json])).error.code, 'acceptance_coverage_incomplete');
  const file = join(tmp, 'acceptance refs.json');
  writeFileSync(file, '\uFEFF' + JSON.stringify(refs));
  const verified = success(await runCli('owner', [...finish, '--acceptance-refs-file', file]));
  assert.equal(verified.status, 'verified');
});

test('CLI native submit and verify treat a comma-containing ID as one reference', async t => {
  const { createTask, runCli, post, tmp } = await fixture(t);
  const refs = ['A,B'];
  const task = await createTask(1050, 'assigned', [{ id: refs[0], text: 'Check the pair' }]);
  const claim = (role, profile, number, base_snapshot) => post(role, task, 'claim', {
    run_code: testCode(number), workspace_code: testCode(number + 1), profile,
    workspace_path: '/isolated/test/' + role, git_base: 'a'.repeat(40), base_snapshot,
  });
  const run = success(await claim('member', 'builder', 1051, task.base_snapshot));
  const invalidSubmit = await post('member', task, 'submit', {
    run_code: run.run_code, artifact: { kind: 'commit', uri: 'git:test', content_hash: 'a'.repeat(40) },
    evidence: { type: 'self_test', result: 'pass', acceptance_refs: [...refs, null] },
  });
  assert.equal(invalidSubmit.error?.code, 'validation_failed');
  const sha = 'b'.repeat(40);
  const submitted = success(await runCli('member', ['submit', task.code, '--run-code', run.run_code,
    '--artifact-kind', 'commit', '--artifact-uri', 'git:' + sha, '--artifact-hash', sha,
    '--evidence-type', 'self_test', '--evidence-result', 'pass', '--acceptance-refs-json', JSON.stringify(refs)]));
  const reviewer = success(await claim('owner', 'verifier', 1053, submitted.base_snapshot));
  const invalidVerify = await post('owner', task, 'verify', {
    run_code: reviewer.run_code, evidence: { result: 'pass', acceptanceRefs: [...refs, 42] },
  });
  assert.equal(invalidVerify.error?.code, 'validation_failed');
  const verify = ['verify', task.code, '--run-code', reviewer.run_code, '--evidence-result', 'pass'];
  assert.equal((await runCli('owner', [...verify, '--acceptance-refs', 'A,B'])).error.code, 'acceptance_refs_unknown');
  const file = join(tmp, 'refs.json');
  writeFileSync(file, JSON.stringify(refs));
  assert.equal(success(await runCli('owner', [...verify, '--acceptance-refs-file', file])).status, 'verified');
});

test('CLI reviewer can return the original delivery after a failed retest without submitting false evidence', async t => {
  const { createTask, runCli, post } = await fixture(t);
  const task = await createTask(1060, 'assigned');
  const receipt = success(await post('member', task, 'web-workflow', {
    action: 'record_delivery', base_snapshot: task.base_snapshot,
    artifact_uri: 'https://example.test/releases/r1', content_hash: 'c'.repeat(40),
    summary: 'Initial smoke checks passed', acceptance_refs: ['AC-1', 'AC-2'],
  }));
  const start = success(await runCli('reviewer', ['review-start', task.code, '--base-snapshot', String(receipt.base_snapshot)]));
  const inspect = async role => success(await runCli(role, ['workflow', task.code])).delivery;
  const submission = (await inspect('reviewer')).submission_code;
  const request = success(await runCli('reviewer', ['review-finish', task.code, '--base-snapshot', String(start.base_snapshot),
    '--submission-code', submission, '--result', 'request_evidence', '--summary', 'Report below',
    '--report-uri', 'https://qa.example/report/42', '--acceptance-refs', 'AC-2']));
  const author = await inspect('member');
  assert.equal(author.can_return_review, false);
  assert.equal(author.review_report_uri, 'https://qa.example/report/42');
  assert.deepEqual(author.review_acceptance_refs, ['AC-2']);
  const waiting = await inspect('reviewer');
  assert.equal(waiting.can_return_review, true);
  assert.equal(waiting.can_finish_review, false);
  assert.equal(waiting.review_evidence_code, author.review_evidence_code);
  const finish = ['review-finish', task.code, '--base-snapshot', String(request.base_snapshot),
    '--submission-code', submission, '--summary', 'AC-2 failed on retest'];
  assert.equal((await runCli('reviewer', [...finish, '--result', 'pass', '--acceptance-refs', 'AC-1,AC-2'])).error.code, 'task_review_state_invalid');
  const result = success(await runCli('reviewer', [...finish, '--result', 'return', '--acceptance-refs-json', '["AC-2"]']));
  assert.equal(result.status, 'failed');
  const after = await inspect('member');
  assert.equal(after.can_return_review, false);
  assert.equal(after.review_report_uri, null);
});
