import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createDefectUseCases, createProjectStructureUseCases, createProjectUseCases, createTaskService, createVerificationUseCases,
  createTaskWebDelivery, listTaskWebBoard, readProjectDeliveryBrief } from '../dist/index.js';
import { addProjectMember, insertFeature, insertProject, insertTask, insertUser, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);
const data = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };

async function setup() {
  const { db } = fixture;
  const { project, team, users: { owner } } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
  ] });
  const other = await insertProject(db, { teamId: team.id, legacyCode: 'OTHER', name: 'Destination' });
  const reader = await insertUser(db, { legacyCode: 'USER-OLD', account: 'reader', displayName: 'Reader' });
  for (const user of [owner, reader]) await addProjectMember(db, {
    projectId: other.id, principalId: user.id, displayName: user.display_name, role: 'admin',
  });
  const record = { project_id: project.id, created_at: 't0', updated_at: 't0' };
  const [module] = await db.insert(schema.projectModules).values({ ...record, name: 'Private module' }).returning();
  const [phase] = await db.insert(schema.projectPhases).values({ ...record, name: 'Private phase' }).returning();
  const [milestone] = await db.insert(schema.projectMilestones).values({ ...record, phase_id: phase.id, name: 'Private milestone' }).returning();
  const origin = await insertFeature(db, { projectId: project.id, title: 'Private feature' });
  const feature = await insertFeature(db, {
    legacyCode: 'FEATURE-OLD', projectId: project.id, title: 'Export', moduleId: module.id, milestoneId: milestone.id,
  });
  const [defect] = await db.insert(schema.defects).values({
    feature_id: origin.id, title: 'Private defect', severity: 'high', description: 'Details', reported_by: owner.id,
  }).returning();
  const base = { profile: 'builder', acceptance: [{ id: 'AC-1', text: 'Export' }] };
  const task = await insertTask(db, { ...base, featureId: feature.id, title: 'Export repair',
    legacyCode: 'TASK-OLD', source: 'defect-fix', defectId: defect.id });
  const dependency = await insertTask(db, { ...base, featureId: origin.id, source: 'ad-hoc', title: 'Prepare' });
  await db.insert(schema.taskDependencies).values({ task_id: task.id, depends_on_task_id: dependency.id });
  const move = () => db.update(schema.features).set({ project_id: other.id }).where(eq(schema.features.id, feature.id));
  return { db, project, other, owner, reader, module, phase, milestone, origin, feature, defect, task, dependency, move,
    current: { projectCode: other.code, principalCode: reader.code }, initial: { projectCode: project.code, principalCode: owner.code },
    tasks: createTaskService(db), features: createProjectUseCases(db) };
}

function checkLinks(row, module, milestone, phase) {
  for (const [key, linked] of Object.entries({ module, milestone, ...(phase === undefined ? {} : { phase }) })) {
    assert.equal(row[key + '_code'], linked?.code ?? null);
    assert.equal(row[key + '_name'], linked?.name ?? null);
  }
}

test('same-project links between different features survive, then both directions stop at the new project boundary', async () => {
  const { db, project, reader, tasks, task, origin, initial, current, defect, move } = await setup();
  const defects = createDefectUseCases(db);
  const structure = createProjectStructureUseCases(db);
  const repairs = async () => (await defects.listDefects({ ...initial, featureCode: origin.code }))[0].fix_tasks;
  assert.equal((await tasks.listTasks(initial)).find(row => row.task_code === task.code).defect_code, defect.code);
  assert.equal(data(await tasks.getTaskStatus(task.code, initial.principalCode)).defect_code, defect.code);
  assert.deepEqual((await repairs()).map(row => row.task_code), [task.code]);
  assert.equal(data(await structure.listMilestones(initial))[0].task_total, 1);
  assert.deepEqual(await tasks.listTasks({ projectCode: project.code, principalCode: reader.code }), []);
  await move();
  const page = await tasks.listTaskPage({ ...current, limit: 1, activeProject: true });
  assert.equal(page.total, 1);
  assert.equal(page.data[0].task_code, task.code);
  assert.equal(page.data[0].defect_code, null);
  assert.deepEqual(await repairs(), []);
  assert.equal(data(await structure.listMilestones(initial))[0].task_total, 0);
  assert.deepEqual((await tasks.listTasks(current)).map(row => row.defect_code), [null]);
});

