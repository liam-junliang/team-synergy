import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createProjectStructureUseCases, createProjectUseCases } from '../dist/index.js';
import { insertProject, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

async function setup() {
  const { db } = fixture;
  const { project, users, team } = await seedWorkspaceProject(db, { users: [
    { key: 'owner', account: 'owner', displayName: 'Owner', teamRole: 'owner', projectRole: 'owner' },
    { key: 'admin', account: 'admin', displayName: 'Admin', projectRole: 'admin' },
  ] });
  const access = { principalCode: users.admin.code, projectCode: project.code };
  const structure = createProjectStructureUseCases(db);
  const features = createProjectUseCases(db);
  const { phase_code: phaseCode } = success(await structure.createPhase({ ...access, name: 'Pilot' }));
  const { milestone_code: milestoneCode } = success(await structure.createMilestone({
    ...access, phaseCode, name: 'Launch', startDate: '2026-08-01', targetDate: '2026-08-31',
  }));
  const { feature_code: featureCode } = success(await features.createFeature({
    ...access, milestoneCode, title: 'Export', startDate: '2026-08-03', endDate: '2026-08-12',
  }));
  const audit = () => db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).orderBy(schema.auditEvents.id);
  return { db, users, project, team, access, phaseCode, milestoneCode, featureCode, structure, features, audit };
}

// Keep the first real write uncommitted until PostgreSQL reports a blocked second writer.
function onHolder(holder) {
  const tx = drizzle(holder, { schema });
  tx.transaction = work => work(tx);
  return tx;
}

for (const action of ['create', 'update']) {
  test(`feature ${action} waits for the new milestone window before checking dates`, async () => {
    const { access, structure, features, milestoneCode, featureCode, audit } = await setup();
    const input = { ...access, milestoneCode, startDate: '2026-08-09', endDate: '2026-08-28' };
    const result = await fixture.overlap(async holder => {
      success(await createProjectStructureUseCases(onHolder(holder)).updateMilestone({ ...access, milestoneCode, targetDate: '2026-08-15' }));
    }, () => action === 'create'
      ? features.createFeature({ ...input, title: 'Import' })
      : features.updateFeature({ ...input, featureCode }));
    assert.equal(result.error?.code, 'feature_schedule_outside_milestone', JSON.stringify(result));
    assert.deepEqual(success(await features.listFeatures(access)).map(row => row.end_date), ['2026-08-12']);
    assert.equal(success(await structure.listMilestones(access))[0].target_date, '2026-08-15');
    assert.equal((await audit()).at(-1).action, 'project_milestone.updated');
  });

  test(`milestone reduction sees the concurrent feature ${action} after waiting`, async () => {
    const { access, structure, milestoneCode, featureCode, audit } = await setup();
    const result = await fixture.overlap(async holder => {
      const writer = createProjectUseCases(onHolder(holder));
      const changes = { ...access, milestoneCode, startDate: '2026-08-09', endDate: '2026-08-28' };
      success(await (action === 'create'
        ? writer.createFeature({ ...changes, title: 'Import' })
        : writer.updateFeature({ ...changes, featureCode })));
    }, () => structure.updateMilestone({ ...access, milestoneCode, targetDate: '2026-08-15' }));
    assert.equal(result.error?.code, 'milestone_feature_schedule_conflict', JSON.stringify(result));
    assert.equal(success(await structure.listMilestones(access))[0].target_date, '2026-08-31');
    assert.equal((await audit()).at(-1).action, 'feature.' + action + 'd');
  });
}

test('independent features in one milestone can be scheduled before the first edit commits', async () => {
  const { access, features, milestoneCode, featureCode } = await setup();
  const second = success(await features.createFeature({ ...access, milestoneCode, title: 'Import' }));
  const result = await fixture.overlap(async holder => {
    success(await createProjectUseCases(onHolder(holder)).updateFeature({ ...access, featureCode, endDate: '2026-08-15' }));
  }, () => features.updateFeature({
    ...access, featureCode: second.feature_code, startDate: '2026-08-16', endDate: '2026-08-28',
  }), (_holder, blocked) => assert.equal(blocked, undefined, 'the milestone lock must allow independent planning'));
  assert.equal(success(result).end_date, '2026-08-28');
  assert.deepEqual(success(await features.listFeatures(access)).map(row => row.end_date), ['2026-08-15', '2026-08-28']);
});

