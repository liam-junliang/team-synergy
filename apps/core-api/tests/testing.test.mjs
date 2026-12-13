import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import { closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb, racingDelivery } from './test-db.mjs';

const fixtures = [];
async function fixture() {
  const db = await openTestDb(); const app = await buildServer({ db, logger: false }); fixtures.push({ app, db });
  const created_at = '2026-10-18T00:00:00Z'; const users = {};
  for (const name of ['owner', 'member', 'viewer', 'outside']) {
    const user = await insertUser(db, { account: `testing.http.${name}`, display_name: name, status: 'active', created_at });
    const token = `testing-http-${name}-token`;
    await db.insert(schema.devices).values({ principal_id: user.id, device_name: name, credential_hash: createHash('sha256').update(token).digest('hex'), created_at });
    users[name] = { ...user, headers: { authorization: `Bearer ${token}` } };
  }
  const team = await insertTeam(db, { name: 'Testing team', owner_principal_id: users.owner.id, created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Testing project', owner_principal_id: users.owner.id, member_policy: 'private', created_at });
  const foreign = await insertProject(db, { team_id: team.id, name: 'Foreign project', owner_principal_id: users.owner.id, member_policy: 'private', created_at });
  for (const name of ['owner', 'member', 'viewer']) await insertProjectMember(db, { project_id: project.id, principal_id: users[name].id, role: name === 'owner' ? 'admin' : name, display_name: name, created_at });
  const feature = await insertFeature(db, { project_id: project.id, title: 'Login' });
  return { db, app, users, project, foreign, feature, root: `/projects/${project.code}` };
}
afterEach(async () => { for (const { app, db } of fixtures.splice(0)) { await app.close(); await closeTestDb(db); } });
function request(c, actor, method, url, payload) { return c.app.inject({ method, url, headers: actor?.headers ?? {}, ...(payload === undefined ? {} : { payload }) }); }
function data(response) { assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().ok, true, response.body); return response.json().data; }
function status(response, expected, code) { assert.equal(response.statusCode, expected, response.body); if (code) assert.equal(response.json().error.code, code); }

test('test HTTP routes use authenticated identity and URL project despite forged camel/snake query or body fields', async () => {
  const c = await fixture(); const { owner, member, outside, viewer } = c.users;
  const testCase = data(await request(c, member, 'POST', `${c.root}/test-cases`, { title: 'Secret case', notes_markdown: 'Private instructions', principalCode: owner.code, principal_code: owner.code }));
  const asset = data(await request(c, member, 'POST', `${c.root}/test-assets`, { title: 'Secret asset', content: 'Private evidence' }));
  assert.equal(testCase.owner_user_code, member.code);
  const foreignCase = data(await request(c, owner, 'POST', `/projects/${c.foreign.code}/test-cases`, { title: 'Other project case' }));
  for (const suffix of ['test-cases', 'test-assets', 'test-executions']) {
    status(await request(c, null, 'GET', `${c.root}/${suffix}`), 401);
    status(await request(c, outside, 'GET', `${c.root}/${suffix}?principalCode=${owner.code}&principal_code=${owner.code}&projectCode=${c.project.code}`), 403, 'project_forbidden');
    status(await request(c, member, 'GET', `/projects/${c.foreign.code}/${suffix}?principalCode=${owner.code}&projectCode=${c.project.code}`), 403);
  }
  const list = data(await request(c, member, 'GET', `${c.root}/test-cases?projectCode=${c.foreign.code}&principalCode=${owner.code}`));
  assert.equal(list.length, 1); assert.equal(list[0].code, testCase.code); assert.notEqual(list[0].code, foreignCase.code);
  status(await request(c, outside, 'GET', `/test-cases/${testCase.code}?principalCode=${owner.code}`), 403);
  status(await request(c, outside, 'GET', `/test-assets/${asset.code}`), 403);
  status(await request(c, viewer, 'POST', `${c.root}/test-cases`, { title: 'Forbidden', principal_code: owner.code }), 403);
  status(await request(c, viewer, 'PATCH', `/test-assets/${asset.code}`, { base_revision: 1, change_summary: 'Forge owner', content: 'Unauthorized', principalCode: owner.code }), 403);
});

test('test HTTP version conflicts, execution snapshots and failed-result defect workflow use stable envelopes', async () => {
  const c = await fixture(); const actor = c.users.member;
  const testCase = data(await request(c, actor, 'POST', `${c.root}/test-cases`, { title: 'Login', steps: [{ action: 'Login', expected: 'Dashboard' }] }));
  const execution = data(await request(c, actor, 'POST', `${c.root}/test-executions`, { title: 'Smoke', environment: 'Stage', tested_version: 'build-1', source: 'ci',
    executor_user_code: c.users.owner.code, results: [{ case_code: testCase.code, case_revision: 1, result: 'fail', actual_result: 'Blank page' }] }));
  assert.equal(execution.executor_user_code, actor.code);
  data(await request(c, actor, 'PATCH', `/test-cases/${testCase.code}`, { base_revision: 1, change_summary: 'Update', title: 'Login v2' }));
  status(await request(c, actor, 'PATCH', `/test-cases/${testCase.code}`, { base_revision: 1, change_summary: 'Stale' }), 409, 'testing_revision_conflict');
  const saved = data(await request(c, c.users.viewer, 'GET', `/test-executions/${execution.code}`));
  assert.equal(saved.results[0].snapshot.title, 'Login'); assert.equal(saved.results[0].is_outdated, true);
  const linked = data(await request(c, actor, 'POST', `/test-executions/${execution.code}/results/${saved.results[0].result_code}/defect`, { feature_code: c.feature.code, severity: 'high' }));
  assert.ok(linked.results[0].defect_code);
  status(await request(c, actor, 'POST', `/test-executions/${execution.code}/results/${saved.results[0].result_code}/defect`, { feature_code: c.feature.code }), 409, 'testing_defect_conflict');
  const [defect] = await c.db.select().from(schema.defects).where(eq(schema.defects.code, linked.results[0].defect_code));
  assert.match(defect.description, /Dashboard/); assert.match(defect.description, /Blank page/);
  const path = `${c.root}/defects/${defect.code}/test-results`;
  const related = data(await request(c, c.users.viewer, 'GET', path));
  assert.deepEqual(related, { project_code: c.project.code, defect_code: defect.code, has_more: false, items: [{
    execution_code: execution.code, result_code: execution.results[0].result_code, case_code: testCase.code, case_revision: 1,
    execution_title: 'Smoke', tested_version: 'build-1', created_at: execution.created_at,
  }] });
  for (const row of [execution, saved, linked, data(await request(c, c.users.viewer, 'GET', `${c.root}/test-executions`))[0]]) {
    assert.equal(row.executor_user_code, actor.code);
    assert.equal(row.executor_display_name, actor.display_name);
  }
  status(await request(c, null, 'GET', path), 401);
  status(await request(c, c.users.outside, 'GET', path + '?principalCode=' + actor.code), 403, 'project_forbidden');
  status(await request(c, c.users.owner, 'GET', `/projects/${c.foreign.code}/defects/${defect.code}/test-results?projectCode=${c.project.code}`), 404, 'defect_not_found');
  status(await request(c, actor, 'POST', `${c.root}/test-assets`, { title: 'Unsafe URL', storage_kind: 'url', url: 'javascript:alert(1)' }), 422, 'testing_invalid');
  status(await request(c, actor, 'POST', `${c.root}/test-executions`, { title: 'Missing context', results: [] }), 400);
});

async function failedResult(c) {
  const { member } = c.users;
  const item = data(await request(c, member, 'POST', c.root + '/test-cases', { title: 'Login' }));
  const execution = data(await request(c, member, 'POST', c.root + '/test-executions', {
    title: 'Smoke', environment: 'Test', tested_version: 'v1', results: [{ case_code: item.code, case_revision: 1, result: 'fail' }],
  }));
  const path = `/test-executions/${execution.code}/results/${execution.results[0].result_code}/defect`;
  return input => request(c, member, 'POST', path, input);
}

const report = feature => ({ feature_code: feature.code, severity: 'high', title: 'Login', action_steps: 'Sign in',
  expected_result: 'Dashboard', actual_result: 'Blank', evidence: [{ kind: 'text', text: 'No page' }] });

test('test defect association checks the selected status only within the same project and preserves historical replay', async () => {
  const c = await fixture();
  const link = await failedResult(c);
  const foreign = await insertFeature(c.db, { project_id: c.foreign.id, title: 'Foreign' });
  const [local, other] = await c.db.insert(schema.defects).values([c.feature, foreign].map(feature => ({
    feature_id: feature.id, title: 'Login', severity: 'high', description: 'Original failure', reported_by: c.users.owner.id, status: 'closed',
  }))).returning();
  const selected = { defect_code: local.code, expected_defect_status: 'reported' };
  status(await link({ ...selected, defect_code: other.code }), 422, 'testing_invalid');
  status(await link(selected), 409, 'testing_defect_changed');
  status(await link({ ...selected, expected_defect_status: 'unknown' }), 400);
  status(await link({ feature_code: c.feature.code, expected_defect_status: 'closed' }), 422, 'testing_invalid');
  const audits = () => c.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'test_execution.defect_linked'));
  assert.equal((await audits()).length, 0);
  assert.equal((await c.db.select().from(schema.testExecutionResults))[0].defect_code, null);
  const linked = data(await link({ ...selected, expected_defect_status: 'closed' }));
  assert.equal(linked.results[0].defect_code, local.code);
  assert.deepEqual(data(await link(selected)), linked);
  status(await link({ defect_code: other.code }), 409, 'testing_defect_conflict');
  assert.equal((await audits()).length, 1);
  const legacyLink = await failedResult(c);
  assert.equal(data(await legacyLink({ defect_code: local.code })).results[0].defect_code, local.code);
  assert.equal((await audits()).length, 2);
});

