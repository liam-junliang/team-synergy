import { test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createTestingUseCases } from '../dist/index.js';
import { insertFeature, insertProject, insertTask, insertUser, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
function data(result) { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; }
function rejected(result, code) { assert.equal(result.ok, false, JSON.stringify(result)); if (code) assert.equal(result.error.code, code); }
async function setup() {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'testing.owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    { key: 'admin', account: 'testing.admin', displayName: 'Admin', projectRole: 'admin' },
    { key: 'author', account: 'testing.author', displayName: 'Author', projectRole: 'member' },
    { key: 'peer', account: 'testing.peer', displayName: 'Peer', projectRole: 'member' },
    { key: 'viewer', account: 'testing.viewer', displayName: 'Viewer', projectRole: 'viewer' },
  ] });
  const outsider = await insertUser(db, { account: 'testing.outside', displayName: 'Outside' });
  const foreign = await insertProject(db, { teamId: seeded.team.id, name: 'Other project' });
  const feature = await insertFeature(db, { projectId: seeded.project.id, title: 'Login' });
  const foreignFeature = await insertFeature(db, { projectId: foreign.id, title: 'Foreign feature' });
  return { db, ...seeded, outsider, foreign, feature, foreignFeature, uc: createTestingUseCases(db),
    base: { projectCode: seeded.project.code, principalCode: seeded.users.author.code } };
}
function caseInput(extra = {}) { return { title: 'Login case', steps: [{ action: 'Submit login', expected: 'Open dashboard' }], ...extra }; }
function runInput(testCase, extra = {}) { return { title: 'Release smoke', environment: 'Staging Chrome', tested_version: 'build-42',
  results: [{ case_code: testCase.code, case_revision: testCase.current_revision, result: 'fail', actual_result: 'HTTP 500', report_urls: ['https://example.com/report/42'] }], ...extra }; }

async function measured(db, operation) {
  const client = await db.$client.connect();
  const sql = [];
  let bytes = 0, count = 0;
  try {
    const store = drizzle({ query: async (...args) => {
      const result = await client.query(...args);
      bytes += Buffer.byteLength(JSON.stringify(result.rows));
      count += result.rows.length;
      return result;
    } }, { schema, logger: { logQuery: query => sql.push(query) } });
    const value = data(await operation(createTestingUseCases(store)));
    return { value, sql, budget: { queries: sql.length, rows: count, bytes } };
  } finally {
    client.release();
  }
}

function compare(t, name, one, many, max) {
  t.diagnostic(name + ' 1/50 ' + JSON.stringify([one.budget, many.budget]));
  assert.equal(many.budget.queries, one.budget.queries);
  assert.ok(many.budget.queries <= max);
  assert.doesNotMatch(many.sql.join(' '), /password_hash|bind_token_hash/);
}

const file = { file_name: 'fixture.txt', mime_type: 'text/plain', content_base64: Buffer.alloc(32768, 65).toString('base64') };