test('a patch preserves names, goals and dates committed while waiting on each planning row', async () => {
  const { access, structure, features, phaseCode, milestoneCode, featureCode } = await setup();
  const phase = success(await fixture.overlap(
    holder => holder.query("update project_phases set name='Published', goal='First', start_date='2026-08-01' where code=$1", [phaseCode]),
    () => structure.updatePhase({ ...access, phaseCode, endDate: '2026-08-31' })));
  assert.deepEqual([phase.name, phase.goal, phase.start_date], ['Published', 'First', '2026-08-01']);
  const milestone = success(await fixture.overlap(
    holder => holder.query("update project_milestones set name='Revised', goal='Second', start_date='2026-08-02' where code=$1", [milestoneCode]),
    () => structure.updateMilestone({ ...access, milestoneCode, targetDate: '2026-08-24' })));
  assert.deepEqual([milestone.name, milestone.goal, milestone.start_date], ['Revised', 'Second', '2026-08-02']);
  const feature = success(await fixture.overlap(
    holder => holder.query("update features set title='Renamed', goal='Third', start_date='2026-08-04' where code=$1", [featureCode]),
    () => features.updateFeature({ ...access, featureCode, endDate: '2026-08-20' })));
  assert.deepEqual([feature.title, feature.goal, feature.start_date], ['Renamed', 'Third', '2026-08-04']);
});

test('only omission preserves the original phase or owner; invalid explicit links never fall back', async () => {
  const { access, structure, phaseCode, milestoneCode, users, audit } = await setup();
  const initial = await audit();
  for (const requested of ['unknown', '', ' ']) {
    const result = await structure.updateMilestone({ ...access, milestoneCode, phaseCode: requested });
    assert.equal(result.error?.code, 'phase_not_found', JSON.stringify(result));
  }
  for (const action of ['createMilestone', 'updateMilestone']) {
    const result = await structure[action]({ ...access, phaseCode, milestoneCode, name: 'Invalid', ownerPrincipalCode: 'unknown' });
    assert.equal(result.error?.code, 'milestone_owner_invalid', JSON.stringify(result));
  }
  assert.deepEqual(await audit(), initial);
  const assigned = success(await structure.updateMilestone({ ...access, milestoneCode, ownerPrincipalCode: users.owner.code }));
  assert.equal(assigned.phase_code, phaseCode);
  assert.equal(assigned.owner_principal_code, users.owner.code);
  assert.equal(success(await structure.updateMilestone({ ...access, milestoneCode, ownerPrincipalCode: null })).owner_principal_code, null);
});

for (const kind of ['phase', 'milestone', 'feature']) {
  test(kind + ' patch checks role and project identity after the row wait', async () => {
    const { db, project, team, users, access, structure, features, phaseCode, milestoneCode, featureCode, audit } = await setup();
    const [name, code, patch] = {
      phase: ['project_phases', phaseCode, () => structure.updatePhase({ ...access, phaseCode, name: 'Draft' })],
      milestone: ['project_milestones', milestoneCode, () => structure.updateMilestone({ ...access, milestoneCode, name: 'Draft' })],
      feature: ['features', featureCode, () => features.updateFeature({ ...access, featureCode, title: 'Draft' })],
    }[kind];
    const initial = await audit();
    const memberSql = 'update members set role=$1 where project_id=$2 and principal_id=$3';
    const denied = await fixture.overlap(holder => holder.query('select id from ' + name + ' where code=$1 for update', [code]), patch,
      holder => holder.query(memberSql, ['viewer', project.id, users.admin.id]));
    assert.equal(denied.error?.code, 'project_forbidden', JSON.stringify(denied));
    await db.$client.query(memberSql, ['admin', project.id, users.admin.id]);
    const other = await insertProject(db, { teamId: team.id, name: 'Other' });
    const moved = await fixture.overlap(holder => holder.query('update ' + name + ' set project_id=$1 where code=$2', [other.id, code]), patch);
    assert.equal(moved.error?.code, 'project_forbidden', JSON.stringify(moved));
    assert.deepEqual(await audit(), initial);
  });
}

