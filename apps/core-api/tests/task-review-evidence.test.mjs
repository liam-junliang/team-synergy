import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { createPublicCode } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { remoteMcpTools } from '../dist/remote-mcp-tools.js';
import { setupTaskWorkflow } from './task-web-fixture.mjs';

const report = 'https://qa.example/reports/regression-42';
const delivery = {
  action: 'record_delivery', artifact_uri: 'https://forge.example/submission', content_hash: 'b'.repeat(40),
  acceptance_refs: ['AC-1', 'AC-2'], summary: 'Checked both cases',
};

function connector({ db, task, project, actors }, name, allowTaskWrite = true) {
  const user = actors[name];
  const tools = remoteMcpTools(db, {
    connectionCode: createPublicCode(), principalCode: user.code, projectCode: project.code,
    allowPersonalMemory: false, allowTaskWrite,
  }, async () => assert.fail('unexpected bridge call'), 'https://example.test', undefined, false, undefined, false,
  async (tx, actor, scope) => {
    assert.notEqual(tx, db);
    assert.equal(actor.principalCode, user.code);
    assert.equal(scope.principalId, user.id);
    assert.equal(scope.projectId, project.id);
  });
  return (tool, args = {}) => tools.find(item => item.name === tool).execute({ task_code: task.code, ...args });
}

async function requested(t) {
  const state = await setupTaskWorkflow(t);
  const { apply, inspect, success } = state;
  await success(apply('original', delivery));
  const submission_code = (await inspect()).delivery.submission_code;
  await success(apply('next', { action: 'start_review' }));
  const request = await success(apply('next', { action: 'finish_review', result: 'request_evidence', submission_code,
    acceptance_refs: ['AC-2'], summary: 'Supply the log listed in the report', report_uri: report }));
  return { ...state, submission_code, base_snapshot: request.base_snapshot };
}

test('the assigned independent reviewer may return a failed retest without recording a false self-test pass', async t => {
  const state = await requested(t);
  const { inspect, apply, current, success, submission_code, base_snapshot, actors } = state;
  const input = { action: 'finish_review', submission_code, base_snapshot, result: 'return',
    summary: 'The regression still fails on the pinned commit', acceptance_refs: ['AC-2'] };
  const before = await current();
  for (const [actor, patch] of [
    ['original', {}], ['viewer', {}], ['owner', {}],
    ['next', { submission_code: createPublicCode() }], ['next', { base_snapshot: base_snapshot - 1 }],
    ['next', { result: 'pass', acceptance_refs: delivery.acceptance_refs }], ['next', { result: 'request_evidence' }],
    ['next', { acceptance_refs: [] }], ['next', { acceptance_refs: ['unknown'] }],
  ]) assert.equal((await apply(actor, { ...input, ...patch })).ok, false);
  assert.deepEqual((await current()).evidences, before.evidences);
  assert.equal((await inspect()).base_snapshot, base_snapshot);
  const result = await success(apply('next', input));
  assert.equal(result.status, 'failed');
  assert.equal(result.base_snapshot, base_snapshot + 1);
  assert.equal((await apply('next', input)).ok, false);
  const after = await current();
  assert.equal(after.evidences.length, before.evidences.length + 1);
  assert.equal(after.evidences.at(-1).type, 'verifier_review');
  assert.equal(after.evidences.at(-1).result, 'fail');
  assert.equal(after.evidences.at(-1).summary, input.summary);
  assert.equal(after.artifacts.length, 1);
  const returned = (await inspect('next')).delivery;
  assert.equal(returned.review_status, 'returned');
  assert.equal(returned.reviewer_code, actors.next.code);
  assert.equal(returned.can_return_review, false);
  assert.equal(returned.review_evidence_code, null);
  await connector(state, 'owner')('assign_task', { base_snapshot: result.base_snapshot, assignee_principal_code: actors.original.code });
  await success(apply('original', { ...delivery, artifact_uri: 'https://forge.example/reworked', content_hash: 'c'.repeat(40) }));
  const next = (await inspect('next')).delivery;
  assert.notEqual(next.submission_code, submission_code);
  assert.equal(next.review_status, 'waiting');
  assert.equal(next.review_report_uri, null);
  assert.equal(next.review_reason, null);
  assert.equal(next.can_return_review, false);
});

