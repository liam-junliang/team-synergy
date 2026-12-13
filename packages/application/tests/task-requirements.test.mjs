import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectUseCases, createRequirementBaselineUseCases, createTaskBaselineUseCases, createTaskService } from '../dist/index.js';
import { assertRequirementInProject } from '../dist/project-use-cases.js';
import {
  countTasksByRequirementIds, findTasksForRequirement, normalizeTaskRequirementCodes, resolveTaskRequirementsForProject,
} from '../dist/task-requirements.js';
import { insertFeature, insertProject, insertRequirement, insertRequirementDocument, insertTask, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function setup() {
  const db = fixture.db;
  const { team, project, users } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', displayName: 'Owner', account: 'task-requirement-owner', teamRole: 'owner', projectRole: 'owner' },
  ] });
  const ownerPrincipalId = users.owner.id;
  const [module] = await db.insert(schema.projectModules).values({
    project_id: project.id, name: 'Archive', created_at: 't0', updated_at: 't0',
  }).returning();
  const feature = await insertFeature(db, { projectId: project.id, moduleId: module.id, title: 'Archive photos' });
  const document = await insertRequirementDocument(db, {
    projectId: project.id, moduleId: module.id, ownerPrincipalId, title: 'Camera time', moduleKey: 'photos', currentRevision: 2,
  });
  return { db, project, team, ownerPrincipalId, principalCode: users.owner.code, module, feature, document };
}

// Exercise the same single-client transaction as task creation and contract edits.
async function measure(db, operation) {
  let statements = 0;
  const instrumented = drizzle(db.$client, { schema, logger: { logQuery(sql) {
    if (!/^(begin|commit|rollback)\b/i.test(sql)) statements++;
  } } });
  const result = await instrumented.transaction(operation);
  return { result, statements };
}

test('resolving 50 task requirements reads one snapshot and pins current requirement and document revisions in input order', async () => {
  const { db, project, feature, module, document, ownerPrincipalId } = await setup();
  const documents = await db.insert(schema.requirementDocumentRevisions).values([2, 3].map(revision => ({
    document_id: document.id, revision, summary: 'Guide', content: 'Photo order', change_summary: 'Sorting',
    created_by: ownerPrincipalId, created_at: 't0',
  }))).returning();
  const requirements = await db.insert(schema.requirements).values(Array.from({ length: 50 }, (_, i) => ({
    feature_id: feature.id, module_id: module.id, document_id: document.id, title: 'Rule ' + i,
    current_revision: 2, owner_principal_id: ownerPrincipalId,
  }))).returning();
  const revisions = await db.insert(schema.requirementRevisions).values(requirements.flatMap(row => [1, 2, 3].map(revision => ({
    requirement_id: row.id, revision, acceptance_criteria: '[]', created_at: 't0',
  })))).returning();
  const reversed = [...requirements].reverse();
  const codes = normalizeTaskRequirementCodes(reversed[0].code, reversed.map(row => row.code));
  const { result, statements } = await measure(db, tx => resolveTaskRequirementsForProject(tx, project.id, codes));
  assert.deepEqual(result, reversed.map(row => ({
    requirement: row,
    sourceRequirementRevisionId: revisions.find(rev => rev.requirement_id === row.id && rev.revision === 2).id,
    sourceDocumentRevisionId: documents.find(rev => rev.revision === 2).id,
  })));
  assert.equal(statements, 1);
  assert.throws(() => normalizeTaskRequirementCodes('another', codes), { code: 'validation_failed' });
});