test('creation checks the account again after a concurrent deactivation', async () => {
  const { db, users, access, structure, features, phaseCode, milestoneCode, audit } = await setup();
  const initial = await audit();
  for (const create of [
    () => structure.createPhase({ ...access, name: 'Draft' }),
    () => structure.createMilestone({ ...access, phaseCode, name: 'Draft' }),
    () => features.createFeature({ ...access, milestoneCode, title: 'Draft' }),
  ]) {
    const result = await fixture.overlap(holder => holder.query("update users set status='disabled' where id=$1", [users.admin.id]), create);
    assert.equal(result.error?.code, 'project_forbidden', JSON.stringify(result));
    await db.$client.query("update users set status='active' where id=$1", [users.admin.id]);
  }
  assert.deepEqual(await audit(), initial);
});

test('milestone assignment checks the new owner and the selected phase after concurrent changes', async () => {
  const { db, users, team, access, structure, milestoneCode, phaseCode, audit } = await setup();
  const initial = await audit();
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const inactive = await fixture.overlap(
    holder => holder.query("update users set status='disabled' where id=$1", [users.owner.id]),
    () => structure.updateMilestone({ ...access, milestoneCode, ownerPrincipalCode: users.owner.code }));
  assert.equal(inactive.error?.code, 'milestone_owner_invalid', JSON.stringify(inactive));
  const moved = await fixture.overlap(
    holder => holder.query('update project_phases set project_id=$1 where code=$2', [other.id, phaseCode]),
    () => structure.createMilestone({ ...access, phaseCode, name: 'Draft' }));
  assert.equal(moved.error?.code, 'phase_not_found', JSON.stringify(moved));
  assert.deepEqual(await audit(), initial);
});

test('a rejected audit event rolls back the planning write', async () => {
  const { db, structure, features, access, phaseCode, milestoneCode, featureCode, audit } = await setup();
  const initial = await audit();
  await db.execute(sql`alter table audit_events add constraint reject_plan_test check (false) not valid`);
  try {
    for (const write of [
      () => structure.createPhase({ ...access, name: 'Draft' }),
      () => structure.createMilestone({ ...access, phaseCode, name: 'Draft' }),
      () => structure.updatePhase({ ...access, phaseCode, name: 'Draft' }),
      () => structure.updateMilestone({ ...access, milestoneCode, name: 'Draft' }),
      () => features.createFeature({ ...access, milestoneCode, title: 'Draft' }),
      () => features.updateFeature({ ...access, featureCode, title: 'Draft' }),
    ]) assert.equal((await write()).error?.code, 'internal_error');
    assert.deepEqual(success(await structure.listPhases(access)).map(row => row.name), ['Pilot']);
    assert.deepEqual(success(await structure.listMilestones(access)).map(row => row.name), ['Launch']);
    assert.deepEqual(success(await features.listFeatures(access)).map(row => row.title), ['Export']);
    assert.deepEqual(await audit(), initial);
  } finally {
    await db.execute(sql`alter table audit_events drop constraint reject_plan_test`);
  }
});

function counts(row) {
  return [row.feature_count, row.delivered_feature_count, row.task_total, row.closed_task_count];
}