for (const type of ['Case', 'Asset']) {
  const isCase = type === 'Case';
  const definitions = isCase ? schema.testCases : schema.testAssets;
  const revisions = isCase ? schema.testCaseRevisions : schema.testAssetRevisions;
  const input = isCase ? caseInput({ suite: 'Smoke', notes_markdown: 'Needle' })
    : { title: 'Fixture', storage_kind: 'file', purpose: 'data', file, content: 'Needle' };

  test(type + ' list keeps a fixed budget for 1/50 definitions and never transfers attachment bytes', async t => {
    const { db, uc, project, users, outsider, base } = await setup();
    const first = data(await uc['create' + type]({ ...base, input }));
    const [origin] = await db.select().from(definitions);
    const [revision] = await db.select().from(revisions);
    const read = filter => measured(db, api => api['list' + type + 's']({ ...base, ...filter }));
    const one = await read();
    const more = await db.insert(definitions).values(Array.from({ length: 49 }, (_, i) => ({
      project_id: project.id, title: 'Header ' + i, summary: '', current_revision: 1,
      owner_principal_id: i % 2 ? users.author.id : users.peer.id, created_at: 't0', updated_at: origin.updated_at,
    }))).returning();
    await db.insert(revisions).values(more.map((document, i) => ({
      document_id: document.id, revision: 1, content_json: JSON.stringify({ ...JSON.parse(revision.content_json), title: 'Body ' + i }),
      change_summary: 'Initial', created_by: users.admin.id, created_at: 't0',
    })));
    const many = await read();
    compare(t, type + ' list', one, many, 4);
    assert.deepEqual(many.value.map(row => row.code), [...more].reverse().map(row => row.code).concat(first.code));
    assert.equal(many.value[0].owner_user_code, users.peer.code);
    assert.equal(many.value[0].can_edit, false);
    assert.equal(many.value[1].can_edit, true);
    assert.ok((await read({ principalCode: users.admin.code })).value.every(row => row.can_edit));
    assert.ok((await read({ principalCode: users.viewer.code })).value.every(row => !row.can_edit));
    assert.equal((await read({ query: ' nEedle ' })).value.length, 50);
    assert.equal((await read({ query: 'missing' })).value.length, 0);
    rejected(await uc['list' + type + 's']({ ...base, principalCode: outsider.code }), 'project_forbidden');
    if (!isCase) {
      assert.ok(many.budget.bytes < 100_000);
      assert.equal('content_base64' in many.value[0].file, false);
      assert.equal((await read({ query: file.content_base64.slice(0, 80) })).value.length, 0);
      assert.equal(first.file.content_base64, file.content_base64);
    }
  });

  test(type + ' detail reads 1/50 immutable revisions and their authors in a fixed budget', async t => {
    const { db, uc, base, users, outsider } = await setup();
    const first = data(await uc['create' + type]({ ...base, input }));
    const [origin] = await db.select().from(definitions);
    const [revision] = await db.select().from(revisions);
    const read = () => measured(db, api => api['get' + type](origin.code, users.author.code));
    const one = await read();
    const authors = await db.insert(schema.users).values(Array.from({ length: 49 }, (_, i) => ({
      account: 'history-' + i, display_name: 'Author ' + i, created_at: 't0',
    }))).returning();
    await db.insert(revisions).values(authors.map((actor, i) => ({
      document_id: origin.id, revision: i + 2, content_json: JSON.stringify({ ...JSON.parse(revision.content_json), title: 'Body ' + i }),
      change_summary: 'Next ' + i, created_by: actor.id, created_at: 't1',
    })));
    await db.update(definitions).set({ current_revision: 50 }).where(eq(definitions.id, origin.id));
    const many = await read();
    compare(t, type + ' immutable history', one, many, 5);
    assert.deepEqual(one.value, first);
    assert.equal(many.value.current_revision, 50);
    assert.equal(many.value.title, 'Body 48');
    assert.equal(many.value.revisions[0].created_by_user_code, authors.at(-1).code);
    assert.deepEqual(many.value.revisions.at(-1), first.revisions[0]);
    if (!isCase) assert.equal(many.value.revisions[12].file.content_base64, file.content_base64);
    rejected(await uc['get' + type](origin.code, outsider.code), 'project_forbidden');
  });
}

test('execution summaries aggregate all result states for 1/50 executions without loading evidence or snapshots', async t => {
  const { db, uc, users, base, project, outsider } = await setup();
  const item = data(await uc.createCase({ ...base, input: caseInput() }));
  const first = data(await uc.createExecution({ ...base, input: runInput(item) }));
  const [execution] = await db.select().from(schema.testExecutions);
  const read = query => measured(db, api => api.listExecutions({ ...base, query }));
  const one = await read();
  const more = await db.insert(schema.testExecutions).values(Array.from({ length: 49 }, (_, i) => ({
    project_id: project.id, title: 'Release ' + i, environment: 'Test lab', tested_version: 'v' + i,
    commit_sha: '', source: 'manual', notes_markdown: 'NOTE', assets_json: JSON.stringify([{ marker: 'x'.repeat(32768) }]),
    executor_principal_id: users.admin.id, created_at: execution.created_at,
  }))).returning({ id: schema.testExecutions.id, code: schema.testExecutions.code });
  const states = ['pass', 'pass', 'not_run', 'fail', 'skipped', 'blocked'];
  await db.insert(schema.testExecutionResults).values(more.slice(1).flatMap(row => states.map((result, i) => ({
    execution_id: row.id, case_code: 'C' + i, case_revision: 1, result,
    actual_result: 'details', notes: '', report_urls_json: '[]', snapshot_json: '{"evidence":"private"}',
  }))));
  const many = await read();
  compare(t, 'Execution list', one, many, 4);
  assert.ok(many.budget.bytes < 45_000);
  assert.doesNotMatch(many.sql.join(' '), /assets_json|snapshot_json|report_urls_json|actual_result/);
  assert.deepEqual(many.value.map(row => row.code), [...more].reverse().map(row => row.code).concat(first.code));
  assert.equal(many.value[0].executor_user_code, users.admin.code);
  assert.equal(many.value[0].executor_display_name, 'Admin');
  assert.equal(many.value.at(-1).executor_display_name, 'Author');
  assert.deepEqual(many.value[0].counts, { not_run: 1, pass: 2, fail: 1, skipped: 1, blocked: 1 });
  assert.deepEqual(many.value.at(-2).counts, { not_run: 0, pass: 0, fail: 0, skipped: 0, blocked: 0 });
  assert.deepEqual(many.value.at(-1).counts, first.counts);
  assert.equal((await read(' test LAB ')).value.length, 49);
  assert.equal((await read('no matches')).value.length, 0);
  rejected(await uc.listExecutions({ ...base, principalCode: outsider.code }), 'project_forbidden');
  await db.update(schema.testExecutions).set({ executor_principal_id: -1n }).where(eq(schema.testExecutions.id, execution.id));
  for (const row of [data(await uc.getExecution(first.code, users.viewer.code)), (await read()).value.at(-1)]) {
    assert.equal(row.executor_user_code, '');
    assert.equal(row.executor_display_name, null);
  }
});