test('missing revisions stay null, scope changes are seen on the next read and the first invalid input wins', async () => {
  const { db, team, project, feature, module, document, ownerPrincipalId } = await setup();
  const create = values => insertRequirement(db, { ownerPrincipalId, title: 'Scope', ...values });
  const linked = await create({ featureId: feature.id, moduleId: module.id, documentId: document.id });
  const scoped = await measure(db, tx => assertRequirementInProject(tx, linked, project.id));
  assert.equal(scoped.statements, 1);
  const empty = await create({});
  const cases = [
    await create({ featureId: feature.id }), await create({ moduleId: module.id }), await create({ documentId: document.id }), linked,
  ];
  assert.deepEqual(await measure(db, tx => resolveTaskRequirementsForProject(tx, project.id, [])), { result: [], statements: 0 });
  const rows = await resolveTaskRequirementsForProject(db, project.id, cases.map(row => row.code));
  assert.deepEqual(rows, cases.map(requirement => ({ requirement, sourceRequirementRevisionId: null, sourceDocumentRevisionId: null })));
  const crossProject = { code: 'requirement_cross_project' };
  await assert.rejects(resolveTaskRequirementsForProject(db, project.id, [empty.code]), crossProject);
  const other = await insertProject(db, { teamId: team.id, name: 'Elsewhere' });
  for (const [table, row] of [[schema.projectModules, module], [schema.features, feature], [schema.requirementDocuments, document]]) {
    await db.update(table).set({ project_id: other.id }).where(eq(table.id, row.id));
    await assert.rejects(assertRequirementInProject(db, linked, project.id), crossProject);
    await assert.rejects(resolveTaskRequirementsForProject(db, project.id, [linked.code, 'missing']), crossProject);
    await assert.rejects(resolveTaskRequirementsForProject(db, project.id, ['missing', linked.code]), { code: 'requirement_not_found' });
    await db.update(table).set({ project_id: project.id }).where(eq(table.id, row.id));
  }
});

test('reverse lookup combines legacy direct tasks and current links once per task and requirement', async () => {
  const { db, feature, ownerPrincipalId, project, principalCode } = await setup();
  const create = title => insertRequirement(db, { ownerPrincipalId, featureId: feature.id, title });
  const a = await create('A'), b = await create('B'), c = await create('C');
  const task = (title, requirementId) => insertTask(db, { title, requirementId, featureId: feature.id, profile: 'builder', acceptance: [] });
  const legacy = await task('Legacy', a.id), both = await task('Both', a.id), linked = await task('Linked', b.id);
  await task('Unrelated', b.id);
  await db.insert(schema.taskRequirements).values([
    { task_id: both.id, requirement_id: a.id }, { task_id: both.id, requirement_id: b.id },
    { task_id: linked.id, requirement_id: a.id },
  ]);
  const rows = await measure(db, tx => findTasksForRequirement(tx, a.id));
  assert.deepEqual(rows.result, [linked, both, legacy]);
  const counts = await measure(db, tx => countTasksByRequirementIds(tx, [a.id, a.id, b.id, c.id]));
  assert.deepEqual(counts.result, new Map([[a.id, 3], [b.id, 3]]));
  assert.equal(rows.statements, 1);
  assert.equal(counts.statements, 1);
  assert.deepEqual(await measure(db, tx => countTasksByRequirementIds(tx, [])), { result: new Map(), statements: 0 });
  const svc = createTaskService(db);
  const query = { principalCode, projectCode: project.code, requirementCode: a.code, limit: 2 };
  const page = await svc.listTaskPage(query);
  assert.equal(page.total, 3);
  assert.equal(page.has_more, true);
  assert.deepEqual(page.data.map(row => row.task_code), [linked.code, both.code]);
  const second = await svc.listTaskPage({ ...query, offset: 2 });
  assert.deepEqual(second.data.map(row => row.task_code), [legacy.code]);
  assert.equal(second.has_more, false);
  assert.deepEqual(await svc.listTasks({ ...query, requirementCode: c.code }), []);
  await assert.rejects(svc.listTasks({ ...query, projectCode: undefined }), { code: 'validation_failed' });
});