test('milestone summaries agree after a write, with empty, multi-task, delivered and archived features', async () => {
  const { db, project, users, structure, access, phaseCode, milestoneCode } = await setup();
  const [milestone] = await db.select().from(schema.projectMilestones);
  const [active] = await db.select().from(schema.features);
  const [delivered, archived] = await db.insert(schema.features).values(['delivered', 'archived'].map(status => ({
    project_id: project.id, milestone_id: milestone.id, title: status, status,
  }))).returning();
  await db.insert(schema.tasks).values([active, delivered, delivered, archived].map((feature, index) => ({
    feature_id: feature.id, title: 'Task ' + index, profile: 'builder', acceptance: '[]', base_snapshot: 0,
    status: ['draft', 'closed', 'closed', 'cancelled'][index],
  })));
  await db.insert(schema.features).values({ project_id: project.id, title: 'Unscheduled' });
  const empty = success(await structure.createMilestone({ ...access, phaseCode, name: 'Next', sortOrder: 1 }));
  assert.deepEqual(counts(empty), [0, 0, 0, 0]);
  const edited = success(await structure.updateMilestone({ ...access, milestoneCode, sortOrder: 3, ownerPrincipalCode: users.owner.code }));
  const next = success(await structure.createMilestone({ ...access, phaseCode, name: 'Tie', sortOrder: 1 }));
  const list = success(await structure.listMilestones(access));
  assert.deepEqual(list.map(row => row.milestone_code), [empty.milestone_code, next.milestone_code, milestoneCode]);
  assert.equal(edited.owner_display_name, users.owner.display_name);
  assert.deepEqual(counts(list[2]), [3, 1, 4, 2]);
  assert.deepEqual(list, [empty, next, edited]);
});

test('milestone stats ignore incorrect links to other projects and keep authorized historical reads', async () => {
  const { db, team, project, access, structure, users, milestoneCode } = await setup();
  const other = await insertProject(db, { teamId: team.id, name: 'Other' });
  const [milestone] = await db.select().from(schema.projectMilestones);
  await db.insert(schema.features).values({ project_id: other.id, milestone_id: milestone.id, title: 'Unrelated', status: 'delivered' });
  await db.$client.query("update project_phases set project_id=$1, name='Internal plan'", [other.id]);
  await db.$client.query("update projects set status='archived', member_policy='team_read' where id=$1", [project.id]);
  await db.$client.query('delete from members where principal_id=$1', [users.admin.id]);
  const result = success(await structure.listMilestones({ ...access, projectCode: project.legacy_code }));
  assert.equal(result.length, 1);
  assert.equal(result[0].milestone_code, milestoneCode);
  assert.equal(result[0].project_code, project.code);
  assert.deepEqual(counts(result[0]), [1, 0, 0, 0]);
  assert.equal(result[0].phase_code, '');
  assert.equal(result[0].phase_name, '');
  for (const input of [{ ...access, projectCode: other.code }, { ...access, projectCode: ' ' }, { ...access, principalCode: '' }]) {
    assert.equal((await structure.listMilestones(input)).error?.code, 'project_forbidden');
  }
});

test('a milestone list never combines old access with a new task total after the reader loses access', async () => {
  const { db, access, users, structure } = await setup();
  const [feature] = await db.select().from(schema.features);
  const list = () => structure.listMilestones(access);
  const result = await fixture.overlap(holder => holder.query('lock table tasks in access exclusive mode'), list,
    async (holder, blocked) => {
      assert.ok(blocked);
      await holder.query("update users set status='disabled' where id=$1", [users.admin.id]);
      await holder.query(`insert into tasks(feature_id,title,profile,acceptance,base_snapshot,status)
        values ($1,'Later task','builder','[]',0,'closed')`, [feature.id]);
    });
  assert.deepEqual(counts(success(result)[0]), [1, 0, 0, 0]);
  assert.equal((await list()).error?.code, 'project_forbidden');
});