test('defect results use only linked project failures and retain recorded case versions without evidence bodies', async t => {
  const { db, uc, users, base, project, foreign, feature, foreignFeature, outsider } = await setup();
  const item = data(await uc.createCase({ ...base, input: caseInput() }));
  const execution = data(await uc.createExecution({ ...base, input: runInput(item) }));
  const [defect, sameName, other] = await db.insert(schema.defects).values([feature, feature, foreignFeature].map(row => ({
    feature_id: row.id, title: 'Identical title', severity: 'high', reported_by: users.author.id,
    description: '测试执行：' + execution.code, evidence_json: JSON.stringify([{ body: 'x'.repeat(32_768) }]),
  }))).returning({ code: schema.defects.code });
  const viewer = { projectCode: project.code, principalCode: users.viewer.code, defectCode: defect.code };
  const read = (cmd = viewer) => measured(db, api => api.listDefectTestResults(cmd));
  assert.deepEqual((await read()).value, { project_code: project.code, defect_code: defect.code, items: [], has_more: false });
  rejected(await uc.listDefectTestResults({ ...viewer, principalCode: outsider.code }), 'project_forbidden');
  for (const defectCode of [other.code, 'missing', '']) {
    rejected(await uc.listDefectTestResults({ ...viewer, defectCode }), 'defect_not_found');
  }
  const linked = data(await uc.linkResultDefect({ code: execution.code, resultCode: execution.results[0].result_code,
    principalCode: users.admin.code, input: { defect_code: defect.code } }));
  assert.equal(linked.executor_display_name, 'Author');
  data(await uc.reviseCase({ code: item.code, principalCode: base.principalCode,
    input: { base_revision: 1, title: 'Changed', change_summary: 'New version' } }));
  const one = await read();
  assert.deepEqual(one.value.items, [{
    execution_code: execution.code, result_code: execution.results[0].result_code, case_code: item.code, case_revision: 1,
    execution_title: execution.title, tested_version: execution.tested_version, created_at: execution.created_at,
  }]);
  assert.deepEqual((await read({ ...viewer, defectCode: sameName.code })).value.items, []);
  const large = 'private'.repeat(8192);
  const runs = await db.insert(schema.testExecutions).values(Array.from({ length: 12 }, (_, i) => ({
    project_id: i === 11 ? foreign.id : project.id, title: 'Release smoke', environment: 'Lab', tested_version: 'v' + i,
    commit_sha: '', source: 'ci', notes_markdown: large, assets_json: JSON.stringify([{ large }]),
    executor_principal_id: users.admin.id, created_at: '2099-01-0' + (i === 0 ? '3' : '2') + 'T00:00:00Z',
  }))).returning({ id: schema.testExecutions.id, code: schema.testExecutions.code });
  const add = (run, caseCode = item.code, result = 'fail') => ({ execution_id: run.id, case_code: caseCode, case_revision: 2, result,
    actual_result: large, notes: large, report_urls_json: JSON.stringify([large]), snapshot_json: JSON.stringify({ large }), defect_code: defect.code });
  const resultCodes = { code: schema.testExecutionResults.code };
  await db.insert(schema.testExecutionResults).values([add(runs[11]), add(runs[10], item.code, 'pass'), add(runs[10], 'blocked-case', 'blocked')]);
  const firstNine = await db.insert(schema.testExecutionResults).values(runs.slice(0, 9).map(run => add(run))).returning(resultCodes);
  const ten = await read();
  assert.equal(ten.value.items.length, 10);
  assert.equal(ten.value.has_more, false);
  const [extra, latest] = await db.insert(schema.testExecutionResults).values([add(runs[9]), add(runs[0], 'second-case')]).returning(resultCodes);
  const many = await read();
  t.diagnostic('Defect test results 1/12 ' + JSON.stringify([one.budget, many.budget]));
  assert.equal(many.value.has_more, true);
  const expected = [latest, firstNine[0], extra, ...firstNine.slice(1).reverse()].slice(0, 10).map(row => row.code);
  assert.deepEqual(many.value.items.map(row => row.result_code), expected);
  assert.deepEqual((await read()).value, many.value);
  assert.equal(many.budget.queries, one.budget.queries);
  assert.ok(many.budget.queries <= 5 && many.budget.rows <= 13 && many.budget.bytes < 5_000);
  assert.doesNotMatch(many.sql.join(' '), /assets_json|snapshot_json|notes_markdown|report_urls_json|actual_result|description|evidence_json/);
  await db.update(schema.features).set({ project_id: foreign.id }).where(eq(schema.features.id, feature.id));
  rejected(await uc.listDefectTestResults(viewer), 'defect_not_found');
});