test('task counts, reverse lookup and page filter all drop a link when a structural parent changes project', async () => {
  const { db, project, team, principalCode, ownerPrincipalId, feature, module, document } = await setup();
  const outside = await insertProject(db, { teamId: team.id, name: 'Other' });
  const other = await insertFeature(db, { projectId: outside.id, title: 'Moved' });
  const req = await insertRequirement(db, { ownerPrincipalId, title: 'Bound', featureId: feature.id,
    moduleId: module.id, documentId: document.id });
  const local = await insertTask(db, { featureId: feature.id, title: 'Local', profile: 'builder', acceptance: [] });
  await insertTask(db, { requirementId: req.id, featureId: other.id, title: 'Other project', profile: 'builder', acceptance: [] });
  await db.insert(schema.taskRequirements).values({ task_id: local.id, requirement_id: req.id });
  const svc = createTaskService(db);
  async function verify(expected) {
    const filter = { principalCode, projectCode: project.code, requirementCode: req.code };
    const rows = await svc.listTaskPage(filter);
    assert.deepEqual(rows.data.map(row => row.task_code), expected);
    assert.equal(rows.total, expected.length);
    assert.deepEqual((await findTasksForRequirement(db, req.id)).map(row => row.code), expected);
    assert.equal((await countTasksByRequirementIds(db, [req.id])).get(req.id) ?? 0, expected.length);
  }
  await verify([local.code]);
  for (const [table, item] of [[schema.projectModules, module], [schema.requirementDocuments, document]]) {
    await db.update(table).set({ project_id: outside.id }).where(eq(table.id, item.id));
    await verify([]);
    await db.update(table).set({ project_id: project.id }).where(eq(table.id, item.id));
  }
  await db.update(schema.requirements).set({ feature_id: other.id }).where(eq(schema.requirements.id, req.id));
  await verify([]);
  // Module-only and document-only requirements remain valid, but unscoped legacy links must not match.
  await db.update(schema.requirements).set({ feature_id: null, module_id: null }).where(eq(schema.requirements.id, req.id));
  await verify([local.code]);
  await db.update(schema.requirements).set({ module_id: module.id, document_id: null }).where(eq(schema.requirements.id, req.id));
  await verify([local.code]);
  await db.update(schema.requirements).set({ module_id: null }).where(eq(schema.requirements.id, req.id));
  await verify([]);
});

test('batch dependency lookup keeps missing codes in caller order and rejects legacy links to another project', async () => {
  const { db, team, feature, principalCode } = await setup();
  const outside = await insertProject(db, { teamId: team.id, name: 'Other' });
  const other = await insertFeature(db, { projectId: outside.id, title: 'Foreign feature' });
  const acceptance = [{ id: 'AC-1', text: 'Photo order' }];
  const dependency = await insertTask(db, { featureId: other.id, legacyCode: 'FOREIGN-TASK', title: 'Other', profile: 'builder', acceptance });
  const projects = createProjectUseCases(db);
  const create = dependsOnCodes => projects.createTask({ principalCode, featureCode: feature.code, title: 'Sort',
    profile: 'builder', source: 'requirement', acceptance, dependsOnCodes });
  const missing = await create([' missing ', dependency.code, 'missing-2']);
  assert.equal(missing.error.code, 'dependency_missing');
  assert.deepEqual(missing.error.details.missing_codes, [' missing ', 'missing-2']);
  for (const identifier of [dependency.code, ' FOREIGN-TASK ']) {
    assert.equal((await create([identifier])).error.code, 'dependency_cross_project');
  }
  const written = await db.select().from(schema.tasks).where(eq(schema.tasks.feature_id, feature.id));
  assert.equal(written.length, 0);
});