test('a supplement racing a return can only resolve the outstanding request once', async t => {
  const { current, call, workflow, inspect, submission_code, base_snapshot } = await requested(t);
  const before = await current();
  const shared = { submission_code, base_snapshot, acceptance_refs: ['AC-2'] };
  const [returned, supplemented] = await Promise.all([
    call('next', workflow, { ...shared, action: 'finish_review', result: 'return', summary: 'Still failing' }),
    call('original', workflow, { ...shared, action: 'supplement_evidence', summary: 'Passed locally' }),
  ]);
  assert.equal(Number(returned.ok) + Number(supplemented.ok), 1);
  assert.equal((returned.ok ? supplemented : returned).error.code, 'base_snapshot_mismatch');
  const after = await current();
  assert.equal(after.base_snapshot, base_snapshot + 1);
  assert.equal(after.evidences.length, before.evidences.length + 1);
  assert.equal(after.evidences.at(-1).result, returned.ok ? 'fail' : 'pass');
  assert.equal((await inspect()).delivery.review_status, returned.ok ? 'returned' : 'waiting');
});

test('after reassignment only the new reviewer may return through MCP, never approve while evidence is pending', async t => {
  const state = await requested(t);
  const { actors, base_snapshot, submission_code, current, apply, success } = state;
  const next = connector(state, 'next');
  const owner = connector(state, 'owner');
  const evidence = (await current()).evidences.at(-1);
  const read = async call => (await call('get_task_workflow')).delivery;
  assert.equal((await read(next)).can_return_review, true);
  assert.equal((await read(next)).can_finish_review, false);
  assert.equal((await read(connector(state, 'next', false))).can_return_review, false);
  assert.equal((await read(connector(state, 'original'))).can_return_review, false);
  const reassigned = await success(apply('owner', { action: 'assign_review', base_snapshot,
    reviewer_principal_code: actors.owner.code, reason: 'Taking over the review' }));
  const pending = await read(owner);
  assert.equal(pending.review_evidence_code, evidence.evidence_code);
  assert.equal(pending.review_report_uri, report);
  assert.deepEqual(pending.review_acceptance_refs, ['AC-2']);
  assert.equal(pending.review_reason, evidence.summary);
  assert.equal(pending.can_return_review, true);
  assert.equal((await read(next)).can_return_review, false);
  const args = { base_snapshot: reassigned.base_snapshot, submission_code, result: 'return',
    acceptance_refs: ['AC-2'], summary: 'Reproduced the failure' };
  await assert.rejects(next('finish_task_review', args), { code: 'task_review_assigned' });
  await assert.rejects(owner('finish_task_review', { ...args, result: 'pass', acceptance_refs: delivery.acceptance_refs }),
    { code: 'task_review_state_invalid' });
  assert.equal((await owner('finish_task_review', args)).status, 'failed');
});

test('supplemental request links and references belong to the current round, including paged task details', async t => {
  const state = await requested(t);
  const { db, task, apply, success, inspect, current, submission_code } = state;
  const call = connector(state, 'original');
  const first = (await current()).evidences.at(-1);
  await db.update(schema.tasks).set({ brief: '测试记录'.repeat(15000) }).where(eq(schema.tasks.id, task.id));
  let json = '';
  let page = await call('get_task');
  assert.equal(page.partial, true);
  while (page) {
    json += page.content_json;
    page = page.next_cursor ? await call('get_task', { content_cursor: page.next_cursor }) : null;
  }
  assert.equal(JSON.parse(json).evidences.at(-1).report_uri, report);
  const pending = (await inspect('original')).delivery;
  assert.equal(pending.review_evidence_code, first.evidence_code);
  assert.equal(pending.review_report_uri, report);
  assert.deepEqual(pending.review_acceptance_refs, ['AC-2']);
  await success(apply('original', { action: 'supplement_evidence', submission_code, acceptance_refs: ['AC-2'], summary: 'Added the log' }));
  const waiting = (await call('get_task_workflow')).delivery;
  assert.equal(waiting.review_status, 'waiting');
  assert.equal(waiting.review_report_uri, null);
  assert.equal(waiting.review_evidence_code, null);
  assert.deepEqual(waiting.review_acceptance_refs, []);
  await success(apply('next', { action: 'start_review' }));
  await success(apply('next', { action: 'finish_review', result: 'request_evidence', submission_code,
    acceptance_refs: [], summary: 'Another issue', report_uri: report + '/follow-up' }));
  const latest = (await call('get_task_workflow')).delivery;
  assert.notEqual(latest.review_evidence_code, first.evidence_code);
  assert.equal(latest.review_report_uri, report + '/follow-up');
  assert.equal(latest.review_reason, 'Another issue');
  assert.deepEqual(latest.review_acceptance_refs, []);
});