test('task status and connector detail do not project a defect, module, milestone or phase from a previous project', async () => {
  const { db, owner, tasks, reader, project, other, feature, task, module, milestone, phase, move } = await setup();
  checkLinks(data(await tasks.getTaskStatus(task.code, owner.code)), module, milestone, phase);
  await move();
  for (const read of [
    () => tasks.getTaskStatus(task.legacy_code, reader.legacy_code),
    () => tasks.getTaskStatus(task.code, reader.code, other.code),
    () => tasks.getTaskStatus(task.code, owner.code),
  ]) {
    const row = data(await read());
    assert.equal(row.project_code, other.code);
    assert.equal(row.feature_name, feature.title);
    checkLinks(row, null, null, null);
    assert.equal(row.defect_code, null);
  }
  assert.equal((await tasks.getTaskStatus(task.code, owner.code, project.code)).error?.code, 'connector_object_not_found');
  await db.update(schema.projectMilestones).set({ project_id: other.id }).where(eq(schema.projectMilestones.id, milestone.id));
  checkLinks(data(await tasks.getTaskStatus(task.code, reader.code)), null, milestone, null);
});

test('feature list and detail keep local links and null historical project links without changing visibility or legacy codes', async () => {
  const { db, initial, current, project, owner, reader, other, features, feature, module, milestone, move } = await setup();
  const get = principalCode => features.getFeature({ featureCode: feature.legacy_code, principalCode });
  assert.deepEqual(data(await features.listFeatures(current)), []);
  assert.equal((await get(reader.code)).error?.code, 'project_forbidden');
  assert.equal((await features.listFeatures({ ...current, projectCode: project.code })).error?.code, 'project_forbidden');
  assert.equal((await features.getFeature({ featureCode: 'ABSENT', principalCode: reader.code })).error?.code, 'feature_not_found');
  checkLinks(data(await get(owner.code)), module, milestone);
  checkLinks(data(await features.listFeatures(initial)).find(row => row.feature_code === feature.code), module, milestone);
  await move();
  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, other.id));
  const rows = data(await features.listFeatures({ projectCode: other.legacy_code, principalCode: reader.legacy_code }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].project_code, other.code);
  assert.equal(rows[0].feature_code, feature.code);
  checkLinks(rows[0], null, null);
  assert.deepEqual(data(await get(reader.legacy_code)), rows[0]);
  assert.deepEqual(data(await get(owner.code)), rows[0]);
  await db.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, reader.id));
  assert.equal((await get(reader.code)).error?.code, 'project_forbidden');
  assert.equal((await features.listFeatures(current)).error?.code, 'project_forbidden');
});

test('the all-project graph drops stale dependencies even when both projects remain visible', async () => {
  const { tasks, owner, reader, task, dependency, move } = await setup();
  const graph = principalCode => tasks.taskGraph({ principalCode });
  assert.deepEqual((await graph(owner.code)).edges, [{ from: task.code, to: dependency.code }]);
  await move();
  const mine = await graph(reader.code);
  assert.deepEqual(mine.nodes.map(row => row.task_code), [task.code]);
  assert.deepEqual(mine.edges, []);
  const both = await graph(owner.code);
  assert.equal(both.nodes.length, 2);
  assert.deepEqual(both.edges, []);
});

test('feature and task links cost a fixed number of queries for 1 and 50 rows', async t => {
  const { db, current, other, task, reader, feature, phase, move } = await setup();
  await move();
  const statements = [];
  const observed = drizzle(db.$client, { schema, logger: { logQuery(query, params) { statements.push({ query, binds: params.length }); } } });
  const tasks = createTaskService(observed);
  const features = createProjectUseCases(observed);
  const measure = async work => {
    statements.length = 0;
    await work();
    return { sql: statements.length, binds: Math.max(...statements.map(item => item.binds)) };
  };
  const read = async expected => ({
    features: await measure(async () => assert.equal(data(await features.listFeatures(current)).length, expected)),
    feature: await measure(async () => data(await features.getFeature({ featureCode: feature.code, principalCode: reader.code }))),
    page: await measure(async () => assert.equal((await tasks.listTaskPage(current)).data.length, expected)),
    detail: await measure(async () => data(await tasks.getTaskStatus(task.code, reader.code))),
  });
  const first = await read(1);
  const base = Array.from({ length: 49 }, (_, i) => ({ project_id: other.id, name: 'Item ' + i, created_at: 't0', updated_at: 't0' }));
  const modules = await db.insert(schema.projectModules).values(base).returning();
  const milestones = await db.insert(schema.projectMilestones).values(base.map(row => ({ ...row, phase_id: phase.id }))).returning();
  const rows = await db.insert(schema.features).values(base.map((row, i) => ({
    project_id: other.id, title: row.name, module_id: modules[i].id, milestone_id: milestones[i].id,
  }))).returning();
  await db.insert(schema.tasks).values(rows.map(row => ({
    feature_id: row.id, title: row.title, profile: 'builder', acceptance: '[]', base_snapshot: 0,
  })));
  const last = await read(50);
  t.diagnostic('SQL and peak binds for 1/50 rows ' + JSON.stringify({ first, last }));
  assert.equal(first.page.sql, last.page.sql);
  assert.ok(last.page.sql <= 6);
  assert.deepEqual(first.features, last.features);
  assert.ok(last.features.sql <= 4 && last.feature.sql <= 4);
  assert.ok(last.detail.sql <= 10);
});