for (const revoke of [false, true]) {
  test('task detail snapshot: ' + (revoke ? 'access cannot outlive a revocation to reveal later deliveries' : 'replacing A with B never returns A+B'), async () => {
    const { db, project, feature, ownerPrincipalId, principalCode } = await setup();
    const requirement = title => insertRequirement(db, { featureId: feature.id, title, ownerPrincipalId });
    const a = await requirement('A'), b = await requirement('B');
    const task = await insertTask(db, { featureId: feature.id, title: 'Before', requirementId: a.id, profile: 'builder', acceptance: [] });
    await db.insert(schema.taskRequirements).values({ task_id: task.id, requirement_id: a.id });
    const statements = [];
    const service = createTaskService(drizzle(db.$client, { schema, logger: { logQuery: sql => statements.push(sql) } }));
    const detail = () => service.getTaskStatus(task.code, principalCode);

    // Stop after reading the task (or after resolving access). Use an independent writer even for a one-connection pool.
    const before = await fixture.overlap(
      writer => writer.query(revoke ? 'lock table task_requirements in access exclusive mode' : 'lock table users in access exclusive mode'),
      detail, async (writer, blocked) => {
        assert.ok(blocked, 'the read must overlap the write');
        await writer.query("update tasks set title = 'After', base_snapshot = 1, requirement_id = $1 where id = $2", [b.id, task.id]);
        await writer.query('update task_requirements set requirement_id = $1 where task_id = $2', [b.id, task.id]);
        if (revoke) await writer.query("update users set status = 'disabled' where id = $1", [ownerPrincipalId]);
        await writer.query("insert into evidences (task_id, type, result, recorded_at) values ($1, 'manual', 'pass', 't1')", [task.id]);
        await writer.query("insert into artifacts (project_id, task_id, kind, uri, content_hash) values ($1, $2, 'document', 'new', 'h')", [project.id, task.id]);
      });
    assert.equal(before.ok, true, JSON.stringify(before.error));
    assert.equal(before.data.title, 'Before');
    assert.equal(before.data.base_snapshot, 0);
    assert.deepEqual({
      requirements: before.data.linked_requirements.map(row => row.title),
      evidence: before.data.evidences.map(row => row.result),
      artifacts: before.data.artifacts.map(row => row.uri),
    }, { requirements: ['A'], evidence: [], artifacts: [] });
    assert.match(statements[0], /^begin isolation level repeatable read read only/i);
    assert.match(statements.at(-1), /^commit/i);

    const next = await detail();
    if (revoke) return assert.equal(next.error?.code, 'project_forbidden');
    assert.equal(next.data.base_snapshot, 1);
    assert.deepEqual(next.data.requirement_codes, [b.code]);
    assert.equal(next.data.evidence_count, 1);
    assert.equal(next.data.artifact_count, 1);
  });
}