test('recording 1/50 exact case and asset versions batches authors and Git repositories without reading file bytes', async t => {
  const { db, uc, base, project, users } = await setup();
  const [repo] = await db.insert(schema.projectRepositories).values({ project_id: project.id, name: 'Main',
    remote_url: 'https://example.com/main.git', created_by: users.author.id, created_at: 't0', updated_at: 't0' }).returning();
  const git = data(await uc.createAsset({ ...base, input: { title: 'Suite', storage_kind: 'git', git: { repository_code: repo.code, ref: 'main', path: 'tests' } } }));
  const first = data(await uc.createCase({ ...base, input: caseInput({ asset_codes: [git.code] }) }));
  const assetRevision = (await db.select().from(schema.testAssetRevisions))[0];
  const caseRevision = (await db.select().from(schema.testCaseRevisions))[0];
  const definitions = Array.from({ length: 49 }, (_, i) => ({ project_id: project.id, title: 'Fixture ' + i,
    summary: '', current_revision: 2, owner_principal_id: users.author.id, created_at: 't0', updated_at: 't1' }));
  const cases = await db.insert(schema.testCases).values(definitions).returning();
  const assets = await db.insert(schema.testAssets).values(definitions).returning();
  await db.insert(schema.testAssetRevisions).values(assets.flatMap((row, i) => [1, 2].map(revision => ({
    document_id: row.id, revision, content_json: JSON.stringify({ ...JSON.parse(assetRevision.content_json), title: 'Git ' + i + ' v' + revision }),
    change_summary: 'Save', created_by: users.admin.id, created_at: 't1',
  }))));
  await db.insert(schema.testCaseRevisions).values(cases.flatMap((row, i) => [1, 2].map(revision => ({
    document_id: row.id, revision, content_json: JSON.stringify({ ...JSON.parse(caseRevision.content_json),
      asset_codes: [assets[i].code], title: 'Case ' + i + ' v' + revision }),
    change_summary: 'Save', created_by: users.peer.id, created_at: 't1',
  }))));
  const results = [first, ...cases].map((row, i) => ({ case_code: row.code, case_revision: i % 2 + 1, result: 'pass' }));
  const refs = [git, ...assets].map((row, i) => ({ asset_code: row.code, revision: i % 2 + 1 }));
  const submit = size => measured(db, api => api.createExecution({ ...base, input: runInput(first, {
    results: results.slice(0, size).reverse(), asset_refs: refs.slice(0, size), commit_sha: 'b'.repeat(40),
  }) }));
  const one = await submit(1);
  const many = await submit(50);
  compare(t, 'Record execution', one, many, 24);
  assert.deepEqual(many.value.results.map(row => row.case_code), results.map(row => row.case_code).reverse());
  assert.equal(many.value.results[0].snapshot.title, 'Case 48 v2');
  assert.equal(many.value.results[0].snapshot.created_by_user_code, users.peer.code);
  assert.equal(many.value.results[1].is_outdated, true);
  assert.equal(many.value.assets[1].snapshot.title, 'Git 0 v2');
  assert.equal(many.value.assets[1].snapshot.created_by_user_code, users.admin.code);
  assert.ok(many.value.assets.every(row => row.snapshot.git.commit === 'b'.repeat(40) && row.snapshot.git.remote_url === repo.remote_url));
  assert.deepEqual(data(await uc.getExecution(many.value.code, users.author.code)), many.value);
  const attachment = data(await uc.createAsset({ ...base, input: { title: 'Data', storage_kind: 'file', file } }));
  const recorded = await measured(db, api => api.createExecution({ ...base, input: runInput(first, {
    asset_refs: [refs[0], { asset_code: attachment.code, revision: 1 }], commit_sha: 'c'.repeat(40),
  }) }));
  assert.ok(recorded.budget.bytes < 25_000);
  assert.equal('content_base64' in recorded.value.assets[1].snapshot.file, false);
});