async function deliver(source) {
  const context = await setup();
  const { db, owner, project, feature, tasks } = context;
  const author = await insertUser(db, { account: 'author', displayName: 'Author' });
  await addProjectMember(db, { projectId: project.id, principalId: author.id, displayName: author.display_name, role: 'member' });
  const task = await insertTask(db, {
    featureId: feature.id, title: 'Delivery', profile: 'builder', status: 'assigned',
    assigneePrincipalId: author.id, acceptance: [{ id: 'AC-1', text: 'Export' }],
  });
  const web = createTaskWebDelivery(db);
  const hash = 'a'.repeat(40);
  const uri = 'https://forge.example/development/commit/' + hash;
  const base = { taskCode: task.code, principalCode: author.code, runCode: '11111111111111111111' };
  if (source === 'web') {
    await web.apply(task.code, author.code, { action: 'record_delivery', base_snapshot: 0,
      summary: 'Checked export', acceptance_refs: ['AC-1'], artifact_uri: uri, content_hash: hash });
  } else {
    data(await tasks.claimTask({ ...base, profile: 'builder', baseSnapshot: 0,
      workspacePath: '/test/legacy', gitBase: hash, workspaceCode: '22222222222222222222' }));
    data(await tasks.submitTask({ ...base, baseSnapshot: (await web.inspect(task.code, author.code)).base_snapshot,
      artifact: { kind: 'commit', uri, contentHash: hash },
      evidence: { type: 'self_test', result: 'pass', acceptanceRefs: ['AC-1'], summary: 'Checked export' } }));
  }
  const submission = await web.inspect(task.code, owner.code);
  assert.equal(submission.submission_uri, uri);
  assert.equal(submission.can_start_review, true);
  return { ...context, web, task, submission };
}

for (const source of ['web', 'native']) {
  test(source + ' deliveries from a previous project cannot be listed or reviewed after a move', async () => {
    const { db, project, other, owner, reader, web, task, tasks, submission, move } = await deliver(source);
    const board = async (project, actor) => (await listTaskWebBoard(db, project.code, actor.code)).find(row => row.task_code === task.code);
    const started = await web.apply(task.code, owner.code, { action: 'start_review', base_snapshot: submission.base_snapshot });
    assert.equal((await board(project, owner)).my_responsibility, 'review');
    assert.equal((await readProjectDeliveryBrief(db, project.code, owner.code)).my_review_count, 1);
    assert.equal(data(await tasks.getTaskStatus(task.code, owner.code)).artifact_count, 1);
    await move();

    const detail = data(await tasks.getTaskStatus(task.code, reader.code, other.code));
    assert.deepEqual(detail.artifacts, []);
    assert.equal(detail.artifact_count, 0);
    const view = await web.inspect(task.code, reader.code);
    assert.equal(view.reason, 'task_review_submission_missing');
    for (const key of ['submission_code', 'submission_uri', 'submission_content_hash', 'submission_author_code', 'submission_registrar_code', 'reviewer_code']) {
      assert.equal(view[key], null, key);
    }
    for (const key of ['can_start_review', 'can_finish_review', 'can_assign_review']) assert.equal(view[key], false, key);
    const record = await board(other, reader);
    assert.equal(record.reviewer_code, null);
    assert.equal(record.review_updated_at, null);
    assert.equal(record.review_status, 'waiting');
    assert.equal((await readProjectDeliveryBrief(db, other.code, owner.code)).my_review_count, 0);
    await assert.rejects(web.apply(task.code, owner.code, { action: 'finish_review', result: 'pass',
      base_snapshot: started.base_snapshot, submission_code: submission.submission_code, acceptance_refs: ['AC-1'],
      summary: 'Reviewed export', report_uri: 'https://forge.example/checks/a' }), { code: 'task_review_submission_missing' });
    assert.equal((await web.inspect(task.code, owner.code)).base_snapshot, started.base_snapshot);
  });

  test(source + ' deliveries require an in-project artifact when claiming or finishing a native review', async () => {
    const { db, project, other, owner, reader, task, tasks, web, feature, submission, move } = await deliver(source);
    const base = { taskCode: task.code, runCode: '33333333333333333333', baseSnapshot: submission.base_snapshot };
    const claim = principalCode => tasks.claimTask({ ...base, principalCode, profile: 'verifier',
      workspacePath: '/test/verify', gitBase: 'a'.repeat(40), workspaceCode: '44444444444444444444' });
    await move();
    assert.equal((await claim(reader.code)).error?.code, 'task_review_submission_missing');
    await db.update(schema.features).set({ project_id: project.id }).where(eq(schema.features.id, feature.id));
    assert.equal(data(await claim(owner.code)).verification_run, true);
    await move();
    const verification = await createVerificationUseCases(db).verifyTask({ ...base, principalCode: owner.code,
      evidence: { type: 'verifier_review', result: 'pass', acceptanceRefs: ['AC-1'], summary: 'Reviewed export' } });
    assert.equal(verification.error?.code, 'task_review_submission_missing');
    const view = await web.inspect(task.code, reader.code);
    assert.equal(view.base_snapshot, submission.base_snapshot);
    assert.equal(view.reviewer_code, null);
    assert.equal(view.review_requires_confirmation, false);
    const board = await listTaskWebBoard(db, other.code, reader.code);
    assert.equal(board.find(row => row.task_code === task.code).reviewer_code, null);
    assert.equal((await readProjectDeliveryBrief(db, other.code, owner.code)).my_review_count, 0);
  });
}