test('creating, editing and binding frozen tasks uses bounded SQL across 1 and 50 links and dependencies', async t => {
  const { db, project, feature, module, document, ownerPrincipalId, principalCode } = await setup();
  const success = result => { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; };
  const acceptance = [{ id: 'AC-1', text: 'Photo order' }];
  await db.insert(schema.requirementDocumentRevisions).values({
    document_id: document.id, revision: 2, summary: 'Guide', content: 'Photo order', change_summary: 'Sorting',
    created_by: ownerPrincipalId, created_at: 't0',
  });
  const requirements = await db.insert(schema.requirements).values(Array.from({ length: 50 }, (_, i) => ({
    feature_id: feature.id, module_id: module.id, document_id: document.id, title: 'Rule ' + i,
    state: 'confirmed', current_revision: 2, owner_principal_id: ownerPrincipalId,
  }))).returning();
  const revisions = await db.insert(schema.requirementRevisions).values(requirements.flatMap(row => [1, 2, 3].map(revision => ({
    requirement_id: row.id, revision, summary: 'v' + revision, acceptance_criteria: '[]', created_at: 't0',
  })))).returning();
  const frozen = new Map(revisions.filter(row => row.revision === 1).map(row => [row.requirement_id, row.id]));
  const baseline = success(await createRequirementBaselineUseCases(db).create({
    principalCode, projectCode: project.code, name: 'Photos v1', scope: 'Order', reason: 'Approved',
    requirements: requirements.map(row => ({ requirement_code: row.code, revision: 1 })),
  }));
  const dependencies = await db.insert(schema.tasks).values(requirements.map((row, i) => ({
    legacy_code: 'PHOTO-' + i, feature_id: feature.id, title: row.title, profile: 'builder', source: 'requirement',
    status: 'draft', base_snapshot: 0, acceptance: JSON.stringify(acceptance),
  }))).returning();
  const sql = [];
  let transactionStatements = 0;
  const instrumented = drizzle(db.$client, { schema, logger: { logQuery(statement) {
    if (/^(begin|commit|rollback)\b/i.test(statement)) transactionStatements++;
    else sql.push(statement);
  } } });
  const projects = createProjectUseCases(instrumented);
  const tasks = createTaskService(instrumented);
  const baselines = createTaskBaselineUseCases(instrumented);
  async function exercise(size) {
    const selected = requirements.slice(0, size);
    const dependsOnCodes = dependencies.slice(0, size).map((row, i) => ' ' + (i % 2 ? row.legacy_code : row.code) + ' ');
    const input = { principalCode, featureCode: feature.code, title: 'Sort', profile: 'builder', source: 'requirement',
      acceptance, requirementCodes: selected.map(row => row.code), dependsOnCodes };
    sql.length = 0;
    const task = success(await projects.createTask({ ...input, requirementBaselineCode: baseline.baseline_code }));
    const create = sql.length;
    const [stored] = await db.select().from(schema.tasks).where(eq(schema.tasks.code, task.task_code));
    const deps = await db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.task_id, stored.id));
    assert.deepEqual(new Set(deps.map(row => row.depends_on_task_id)), new Set(dependencies.slice(0, size).map(row => row.id)));
    assert.equal(stored.source_requirement_revision_id, frozen.get(selected[0].id));
    assert.equal(stored.source_document_revision_id, null);
    sql.length = 0;
    const reversed = selected.reverse().map(row => row.code);
    const updated = success(await tasks.updateTaskContract({ taskCode: task.task_code, principalCode,
      baseSnapshot: 0, title: 'Resort', acceptance, requirementCodes: reversed }));
    const edit = sql.length;
    assert.deepEqual(updated.requirement_codes, reversed);
    assert.equal(updated.source_document_revision, null);
    assert.ok(updated.linked_requirements.every(row => row.revision === 1 && row.body === 'v1' && row.source_changed));
    const unbound = await insertTask(db, { featureId: feature.id, title: 'Legacy', profile: 'builder',
      requirementId: selected[0].id, acceptance });
    await db.insert(schema.taskRequirements).values(selected.map((row, sort_order) => ({
      task_id: unbound.id, requirement_id: row.id, sort_order,
    })));
    sql.length = 0;
    transactionStatements = 0;
    const legacy = success(await tasks.getTaskStatus(unbound.code, principalCode));
    const reads = sql.length;
    const readsWithTransaction = reads + transactionStatements;
    assert.equal(transactionStatements, 2);
    assert.ok(legacy.linked_requirements.every(row => row.revision === 3 && row.body === 'v3'));
    sql.length = 0;
    success(await baselines.bind({ taskCode: unbound.code, baselineCode: baseline.baseline_code, principalCode, baseSnapshot: 0 }));
    const bind = sql.length;
    const links = await db.select().from(schema.taskRequirements).where(eq(schema.taskRequirements.task_id, unbound.id));
    assert.equal(links.length, size);
    for (const link of links) assert.equal(link.source_requirement_revision_id, frozen.get(link.requirement_id));
    return { create, edit, reads, readsWithTransaction, bind };
  }
  const one = await exercise(1);
  const many = await exercise(50);
  t.diagnostic('Task SQL for 1 and 50 links/dependencies: ' + JSON.stringify({ one, many }));
  assert.deepEqual(many, one);
});