test('test defect association rechecks the defect after waiting on a concurrent status change', async () => {
  const c = await fixture();
  const link = await failedResult(c);
  const { defect_code } = data(await request(c, c.users.member, 'POST', '/defects', report(c.feature)));
  const response = await racingDelivery(
    holder => holder.query('select id from defects where code=$1 for update', [defect_code]),
    () => link({ defect_code, expected_defect_status: 'reported' }),
    holder => holder.query("update defects set status='rejected' where code=$1", [defect_code]));
  status(response, 409, 'testing_defect_changed');
  assert.equal((await c.db.select().from(schema.testExecutionResults))[0].defect_code, null);
  assert.equal(data(await link({ defect_code, expected_defect_status: 'rejected' })).results[0].defect_code, defect_code);
});

test('test defect creation and ordinary reports reject archived features but existing links still work', async () => {
  const c = await fixture();
  const link = await failedResult(c);
  const create = () => request(c, c.users.member, 'POST', '/defects', report(c.feature));
  const { defect_code } = data(await create());
  const response = await racingDelivery(
    holder => holder.query('select id from features where id=$1 for update', [c.feature.id]),
    () => link({ feature_code: c.feature.code }),
    holder => holder.query("update features set status='archived' where id=$1", [c.feature.id]));
  status(response, 409, 'defect_feature_archived');
  status(await create(), 409, 'defect_feature_archived');
  assert.equal((await c.db.select().from(schema.defects)).length, 1);
  assert.equal((await c.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'defect.reported'))).length, 1);
  assert.equal(data(await link({ defect_code, expected_defect_status: 'reported' })).results[0].defect_code, defect_code);
  const history = data(await request(c, c.users.viewer, 'GET', `${c.root}/defects/${defect_code}/test-results`));
  assert.equal(history.items.length, 1);
  await c.db.update(schema.features).set({ status: 'delivered' }).where(eq(schema.features.id, c.feature.id));
  assert.ok(data(await create()).defect_code);
});