test('a pre-audit task without artifacts can start a legacy run but cannot be verified without delivery evidence', async () => {
  const { db, project, owner, task, tasks } = await setup();
  await db.update(schema.tasks).set({ status: 'submitted' }).where(eq(schema.tasks.id, task.id));
  const base = { taskCode: task.code, principalCode: owner.code, runCode: '11111111111111111111', baseSnapshot: 0 };
  const claimed = data(await tasks.claimTask({ ...base, profile: 'verifier',
    workspacePath: '/test/verify', gitBase: 'a'.repeat(40), workspaceCode: '22222222222222222222' }));
  assert.equal(claimed.verification_run, true);
  const result = await createVerificationUseCases(db).verifyTask({ ...base,
    evidence: { type: 'verifier_review', result: 'pass', acceptanceRefs: ['AC-1'], summary: 'Reviewed export' } });
  assert.equal(result.error?.code, 'task_review_submission_missing');
  assert.equal((await readProjectDeliveryBrief(db, project.code, owner.code)).my_review_count, 0);
});

for (const source of ['web', 'native']) {
  test(source + ' evidence belonging to another task cannot support review or create a review queue item', async () => {
    const { db, project, owner, task, tasks, web, submission, dependency } = await deliver(source);
    const base = { taskCode: task.code, principalCode: owner.code, runCode: '33333333333333333333', baseSnapshot: submission.base_snapshot };
    if (source === 'web') {
      data(await tasks.claimTask({ ...base, profile: 'verifier', workspacePath: '/test/verify', gitBase: 'a'.repeat(40),
        workspaceCode: '44444444444444444444' }));
    } else {
      await web.apply(task.code, owner.code, { action: 'start_review', base_snapshot: submission.base_snapshot });
    }
    const board = async () => (await listTaskWebBoard(db, project.code, owner.code)).find(row => row.task_code === task.code);
    assert.equal((await board()).reviewer_code, owner.code);
    await db.update(schema.evidences).set({ task_id: dependency.id }).where(eq(schema.evidences.task_id, task.id));
    const view = await web.inspect(task.code, owner.code);
    assert.equal(view.reason, 'task_review_submission_missing');
    assert.equal(view.submission_code, null);
    assert.equal(view.can_finish_review, false);
    assert.equal((await board()).reviewer_code, null);
    assert.equal((await readProjectDeliveryBrief(db, project.code, owner.code)).my_review_count, 0);
    if (source === 'web') {
      const result = await createVerificationUseCases(db).verifyTask({ ...base,
        evidence: { type: 'verifier_review', result: 'pass', acceptanceRefs: ['AC-1'], summary: 'Reviewed export' } });
      assert.equal(result.error?.code, 'task_review_submission_missing');
    } else {
      await assert.rejects(web.apply(task.code, owner.code, { action: 'start_review', base_snapshot: view.base_snapshot }),
        { code: 'task_review_submission_missing' });
    }
  });
}