test('a baseline cannot pin a linked requirement that moved to another project or has a mismatched revision ID', async () => {
  const { db, team, project, feature, ownerPrincipalId, principalCode } = await setup();
  const req = await insertRequirement(db, { featureId: feature.id, title: 'Camera', ownerPrincipalId });
  const [first, next] = await db.insert(schema.requirementRevisions).values([1, 2].map(revision => ({
    requirement_id: req.id, revision, summary: 'v' + revision, acceptance_criteria: '[]', created_at: 't0',
  }))).returning();
  const { data: baseline } = await createRequirementBaselineUseCases(db).create({
    principalCode, projectCode: project.code, name: 'Camera v1', scope: 'Camera', reason: 'Approved',
    requirements: [{ requirement_code: req.code, revision: first.revision }],
  });
  const task = await insertTask(db, { featureId: feature.id, title: 'Sort', profile: 'builder', requirementId: req.id, acceptance: [] });
  const bind = baselineCode => createTaskBaselineUseCases(db).bind({
    taskCode: task.code, principalCode, baselineCode, baseSnapshot: 0,
  });
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const outside = await insertFeature(db, { projectId: other.id, title: 'Outside' });
  await db.update(schema.requirements).set({ feature_id: outside.id }).where(eq(schema.requirements.id, req.id));
  assert.equal((await bind(baseline.baseline_code)).error?.code, 'requirement_cross_project');
  await db.update(schema.requirements).set({ feature_id: feature.id }).where(eq(schema.requirements.id, req.id));
  // Simulate a malformed import. The immutable snapshot hashes correctly but points to a different row.
  const malformedCode = await db.transaction(async tx => {
    const [header] = await tx.insert(schema.requirementBaselines).values({
      project_id: project.id, version: 2, name: 'Import', scope: 'Camera', reason: 'Imported',
      created_by: ownerPrincipalId, created_at: 't1', content_hash: baseline.content_hash,
    }).returning();
    await tx.insert(schema.requirementBaselineItems).values({
      baseline_id: header.id, requirement_id: req.id, requirement_revision_id: next.id,
      snapshot: JSON.stringify(baseline.requirements[0]),
    });
    return header.code;
  });
  assert.equal((await bind(malformedCode)).error?.code, 'baseline_revision_mismatch');
  // A newer normalized link cannot silently override the original task's pinned revision.
  await db.insert(schema.taskRequirements).values({ task_id: task.id, requirement_id: req.id, source_requirement_revision_id: first.id });
  await db.update(schema.tasks).set({ source_requirement_revision_id: next.id }).where(eq(schema.tasks.id, task.id));
  assert.equal((await bind(baseline.baseline_code)).error?.code, 'baseline_revision_mismatch');
  const [unchanged] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
  assert.equal(unchanged.base_snapshot, 0);
  assert.equal(unchanged.requirement_baseline_id, null);
  assert.equal(unchanged.source_requirement_revision_id, next.id);
});

