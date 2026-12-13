import { test } from 'node:test';
import assert from 'node:assert/strict';
import { schema } from '@team-synergy/persistence';
import { createDefectUseCases } from '../dist/index.js';
import { insertFeature, insertProject, insertRequirement, insertRequirementDocument, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function setup() {
  const db = fixture.db;
  const { team, project, users: { reporter } } = await seedWorkspaceProject(db, {
    users: [{ key: 'reporter', account: 'reporter', displayName: 'Reporter', projectRole: 'member' }],
  });
  const feature = await insertFeature(db, { projectId: project.id, title: 'Checkout' });
  const source = await insertFeature(db, { projectId: project.id, title: 'Cart' });
  const [module] = await db.insert(schema.projectModules).values({
    project_id: project.id, name: 'Payments', created_at: 't0', updated_at: 't0',
  }).returning();
  const document = await insertRequirementDocument(db, {
    projectId: project.id, moduleId: module.id, moduleKey: module.name, title: 'Payment rules', ownerPrincipalId: reporter.id,
  });
  const requirement = await insertRequirement(db, {
    featureId: source.id, moduleId: module.id, documentId: document.id, title: 'Totals', ownerPrincipalId: reporter.id,
  });
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const report = () => createDefectUseCases(db).reportDefect({
    featureCode: feature.code, principalCode: reporter.code, relatedRequirementCode: requirement.code,
    title: 'Incorrect total', severity: 'high', actionSteps: 'Check out', expectedResult: '12', actualResult: '10',
    evidence: [{ kind: 'file', file_name: 'total.txt', content_base64: 'MTA=' }],
  });
  return { db, team, project, reporter, feature, source, module, document, requirement, other, report };
}

for (const [change, expected, prepare] of [
  ['account suspension', 'project_forbidden', (holder, ctx) =>
    holder.query("update users set status = 'disabled' where id = $1", [ctx.reporter.id])],
  ['project archive', 'project_archived', (holder, ctx) =>
    holder.query("update projects set status = 'archived' where id = $1", [ctx.project.id])],
  ['member demotion', 'project_forbidden', async (holder, ctx) => {
    await holder.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + ctx.project.id]);
    await holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2", [ctx.project.id, ctx.reporter.id]);
  }],
  ['feature move', 'project_forbidden', (holder, ctx) =>
    holder.query('update features set project_id = $1 where id = $2', [ctx.other.id, ctx.feature.id])],
  ['requirement feature move', 'requirement_cross_project', (holder, ctx) =>
    holder.query('update features set project_id = $1 where id = $2', [ctx.other.id, ctx.source.id])],
  ['requirement module move', 'requirement_cross_project', (holder, ctx) =>
    holder.query('update project_modules set project_id = $1 where id = $2', [ctx.other.id, ctx.module.id])],
  ['requirement document move', 'requirement_cross_project', (holder, ctx) =>
    holder.query('update requirement_documents set project_id = $1 where id = $2', [ctx.other.id, ctx.document.id])],
  ['requirement removal', 'requirement_not_found', (holder, ctx) =>
    holder.query('delete from requirements where id = $1', [ctx.requirement.id])],
]) {
  test(`defect reporting rechecks a concurrent ${change} without persisting evidence or audit`, async () => {
    const ctx = await setup();
    const result = await fixture.overlap(holder => prepare(holder, ctx), ctx.report);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, expected);
    for (const table of [schema.defects, schema.defectEvidenceFiles, schema.auditEvents]) {
      assert.deepEqual(await ctx.db.select().from(table), []);
    }
  });
}

test('reporting holds shared project and governance locks while waiting for the feature', async () => {
  const ctx = await setup();
  const result = await fixture.overlap(
    holder => holder.query('select id from features where id = $1 for update', [ctx.feature.id]),
    ctx.report,
    async (holder, pid) => {
      assert.ok(pid, 'the report must wait for the selected feature');
      const scope = ['project:' + ctx.project.id];
      const { rows: [lock] } = await holder.query(
        'select pg_try_advisory_xact_lock_shared(hashtext($1)::bigint) as shared, pg_try_advisory_xact_lock(hashtext($1)::bigint) as exclusive',
        scope);
      assert.deepEqual(lock, { shared: true, exclusive: false });
      for (const [table, row] of [['users', ctx.reporter], ['teams', ctx.team], ['projects', ctx.project]]) {
        await holder.query('savepoint probe');
        await assert.rejects(holder.query(`select id from ${table} where id = $1 for update nowait`, [row.id]), { code: '55P03' }, table);
        await holder.query('rollback to savepoint probe');
      }
    });
  assert.equal(result.ok, true, JSON.stringify(result));
  const [defect] = await ctx.db.select().from(schema.defects);
  assert.equal(defect.related_requirement, ctx.requirement.id);
  assert.equal((await ctx.db.select().from(schema.defectEvidenceFiles)).length, 1);
  const [audit] = await ctx.db.select().from(schema.auditEvents);
  assert.equal(audit.action, 'defect.reported');
});

test('a member demoted during the feature wait cannot report against stale permissions', async () => {
  const ctx = await setup();
  const result = await fixture.overlap(
    holder => holder.query('select id from features where id = $1 for update', [ctx.feature.id]),
    ctx.report,
    async (holder, pid) => {
      assert.ok(pid);
      await holder.query("update members set role = 'viewer' where project_id = $1 and principal_id = $2", [ctx.project.id, ctx.reporter.id]);
    });
  assert.equal(result.error.code, 'project_forbidden');
  assert.deepEqual(await ctx.db.select().from(schema.defects), []);
});

test('invalid file evidence is rejected before waiting on project write locks', async () => {
  const ctx = await setup();
  let transactions = 0;
  const db = new Proxy(ctx.db, {
    get(target, key) {
      if (key === 'transaction') return (...args) => {
        transactions++;
        return target.transaction(...args);
      };
      return Reflect.get(target, key);
    },
  });
  const result = await createDefectUseCases(db).reportDefect({
    featureCode: ctx.feature.code, principalCode: ctx.reporter.code, title: 'Incorrect total', severity: 'high',
    actionSteps: 'Check out', expectedResult: '12', actualResult: '10',
    evidence: [{ kind: 'file', file_name: 'total.txt', content_base64: 'invalid bytes' }],
  });
  assert.equal(result.error.code, 'defect_report_invalid');
  assert.equal(transactions, 0);
});