test('milestone read budget stays constant for 1 and 50 milestones with 500 features and 5,000 tasks', async t => {
  const { db, project, users, access } = await setup();
  const statements = [];
  const api = createProjectStructureUseCases(drizzle(db.$client, { schema, logger: {
    logQuery: (query, params) => statements.push({ query, binds: params.length }),
  } }));
  const read = async expected => {
    statements.length = 0;
    const rows = success(await api.listMilestones(access));
    assert.equal(rows.length, expected);
    const queries = statements.filter(item => /^select /i.test(item.query));
    const budget = {
      sql: statements.length, selects: queries.length,
      binds: Math.max(...queries.map(item => item.binds)), bytes: Buffer.byteLength(JSON.stringify(rows)),
    };
    t.diagnostic(expected + ' milestones ' + JSON.stringify(budget));
    return { budget, rows };
  };
  await db.$client.query('update project_milestones set owner_principal_id=$1', [users.owner.id]);
  const small = await read(1);
  const [phase] = await db.select().from(schema.projectPhases);
  await db.$client.query(`insert into project_milestones(project_id, phase_id, name, owner_principal_id, sort_order, created_at, updated_at)
    select $1,$2,'M' || i,$3,i,'t0','t0' from generate_series(1,49) i`, [project.id, phase.id, users.owner.id]);
  await db.$client.query(`insert into features(project_id, milestone_id, title, goal, status)
    select project_id,id,'Feature ' || i, repeat('x',4096), case when i<=3 then 'delivered' else 'active' end
    from project_milestones, generate_series(1,10) i where sort_order>0 or i>1`);
  await db.$client.query(`insert into tasks(feature_id,title,profile,acceptance,base_snapshot,status)
    select id, 'Task ' || i,'builder','[]',0,case when i<=6 then 'closed' else 'draft' end
    from features, generate_series(1,10) i`);
  const large = await read(50);
  assert.deepEqual(counts(large.rows[0]), [10, 2, 100, 60]);
  for (const row of large.rows.slice(1)) assert.deepEqual(counts(row), [10, 3, 100, 60]);
  assert.equal(large.budget.sql, small.budget.sql);
  assert.equal(large.budget.binds, small.budget.binds);
  assert.ok(large.budget.binds < 20 && large.budget.sql <= 4);
  assert.ok(statements.every(item => !/"features"\."goal"|"password_hash"|"brief"|"acceptance"/i.test(item.query)));
});

test('milestone edits bound the child rows transferred for date and completion checks', async t => {
  const { db, project, access, featureCode, milestoneCode } = await setup();
  const [milestone] = await db.select().from(schema.projectMilestones);
  await db.$client.query(`insert into features(project_id,milestone_id,title,status)
    select $1,$2,'Work ' || i,case when i<=100 then 'archived' when i<=300 then 'delivered' else 'active' end
    from generate_series(1,499) i`, [project.id, milestone.id]);
  const reads = [];
  const api = createProjectStructureUseCases(drizzle(db.$client, { schema, logger: {
    logQuery(query, params) { if (/^select .* from "features" /i.test(query)) reads.push({ query, params }); },
  } }));
  const edit = changes => api.updateMilestone({ ...access, milestoneCode, ...changes });
  assert.deepEqual(counts(success(await edit({ targetDate: '2026-08-15' }))), [500, 200, 0, 0]);
  const blocked = await edit({ status: 'completed' });
  assert.equal(blocked.error?.code, 'milestone_completion_blocked');
  assert.deepEqual(blocked.error.details, { feature_total: 500, delivered: 200 });
  for (const changes of [{ startDate: null }, { targetDate: null }, { startDate: '2026-08-05' }]) {
    const rejected = await edit(changes);
    assert.equal(rejected.error?.code, 'milestone_feature_schedule_conflict');
    assert.equal(rejected.error.details.feature_code, featureCode);
  }
  const sizes = [];
  for (const { query, params } of reads) sizes.push((await db.$client.query(query, params)).rowCount);
  t.diagnostic('Child rows returned per planning validation query: ' + sizes.join(', '));
  assert.ok(sizes.every(size => size <= 1), 'a planning check needs at most one aggregate or conflicting feature');
  await db.$client.query("update features set status='delivered' where status='active'");
  const completed = success(await edit({ status: 'completed' }));
  assert.equal(completed.status, 'completed');
  assert.deepEqual(counts(completed), [500, 400, 0, 0]);
});