test('definition references validate 1/50 requirements and assets without a lookup per reference', async t => {
  const { db, project, feature, users, base } = await setup();
  const requirements = await db.insert(schema.requirements).values(Array.from({ length: 50 }, (_, i) => ({
    title: 'Req ' + i, feature_id: feature.id, owner_principal_id: users.author.id,
  }))).returning();
  const assets = await db.insert(schema.testAssets).values(Array.from({ length: 50 }, (_, i) => ({
    project_id: project.id, title: 'Asset ' + i, summary: '', current_revision: 1,
    owner_principal_id: users.author.id, created_at: 't0', updated_at: 't0',
  }))).returning();
  const create = size => measured(db, api => api.createCase({ ...base, input: caseInput({
    requirement_codes: requirements.slice(0, size).map(row => row.code),
    asset_codes: assets.slice(0, size).map(row => row.code),
  }) }));
  const one = await create(1);
  const many = await create(50);
  compare(t, 'Validate references', one, many, 22);
  assert.deepEqual(many.value.requirement_codes, requirements.map(row => row.code));
  assert.deepEqual(many.value.asset_codes, assets.map(row => row.code));
  assert.match(many.sql.at(-1), /^commit/i);
});

for (const [kind, change, expected] of [
  ['Case', 'admin demotion', 'testing_forbidden'],
  ['Asset', 'owner change', 'testing_forbidden'],
  ['Case', 'viewer', 'project_forbidden'],
  ['Asset', 'removal', 'project_forbidden'],
  ['Case', 'stale and demoted', 'testing_forbidden'],
  ['Asset', 'moved', 'test_asset_not_found'],
]) {
  test(kind + ' edit rechecks ' + change + ' after the row lock, before version conflicts', async () => {
    const { db, uc, users, foreign, project, base } = await setup();
    const cases = kind === 'Case';
    const tables = cases ? [schema.testCases, schema.testCaseRevisions] : [schema.testAssets, schema.testAssetRevisions];
    const first = data(await uc['create' + kind]({ ...base, input: { title: 'Unchanged' } }));
    const actor = change === 'owner change' ? users.author : users.admin;
    const member = and(eq(schema.members.project_id, project.id), eq(schema.members.principal_id, actor.id));
    const result = await fixture.overlap(holder => holder.query(cases
      ? 'select id from test_cases where code=$1 for update' : 'select id from test_assets where code=$1 for update', [first.code]),
    () => uc['revise' + kind]({ code: first.code, principalCode: actor.code,
      input: { base_revision: change === 'stale and demoted' ? 2 : 1, change_summary: 'Blocked', title: 'Wrong' } }),
    async (holder, blocked) => {
      assert.ok(blocked);
      const tx = drizzle(holder, { schema });
      if (change === 'removal') await tx.delete(schema.members).where(member);
      else if (change === 'owner change') await tx.update(tables[0]).set({ owner_principal_id: users.peer.id }).where(eq(tables[0].code, first.code));
      else if (change === 'moved') await tx.update(tables[0]).set({ project_id: foreign.id }).where(eq(tables[0].code, first.code));
      else await tx.update(schema.members).set({ role: change === 'viewer' ? 'viewer' : 'member' }).where(member);
    });
    rejected(result, expected);
    assert.equal((await db.select().from(tables[0]))[0].current_revision, 1);
    assert.equal((await db.select().from(tables[1])).length, 1);
    assert.equal((await db.select().from(schema.auditEvents)).length, 1);
  });
}