test('historical local paths, credentials and command lines stay out of MCP and workflow evidence links', async t => {
  const state = await requested(t);
  const { db, current, inspect } = state;
  const call = connector(state, 'original');
  const code = (await current()).evidences.at(-1).evidence_code;
  for (const report_uri of ['file:///private/must-not-show', 'http://example.test/must-not-show', 'https://login:must-not-show@example.test/report']) {
    await db.update(schema.evidences).set({ report_uri, command: 'must-not-show' }).where(eq(schema.evidences.code, code));
    const task = await call('get_task');
    const workflow = await call('get_task_workflow');
    assert.equal(task.evidences.at(-1).report_uri, null);
    assert.equal(workflow.delivery.review_report_uri, null);
    assert.equal((await inspect('original')).delivery.review_report_uri, null);
    assert.equal(workflow.delivery.review_evidence_code, code);
    assert.doesNotMatch(JSON.stringify([task, workflow]), /must-not-show/);
  }
});

test('historical reassignment text does not override the linked evidence request', async t => {
  const state = await requested(t);
  const { db, task, inspect, current } = state;
  const requestedEvidence = (await current()).evidences.at(-1);
  await db.update(schema.taskWebReviews).set({ reason: 'Assignment details' }).where(eq(schema.taskWebReviews.task_id, task.id));
  assert.equal((await inspect('original')).delivery.review_reason, requestedEvidence.summary);
  assert.equal((await connector(state, 'original')('get_task_workflow')).delivery.review_reason, requestedEvidence.summary);
});

test('large review references use the same cursor contract as get_task and cannot cross authorization or workflow changes', async t => {
  const state = await requested(t);
  const { db, task, current, inspect, success, apply, submission_code } = state;
  const code = (await current()).evidences.at(-1).evidence_code;
  const refs = ['验收项'.repeat(15000), 'AC-2'];
  await db.update(schema.tasks).set({ acceptance: JSON.stringify(refs.map(id => ({ id, text: 'Check' }))) }).where(eq(schema.tasks.id, task.id));
  await db.update(schema.evidences).set({ acceptance_refs: JSON.stringify(refs) }).where(eq(schema.evidences.code, code));
  const call = connector(state, 'next');
  const read = content_cursor => call('get_task_workflow', content_cursor ? { content_cursor } : {});
  const first = await read();
  assert.equal(first.partial, true);
  assert.ok(first.next_cursor);
  assert.match(first.nextStep, /content_cursor.*content_json/);
  assert.equal(first.base_snapshot, state.base_snapshot);
  let body = '';
  for (let page = first; page; page = page.next_cursor ? await read(page.next_cursor) : null) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 128_000);
    body += page.content_json;
  }
  const result = JSON.parse(body);
  assert.equal(result.delivery.review_evidence_code, code);
  assert.deepEqual(result.delivery.review_acceptance_refs, refs);
  assert.deepEqual(result.delivery, (await inspect('next')).delivery);
  await assert.rejects(connector(state, 'next', false)('get_task_workflow', { content_cursor: first.next_cursor }), { code: 'agent_content_changed' });
  await success(apply('original', { action: 'supplement_evidence', submission_code, acceptance_refs: ['AC-2'], summary: 'Added log' }));
  await assert.rejects(read(first.next_cursor), { code: 'agent_content_changed' });
  const fresh = await read();
  assert.equal(fresh.partial, undefined);
  assert.equal(fresh.delivery.review_status, 'waiting');
});