test('every task requirement retains its own document revision, including edits, historical associations and baseline release', async () => {
  const { db, project, feature, module, document, ownerPrincipalId, principalCode } = await setup();
  const docB = await insertRequirementDocument(db, { projectId: project.id, moduleId: module.id, ownerPrincipalId,
    title: 'Exports', moduleKey: 'photos', currentRevision: 4 });
  const documents = [document, docB];
  const [reqA, reqB] = await db.insert(schema.requirements).values(documents.map(doc => ({
    feature_id: feature.id, module_id: module.id, document_id: doc.id, title: doc.title, state: 'confirmed',
    current_revision: 1, owner_principal_id: ownerPrincipalId,
  }))).returning();
  const requirements = [reqA, reqB];
  await db.insert(schema.requirementRevisions).values(requirements.map(row => ({
    requirement_id: row.id, revision: 1, summary: row.title, acceptance_criteria: '[]', created_at: 't0',
  })));
  await db.insert(schema.requirementDocumentRevisions).values(documents.flatMap(doc =>
    [doc.current_revision, doc.current_revision + 1].map(revision => ({
      document_id: doc.id, revision, summary: doc.title, content: 'Revision ' + revision, change_summary: 'Initial',
      created_by: ownerPrincipalId, created_at: 't0',
    }))));
  const acceptance = [{ id: 'AC-1', text: 'Read both documents' }];
  const ok = result => { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; };
  const task = ok(await createProjectUseCases(db).createTask({ principalCode, featureCode: feature.code, title: 'Deliver',
    profile: 'builder', source: 'requirement', acceptance, requirementCodes: [reqA.code, reqB.code] }));
  const api = createTaskService(db);
  const read = async () => ok(await api.getTaskStatus(task.task_code, principalCode));
  const pins = detail => detail.linked_requirements.map(link => [link.document_code, link.source_document_revision]);
  assert.deepEqual(pins(await read()), [[document.code, 2], [docB.code, 4]]);
  await db.update(schema.requirementDocuments).set({ current_revision: 5 }).where(eq(schema.requirementDocuments.id, docB.id));
  const changed = await read();
  assert.equal(changed.requirement_document_source_changed, true);
  assert.equal(changed.source_document_revision, 2);
  assert.deepEqual(pins(changed), [[document.code, 2], [docB.code, 4]]);
  await db.update(schema.requirements).set({ document_id: document.id }).where(eq(schema.requirements.id, reqB.id));
  assert.deepEqual(pins(await read()), [[document.code, 2], [docB.code, 4]], 'moving the requirement must not reinterpret its revision in a new document');
  await db.update(schema.requirements).set({ document_id: docB.id }).where(eq(schema.requirements.id, reqB.id));
  // An older writer only populated tasks.source_document_revision_id. Never guess the other revision.
  await db.update(schema.taskRequirements).set({ source_document_revision_id: null });
  assert.deepEqual(pins(await read()), [[document.code, 2], [docB.code, null]]);
  const edited = ok(await api.updateTaskContract({ taskCode: task.task_code, principalCode, baseSnapshot: 0,
    title: 'Reordered', acceptance, requirementCodes: [reqB.code, reqA.code] }));
  assert.deepEqual(pins(edited), [[docB.code, 5], [document.code, 2]]);
  assert.equal(edited.source_document_revision, 5);
  const baseline = ok(await createRequirementBaselineUseCases(db).create({
    principalCode, projectCode: project.code, name: 'Freeze requirement text', scope: 'Both', reason: 'Approved',
    requirements: requirements.map(row => ({ requirement_code: row.code, revision: 1 })),
  }));
  ok(await createTaskBaselineUseCases(db).bind({
    taskCode: task.task_code, principalCode, baselineCode: baseline.baseline_code, baseSnapshot: edited.base_snapshot,
  }));
  assert.deepEqual(pins(await read()), [[docB.code, null], [document.code, null]]);
  assert.deepEqual((await db.select().from(schema.taskRequirements)).map(row => row.source_document_revision_id), [null, null]);
});

test('binding a requirement-only baseline unpins the current document head and keeps the frozen version', async () => {
  const { db, project, feature, document, ownerPrincipalId, principalCode } = await setup();
  const req = await insertRequirement(db, { featureId: feature.id, documentId: document.id, title: 'Camera', ownerPrincipalId });
  await db.insert(schema.requirementRevisions).values({ requirement_id: req.id, revision: 1, summary: 'v1', acceptance_criteria: '[]', created_at: 't0' });
  await db.insert(schema.requirementDocumentRevisions).values({
    document_id: document.id, revision: 2, summary: 'Guide', content: 'Camera', change_summary: 'Camera', created_by: ownerPrincipalId, created_at: 't0',
  });
  const { data: baseline } = await createRequirementBaselineUseCases(db).create({
    principalCode, projectCode: project.code, name: 'Camera v1', scope: 'Camera', reason: 'Approved',
    requirements: [{ requirement_code: req.code, revision: 1 }],
  });
  const { data: task } = await createProjectUseCases(db).createTask({
    principalCode, featureCode: feature.code, title: 'Sort', profile: 'builder', source: 'requirement',
    acceptance: [{ id: 'AC-1', text: 'Sort' }], requirementCodes: [req.code],
  });
  const service = createTaskService(db);
  assert.equal((await service.getTaskStatus(task.task_code, principalCode)).data.source_document_revision, 2);
  const bound = await createTaskBaselineUseCases(db).bind({
    taskCode: task.task_code, principalCode, baselineCode: baseline.baseline_code, baseSnapshot: 0,
  });
  assert.equal(bound.ok, true);
  const { data: result } = await service.getTaskStatus(task.task_code, principalCode);
  assert.equal(result.source_document_revision, null);
  assert.equal(result.source_requirement_revision, 1);
});