test('a queued definition create respects project archive and retains read-only access to existing history', async () => {
  const { db, uc, base, project, users } = await setup();
  const original = data(await uc.createCase({ ...base, input: caseInput() }));
  const result = await fixture.overlap(holder => holder.query("update projects set status='archived' where id=$1", [project.id]),
    () => uc.createCase({ ...base, input: caseInput({ title: 'Later' }) }));
  rejected(result, 'project_archived');
  assert.equal(data(await uc.getCase(original.code, users.author.code)).can_edit, false);
  assert.equal(data(await uc.listCases(base))[0].can_edit, false);
  assert.equal((await db.select().from(schema.testCases)).length, 1);
});

test('a queued task-scoped execution must still have project write access before recording', async () => {
  const { db, uc, base, users, project, feature } = await setup();
  const original = data(await uc.createCase({ ...base, input: caseInput() }));
  const task = await insertTask(db, { featureId: feature.id, title: 'Smoke', profile: 'builder', source: 'ad-hoc', acceptance: [] });
  const result = await fixture.overlap(holder => holder.query('select id from tasks where id=$1 for update', [task.id]),
    () => uc.createExecution({ ...base, input: runInput(original, { task_code: task.code }) }, { source: 'mcp', authorize: async () => {} }),
    async (holder, blocked) => {
      assert.ok(blocked);
      await holder.query("update members set role='viewer' where principal_id=$1 and project_id=$2", [users.author.id, project.id]);
    });
  rejected(result, 'project_forbidden');
  assert.equal((await db.select().from(schema.testExecutions)).length, 0);
});

test('a queued result-to-defect conversion cannot run after the actor was made a viewer', async () => {
  const { db, uc, base, users, project, feature } = await setup();
  const item = data(await uc.createCase({ ...base, input: caseInput() }));
  const execution = data(await uc.createExecution({ ...base, input: runInput(item) }));
  const result = await fixture.overlap(holder => holder.query('select id from test_execution_results where code=$1 for update', [execution.results[0].result_code]),
    () => uc.linkResultDefect({ code: execution.code, resultCode: execution.results[0].result_code, principalCode: users.author.code,
      input: { feature_code: feature.code } }), async (holder, blocked) => {
      assert.ok(blocked);
      await holder.query("update members set role='viewer' where principal_id=$1 and project_id=$2", [users.author.id, project.id]);
    });
  rejected(result, 'project_forbidden');
  assert.equal((await db.select().from(schema.defects)).length, 0);
  assert.equal((await db.select().from(schema.testExecutionResults))[0].defect_code, null);
});

test('a definition detail cannot mix its previous permissions and head with a newer private revision', async () => {
  const { db, uc, base, users } = await setup();
  const first = data(await uc.createCase({ ...base, input: caseInput() }));
  const [document] = await db.select().from(schema.testCases);
  const [version] = await db.select().from(schema.testCaseRevisions);
  const read = () => uc.getCase(first.code, users.author.code);
  const before = await fixture.overlap(holder => holder.query('lock table test_case_revisions in access exclusive mode'),
    read, async (holder, blocked) => {
      assert.ok(blocked);
      const tx = drizzle(holder, { schema });
      await tx.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.author.id));
      await tx.update(schema.testCases).set({ current_revision: 2 }).where(eq(schema.testCases.id, document.id));
      await tx.insert(schema.testCaseRevisions).values({ document_id: document.id, revision: 2,
        content_json: JSON.stringify({ ...JSON.parse(version.content_json), title: 'Private update' }),
        change_summary: 'Later', created_by: users.owner.id, created_at: 't1' });
    });
  assert.deepEqual(data(before), first);
  rejected(await read(), 'project_forbidden');
  assert.equal(data(await uc.getCase(first.code, users.owner.code)).title, 'Private update');
});

test('saved execution evidence stays immutable when the current case moves outside the project', async () => {
  const { db, uc, base, users, foreign, outsider } = await setup();
  const item = data(await uc.createCase({ ...base, input: caseInput() }));
  const saved = data(await uc.createExecution({ ...base, input: runInput(item) }));
  await db.update(schema.testCases).set({ project_id: foreign.id, title: 'Private replacement' }).where(eq(schema.testCases.code, item.code));
  const result = data(await uc.getExecution(saved.code, users.viewer.code));
  assert.deepEqual(result.results[0].snapshot, saved.results[0].snapshot);
  assert.equal(result.results[0].is_outdated, true);
  rejected(await uc.getExecution(saved.code, outsider.code), 'project_forbidden');
  rejected(await uc.createExecution({ ...base, input: runInput(item) }), 'testing_invalid');
});