test('ordinary defect reports recheck an archived feature after waiting for a writer', async () => {
  const c = await fixture();
  const response = await racingDelivery(
    holder => holder.query('select id from features where id=$1 for update', [c.feature.id]),
    () => request(c, c.users.member, 'POST', '/defects', report(c.feature)),
    holder => holder.query("update features set status='archived' where id=$1", [c.feature.id]));
  status(response, 409, 'defect_feature_archived');
  assert.equal((await c.db.select().from(schema.defects)).length, 0);
  assert.equal((await c.db.select().from(schema.auditEvents)).length, 0);
});

for (const target of ['feature', 'defect']) {
  test('test result linking rechecks membership after waiting for the ' + target, async () => {
    const c = await fixture();
    const link = await failedResult(c);
    const { defect_code } = data(await request(c, c.users.member, 'POST', '/defects', report(c.feature)));
    const response = await racingDelivery(
      holder => target === 'feature' ? holder.query('select id from features where id=$1 for update', [c.feature.id])
        : holder.query('select id from defects where code=$1 for update', [defect_code]),
      () => link(target === 'feature' ? { feature_code: c.feature.code } : { defect_code, expected_defect_status: 'reported' }),
      holder => holder.query("update members set role='viewer' where principal_id=$1 and project_id=$2", [c.users.member.id, c.project.id]));
    status(response, 403, 'project_forbidden');
    assert.equal((await c.db.select().from(schema.defects)).length, 1);
    assert.equal((await c.db.select().from(schema.testExecutionResults))[0].defect_code, null);
    assert.equal((await c.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'test_execution.defect_linked'))).length, 0);
  });
}