test('Web review waits for the owning feature and rechecks its project before starting', async () => {
  const { db, other, owner, task, web, feature, submission } = await deliver('web');
  const result = await fixture.overlap(
    holder => holder.query('update features set project_id = $1 where id = $2', [other.id, feature.id]),
    () => web.apply(task.code, owner.code, { action: 'start_review', base_snapshot: submission.base_snapshot }).catch(error => error),
    (_holder, blocked) => assert.ok(blocked, 'the review must wait for the feature move'));
  assert.equal(result.code, 'project_forbidden');
  assert.deepEqual(await db.select().from(schema.taskWebReviews), []);
});

for (const relation of ['local', 'moved', 'moved-closed', 'missing']) {
  test('execution and Web delivery agree on ' + relation + ' dependencies without listing other projects', async () => {
    const { db, task, tasks, owner, reader, dependency, move } = await setup();
    const foreign = relation.startsWith('moved');
    const actor = foreign ? reader : owner;
    if (foreign) await move();
    await db.update(schema.tasks).set({ status: 'assigned', assignee_principal_id: actor.id }).where(eq(schema.tasks.id, task.id));
    if (relation === 'moved-closed') await db.update(schema.tasks).set({ status: 'closed' }).where(eq(schema.tasks.id, dependency.id));
    if (relation === 'missing') await db.update(schema.taskDependencies).set({ depends_on_task_id: -1n })
      .where(eq(schema.taskDependencies.task_id, task.id));
    const expected = relation === 'local' ? 'claim_dependencies_unsatisfied' : 'dependency_missing';
    const web = createTaskWebDelivery(db);
    const claim = () => tasks.claimTask({ taskCode: task.code, principalCode: actor.code, profile: 'builder', baseSnapshot: 0,
      runCode: '11111111111111111111', workspaceCode: '22222222222222222222', workspacePath: '/test/builder', gitBase: 'a'.repeat(40) });
    const result = await claim();
    assert.equal(result.error?.code, expected, JSON.stringify(result));
    if (relation === 'local') assert.deepEqual(result.error.details.unsatisfied, [dependency.code + ':' + dependency.status]);
    else assert.equal(JSON.stringify(result).includes(dependency.code), false);
    const delivery = await web.inspect(task.code, actor.code);
    assert.equal(delivery.reason, expected);
    assert.equal(delivery.can_record_delivery, false);
    await assert.rejects(web.apply(task.code, actor.code, { action: 'record_delivery', base_snapshot: 0,
      summary: 'Checked export', acceptance_refs: ['AC-1'], artifact_uri: 'https://forge.example/checks/a', content_hash: 'a'.repeat(40) }),
    { code: expected });
    assert.deepEqual(await db.select().from(schema.runs), []);
    assert.deepEqual(await db.select().from(schema.artifacts), []);
    if (relation === 'local') {
      await db.update(schema.tasks).set({ status: 'closed' }).where(eq(schema.tasks.id, dependency.id));
      assert.equal((await web.inspect(task.code, actor.code)).can_record_delivery, true);
      assert.equal(data(await claim()).status, 'running');
    }
  });
}

test('task history stays in creation order across identical reads after PostgreSQL rewrites rows', async () => {
  const { db, task, tasks, owner, project } = await deliver('native');
  const read = async () => data(await tasks.getTaskStatus(task.code, owner.code, project.code));
  const [{ id, code, ...run }] = await db.select().from(schema.runs);
  const [next] = await db.insert(schema.runs).values({ ...run, continued_from_run_id: id }).returning();
  for (const table of [schema.evidences, schema.artifacts]) {
    const [row] = await db.select().from(table);
    await db.insert(table).values({ ...row, id: undefined, code: undefined, run_id: next.id });
  }
  const before = await read();
  assert.deepEqual(before.runs.map(row => row.run_code), [code, next.code]);
  assert.equal(before.runs[1].continued_from_run_code, code);
  for (const key of ['evidences', 'artifacts']) assert.deepEqual(before[key].map(row => row.run_code), [code, next.code]);

  // Updating an index outside this projection must not invalidate an Agent's content digest.
  await db.update(schema.runs).set({ legacy_code: 'RUN-ONE' }).where(eq(schema.runs.id, id));
  for (const table of [schema.evidences, schema.artifacts]) {
    await db.update(table).set({ legacy_code: 'FIRST' }).where(eq(table.run_id, id));
  }
  assert.deepEqual(await read(), before);
});
