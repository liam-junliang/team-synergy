import { test } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { closeDb, openDb, schema } from '@team-synergy/persistence';
import { createDefectUseCases, createProjectUseCases } from '../dist/index.js';
import { insertFeature, insertProject, insertRequirement, insertTask, seedWorkspaceProject, useTestDb } from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function seededDb() {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, {
    teamLegacyCode: 'TEAM-DEFECT',
    teamName: 'Defect Team',
    projectLegacyCode: 'PROJECT-A',
    projectName: 'acp',
    users: [
      { key: 'chen', legacyCode: 'user-chen', account: 'chen', displayName: 'chen', teamRole: 'owner', projectRole: 'owner' },
      { key: 'wang', legacyCode: 'user-wang', account: 'wang', displayName: 'wang', teamRole: 'member', projectRole: 'member' },
    ],
  });
  const feature = await insertFeature(db, { legacyCode: 'FEATURE-1', projectId: seeded.project.id, title: 'f', status: 'active' });
  return { db, ...seeded, feature };
}

test('Defect 闭环：上报（任何成员）→ 分诊（Owner）→ 绑定缺陷修复任务 → 回归 → 关闭', async () => {
  const ctx = await seededDb();
  const dc = createDefectUseCases(ctx.db);
  const uc = createProjectUseCases(ctx.db);

  const reported = await dc.reportDefect({
    featureCode: ctx.feature.code,
    title: '登录 500',
    severity: 'high',
    description: '特定字符密码触发 500',
    actionSteps: '提交包含特殊字符的密码',
    expectedResult: '进入首页',
    actualResult: '返回 500',
    evidence: [{ kind: 'text', text: 'POST /login 500' }],
    foundIn: 'v0.1',
    principalCode: ctx.users.wang.code,
  });
  assert.equal(reported.ok, true, JSON.stringify(reported));
  assert.equal(reported.data.status, 'reported');

  const bad = await dc.reportDefect({
    featureCode: ctx.feature.code,
    title: 'x',
    severity: 'catastrophic',
    description: 'x',
    principalCode: ctx.users.wang.code,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'invalid_severity');

  const triageByMember = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'triaged', principalCode: ctx.users.wang.code });
  assert.equal(triageByMember.ok, false);
  assert.equal(triageByMember.error.code, 'defect_forbidden');
  const triaged = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'triaged', principalCode: ctx.users.chen.code });
  assert.equal(triaged.ok, true, JSON.stringify(triaged));

  const skip = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'closed', principalCode: ctx.users.chen.code });
  assert.equal(skip.ok, false);
  assert.equal(skip.error.code, 'defect_transition_invalid');

  const noTask = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'fixing', principalCode: ctx.users.wang.code });
  assert.equal(noTask.ok, false);
  assert.equal(noTask.error.code, 'fix_task_required');
  const unboundTask = await uc.createTask({
    featureCode: ctx.feature.code,
    title: '没有绑定缺陷的修复任务',
    profile: 'builder',
    source: 'defect-fix',
    acceptance: [{ id: 'AC-1', text: '复现用例通过' }],
    principalCode: ctx.users.chen.code,
  });
  assert.equal(unboundTask.ok, false);
  assert.equal(unboundTask.error.code, 'defect_required');
  const createdTask = await uc.createTask({
    featureCode: ctx.feature.code,
    title: '修复登录 500',
    profile: 'builder',
    source: 'defect-fix',
    defectCode: reported.data.defect_code,
    acceptance: [{ id: 'AC-1', text: '复现用例通过' }],
    principalCode: ctx.users.chen.code,
  });
  assert.equal(createdTask.ok, true, JSON.stringify(createdTask));
  const fixing = await dc.transitionDefect({
    defectCode: reported.data.defect_code,
    to: 'fixing',
    principalCode: ctx.users.wang.code,
    fixTaskCode: createdTask.data.task_code,
  });
  assert.equal(fixing.ok, true, JSON.stringify(fixing));

  const prematureRetest = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'retest', principalCode: ctx.users.wang.code });
  assert.equal(prematureRetest.ok, false);
  assert.equal(prematureRetest.error.code, 'fix_task_not_completed');
  await ctx.db.update(schema.tasks).set({ status: 'verified' }).where(eq(schema.tasks.code, createdTask.data.task_code));
  const retest = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'retest', principalCode: ctx.users.wang.code });
  assert.equal(retest.ok, true);
  const closed = await dc.transitionDefect({ defectCode: reported.data.defect_code, to: 'closed', principalCode: ctx.users.chen.code });
  assert.equal(closed.ok, true);

  const list = await dc.listDefects({ status: 'closed', principalCode: ctx.users.wang.code });
  assert.equal(list.length, 1);
  assert.equal(list[0].defect_code, reported.data.defect_code);
  assert.equal(list[0].description, '特定字符密码触发 500');
  assert.ok(list[0].reported_at);
  assert.equal(list[0].fix_tasks[0].task_code, createdTask.data.task_code);
  assert.equal(list[0].fix_tasks[0].status, 'verified');
  const [stored] = await ctx.db.select().from(schema.defects).where(eq(schema.defects.code, reported.data.defect_code)).limit(1);
  const [storedTask] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.code, createdTask.data.task_code)).limit(1);
  assert.equal(storedTask.defect_id, stored.id);
  const history = await ctx.db.select().from(schema.auditEvents).where(and(
    eq(schema.auditEvents.entity_type, 'defect'),
    eq(schema.auditEvents.entity_id, stored.id),
  ));
  const actions = history.map((entry) => entry.action);
  for (const action of ['defect.reported', 'defect.triaged', 'defect.fixing', 'defect.retest', 'defect.closed']) {
    assert.ok(actions.includes(action), `审计应含 ${action}：${actions.join(',')}`);
  }
});

async function reportedDefect(workspace) {
  const ctx = workspace ?? await seededDb();
  const dc = createDefectUseCases(ctx.db);
  const reported = await dc.reportDefect({
    featureCode: ctx.feature.code,
    title: '重复',
    severity: 'low',
    description: '重复缺陷',
    actionSteps: '提交登录', expectedResult: '进入首页', actualResult: '出现错误页',
    evidence: [{ kind: 'text', text: '请求日志：HTTP 500' }],
    principalCode: ctx.users.wang.code,
  });
  assert.equal(reported.ok, true, JSON.stringify(reported));
  const [defect] = await ctx.db.select().from(schema.defects).where(eq(schema.defects.code, reported.data.defect_code));
  return { ...ctx, dc, defect };
}

test('the earliest report uses timestamp order including fractional seconds', async () => {
  const { db, dc, defect, users } = await reportedDefect();
  const { rows: [type] } = await db.execute(sql`select pg_typeof(timestamp)::text as name from audit_events limit 1`);
  assert.equal(type.name, 'timestamp with time zone');
  await db.insert(schema.auditEvents).values(['123456', '123000', '123010'].map(fraction => ({
    action: 'defect.reported', base_snapshot: 0, entity_type: 'defect', entity_id: defect.id,
    principal_id: users.wang.id, timestamp: `2020-01-01T00:00:00.${fraction}Z`,
  })));
  const [row] = await dc.listDefects({ principalCode: users.chen.code });
  assert.equal(row.reported_at, '2020-01-01T00:00:00.123Z');
  await db.insert(schema.auditEvents).values({
    action: 'defect.reported', base_snapshot: 0, entity_type: 'defect', entity_id: defect.id,
    principal_id: users.wang.id, timestamp: '2020-01-01T00:00:00.122999Z',
  });
  const [earlier] = await dc.listDefects({ principalCode: users.chen.code });
  assert.equal(earlier.reported_at, '2020-01-01T00:00:00.122999Z');
});

test('defect discovery keeps access checks constant across projects and preserves authorized archive history', async t => {
  const { db, dc, users, feature, project, team, defect } = await reportedDefect();
  const scope = { principalCode: users.wang.code };
  await db.update(schema.members).set({ role: 'viewer' }).where(eq(schema.members.principal_id, users.wang.id));
  const measure = async () => {
    let statements = 0;
    const instrumented = drizzle(db.$client, { schema, logger: { logQuery(query) {
      if (!/^(begin|commit|rollback)\b/i.test(query)) statements++;
    } } });
    const rows = await createDefectUseCases(instrumented).listDefects(scope);
    assert.deepEqual(rows.map(row => row.defect_code), [defect.code]);
    return statements;
  };
  const before = await measure();
  await db.insert(schema.projects).values(Array.from({ length: 12 }, (_, i) => ({
    name: 'Sibling ' + i, team_id: team.id, created_at: '2026-01-01T00:00:00.000Z',
  })));
  const after = await measure();
  t.diagnostic(`Defect list reads for one vs thirteen projects: ${before} vs ${after}`);
  assert.equal(after, before, `one project ${before} reads, thirteen projects ${after} reads`);
  assert.ok(after <= 4, `unexpected number of list reads: ${after}`);
  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, project.id));
  for (const query of [scope, { ...scope, projectCode: 'missing' }, { ...scope, featureCode: 'missing' },
    { projectCode: project.code }, { principalCode: 'unknown', featureCode: feature.code }]) {
    assert.deepEqual(await dc.listDefects(query), []);
  }
  for (const query of [{ projectCode: project.code }, { featureCode: feature.legacy_code }, { projectCode: project.legacy_code, featureCode: feature.code }]) {
    const rows = await dc.listDefects({ ...scope, ...query });
    assert.deepEqual(rows.map(row => row.defect_code), [defect.code]);
  }
  await db.update(schema.users).set({ status: 'disabled' }).where(eq(schema.users.id, users.wang.id));
  assert.deepEqual(await dc.listDefects({ ...scope, projectCode: project.code }), []);
});

test('repair summaries preserve newest-first order and never expose links moved into inaccessible projects', async () => {
  const { db, dc, users, feature, project, team, defect } = await reportedDefect();
  const options = { featureId: feature.id, defectId: defect.id, profile: 'builder', source: 'defect-fix',
    acceptance: [{ id: 'AC-1', text: 'Login works' }] };
  const first = await insertTask(db, { ...options, title: 'Initial', status: 'cancelled' });
  const second = await insertTask(db, { ...options, title: 'Replacement', assigneePrincipalId: users.chen.id });
  const linked = await insertFeature(db, { projectId: project.id, title: 'Related feature' });
  const moved = await insertTask(db, { ...options, title: 'Moved', featureId: linked.id });
  const requirement = await insertRequirement(db, { featureId: linked.id, title: 'Related', ownerPrincipalId: users.chen.id });
  await db.update(schema.defects).set({ related_requirement: requirement.id }).where(eq(schema.defects.id, defect.id));
  const scope = { principalCode: users.wang.code, featureCode: feature.code };
  const [before] = await dc.listDefects(scope);
  assert.equal(before.round_code, null);
  assert.ok(before.fix_tasks.every(task => task.current_round));
  assert.deepEqual(before.fix_tasks.map(task => task.task_code), [moved.code, second.code, first.code]);
  assert.equal(before.related_requirement_code, requirement.code);
  const actor = { defectCode: defect.code, principalCode: users.chen.code };
  assert.equal((await dc.transitionDefect({ ...actor, to: 'triaged' })).ok, true);
  assert.equal((await dc.transitionDefect({ ...actor, to: 'fixing', fixTaskCode: second.code })).ok, true);
  await db.update(schema.tasks).set({ status: 'verified' }).where(eq(schema.tasks.id, moved.id));
  const other = await insertProject(db, { teamId: team.id, name: 'Private' });
  await db.update(schema.features).set({ project_id: other.id }).where(eq(schema.features.id, linked.id));
  const retest = await dc.transitionDefect({ ...actor, to: 'retest' });
  assert.equal(retest.ok, false, JSON.stringify(retest));
  assert.equal(retest.error.code, 'fix_task_not_completed');
  assert.ok(!JSON.stringify(retest).includes(moved.code));
  assert.deepEqual(await dc.listDefects({ ...scope, projectCode: other.code }), []);
  const [after] = await dc.listDefects(scope);
  assert.deepEqual(after.fix_tasks.map(task => task.task_code), [second.code, first.code]);
  assert.equal(after.fix_tasks[0].assignee_principal_code, users.chen.code);
  assert.equal(after.fix_tasks[1].assignee_principal_code, null);
  assert.equal(after.related_requirement_code, null);
});

test('Defect 拒绝路径：rejected 为终态（rejected 不能再流转）', async () => {
  const { dc, defect, users } = await reportedDefect();
  const rejected = await dc.transitionDefect({ defectCode: defect.code, to: 'rejected', principalCode: users.chen.code });
  assert.equal(rejected.ok, true, JSON.stringify(rejected));
  const again = await dc.transitionDefect({ defectCode: defect.code, to: 'triaged', principalCode: users.chen.code });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'defect_transition_invalid');
});

async function storedState({ db, defect }) {
  const [row] = await db.select().from(schema.defects).where(eq(schema.defects.id, defect.id));
  const events = await db.select({ from: schema.auditEvents.from_state, to: schema.auditEvents.to_state })
    .from(schema.auditEvents).where(and(eq(schema.auditEvents.entity_type, 'defect'),
      eq(schema.auditEvents.entity_id, defect.id))).orderBy(schema.auditEvents.id);
  return { status: row.status, transitions: events.slice(1) };
}

// A separate writer pool keeps the row lock observable even with TSP_DB_POOL_MAX=1.
async function queuedDefectWrites(ctx, targets, beforeRelease) {
  const peer = await openDb({ databaseUrl: fixture.databaseUrl, migrate: false, poolMax: targets.length });
  const dc = createDefectUseCases(peer);
  const writes = [];
  try {
    await ctx.db.transaction(async tx => {
      await tx.select().from(schema.defects).where(eq(schema.defects.id, ctx.defect.id)).for('update');
      for (const target of targets) {
        writes.push(typeof target === 'function' ? target(peer)
          : dc.transitionDefect({ defectCode: ctx.defect.code, principalCode: ctx.users.chen.code, to: target }));
        const deadline = Date.now() + 5000;
        while (true) {
          const { rows: [row] } = await tx.execute(sql`select count(distinct pid)::int as waiting from pg_locks
            where not granted and pid in (select pid from pg_locks where relation='defects'::regclass
              and mode in ('RowShareLock', 'RowExclusiveLock'))`);
          if (row.waiting === writes.length) break;
          assert.ok(Date.now() < deadline, 'Defect write did not reach the row lock');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      await beforeRelease?.(tx);
    });
    return await Promise.all(writes);
  } finally {
    await Promise.allSettled(writes);
    await closeDb(peer);
  }
}

test('concurrent triage and rejection cannot both apply to the reported defect', async () => {
  const ctx = await reportedDefect();
  const results = await queuedDefectWrites(ctx, ['triaged', 'rejected']);
  assert.equal(results.filter(result => result.ok).length, 1, JSON.stringify(results));
  assert.equal(results.find(result => !result.ok).error.code, 'defect_transition_invalid');
  const status = results.find(result => result.ok).data.status;
  assert.deepEqual(await storedState(ctx), { status, transitions: [{ from: 'reported', to: status }] });
});

test('a manager demoted while waiting for the defect cannot complete triage', async () => {
  const ctx = await reportedDefect();
  const [result] = await queuedDefectWrites(ctx, ['triaged'], async tx => {
    await tx.update(schema.members).set({ role: 'member' }).where(and(
      eq(schema.members.project_id, ctx.project.id), eq(schema.members.principal_id, ctx.users.chen.id)));
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'defect_forbidden');
  assert.deepEqual(await storedState(ctx), { status: 'reported', transitions: [] });
});

async function triagedDefect(context) {
  const ctx = context ?? await reportedDefect();
  const { db, dc, defect, users, feature } = ctx;
  const actor = { defectCode: defect.code, principalCode: users.chen.code };
  const tasks = createProjectUseCases(db);
  const move = (to, input = {}) => dc.transitionDefect({ ...actor, to, ...input });
  const repair = async title => {
    const result = await tasks.createTask({ ...actor, featureCode: feature.code, title, source: 'defect-fix',
      profile: 'builder', acceptance: [{ id: 'AC-1', text: '登录成功' }] });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data.task_code;
  };
  const setStatus = (code, status) => db.update(schema.tasks).set({ status }).where(eq(schema.tasks.code, code));
  const list = async () => (await dc.listDefects({ principalCode: users.wang.code }))[0];
  assert.equal((await move('triaged', { expectedRoundCode: null })).ok, true);
  return { ...ctx, repair, setStatus, list, move };
}

test('a cancelled repair cannot start fixing, while replacement and completed repairs remain valid', async () => {
  const { repair, setStatus, move } = await triagedDefect();
  const cancelled = await repair('第一次修复');
  await setStatus(cancelled, 'cancelled');
  const result = await move('fixing', { fixTaskCode: cancelled });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'fix_task_required');
  assert.equal(result.error.details.status, 'cancelled');
  const replacement = await repair('第二次修复');
  await setStatus(replacement, 'verified');
  assert.equal((await move('fixing', { fixTaskCode: replacement })).ok, true);
  await setStatus(replacement, 'closed');
  assert.equal((await move('retest')).ok, true);
});

async function readyForRetest(context) {
  const ctx = await triagedDefect(context);
  const { repair, setStatus, move } = ctx;
  const initial = await repair('Original');
  assert.equal((await move('fixing', { fixTaskCode: initial })).ok, true);
  await setStatus(initial, 'verified');
  assert.equal((await move('retest')).ok, true);
  return { ...ctx, initial };
}

test('reopening a failed retest excludes every prior repair, including old approvals and later completions', async () => {
  const { db, feature, defect, move, repair, list, initial, setStatus } = await readyForRetest();
  const unfinished = await repair('Other work from the first round');
  assert.equal((await move('triaged')).ok, true);
  const reused = await move('fixing', { fixTaskCode: initial });
  assert.equal(reused.ok, false, JSON.stringify(reused));
  assert.equal(reused.error.code, 'fix_task_required');
  await setStatus(unfinished, 'closed');
  assert.equal((await move('fixing', { fixTaskCode: unfinished })).error.code, 'fix_task_required');
  // A legacy import without an audited creation cannot prove it was made for the new round.
  const unaudited = await insertTask(db, { featureId: feature.id, defectId: defect.id, source: 'defect-fix', profile: 'builder',
    title: 'Historical import', status: 'verified', acceptance: [{ id: 'AC-1', text: 'Login works' }] });
  assert.equal((await move('fixing', { fixTaskCode: unaudited.code })).error.code, 'fix_task_required');
  const current = await repair('Second attempt');
  const record = await list();
  assert.deepEqual(record.fix_tasks.map(task => [task.task_code, task.current_round]), [
    [current, true], [unaudited.code, false], [unfinished, false], [initial, false],
  ]);
  assert.equal((await move('fixing', { fixTaskCode: current, expectedRoundCode: record.round_code })).ok, true);
  assert.equal((await move('retest')).error.code, 'fix_task_not_completed');
  await setStatus(current, 'cancelled');
  assert.equal((await move('retest')).error.code, 'fix_task_not_completed');
  const replacement = await repair('Replacement in the same round');
  await setStatus(replacement, 'closed');
  assert.equal((await move('retest')).ok, true);
});

test('a new draft cannot use completion of a previous round to bypass verification', async () => {
  const { move, repair } = await readyForRetest();
  assert.equal((await move('triaged')).ok, true);
  const second = await repair('Not verified');
  assert.equal((await move('fixing', { fixTaskCode: second })).ok, true);
  const retest = await move('retest');
  assert.equal(retest.ok, false, JSON.stringify(retest));
  assert.equal(retest.error.code, 'fix_task_not_completed');
  assert.deepEqual(retest.error.details.task_statuses, [second + ':draft']);
});

test('reopening one defect does not invalidate legacy repairs on another defect in the same list', async () => {
  const { db, dc, feature, move, users } = await readyForRetest();
  assert.equal((await move('triaged')).ok, true);
  const { defect } = await reportedDefect({ db, feature, users });
  const old = await insertTask(db, { featureId: feature.id, defectId: defect.id, source: 'defect-fix', profile: 'builder',
    title: 'Original import', status: 'verified', acceptance: [{ id: 'AC-1', text: 'Login works' }] });
  const rows = await dc.listDefects({ principalCode: users.wang.code });
  assert.deepEqual(rows.map(row => [row.round_code === null, row.fix_tasks[0].current_round]), [[true, true], [false, false]]);
  const actor = { defectCode: defect.code, principalCode: users.chen.code, expectedRoundCode: null };
  assert.equal((await dc.transitionDefect({ ...actor, to: 'triaged' })).ok, true);
  assert.equal((await dc.transitionDefect({ ...actor, to: 'fixing', fixTaskCode: old.code })).ok, true);
  assert.equal((await dc.transitionDefect({ ...actor, to: 'retest' })).ok, true);
});

test('round codes reject stale decisions across multiple retests, independent of timestamp order', async () => {
  const { db, list, move, repair, setStatus, defect } = await readyForRetest();
  assert.equal((await list()).round_code, null);
  let previous = null;
  for (const name of ['Second', 'Third']) {
    assert.equal((await move('triaged', { expectedRoundCode: previous })).ok, true);
    const current = await repair(name);
    await setStatus(current, 'verified');
    await db.update(schema.auditEvents).set({ timestamp: '2026-01-01T00:00:00Z' });
    const record = await list();
    const [reopened] = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.entity_type, 'defect'),
      eq(schema.auditEvents.entity_id, defect.id), eq(schema.auditEvents.from_state, 'retest'),
      eq(schema.auditEvents.action, 'defect.triaged'))).orderBy(sql`id desc`).limit(1);
    assert.equal(record.round_code, reopened.code);
    assert.notEqual(record.round_code, previous);
    assert.deepEqual(record.fix_tasks.filter(row => row.current_round).map(row => row.task_code), [current]);
    assert.equal((await move('fixing', { fixTaskCode: current, expectedRoundCode: previous })).error.code, 'defect_transition_invalid');
    assert.equal((await move('fixing', { fixTaskCode: current, expectedRoundCode: record.round_code })).ok, true);
    assert.equal((await move('retest', { expectedRoundCode: record.round_code })).ok, true);
    assert.equal((await move('closed', { expectedRoundCode: previous })).error.code, 'defect_transition_invalid');
    previous = record.round_code;
  }
  assert.equal((await move('closed', { expectedRoundCode: previous })).ok, true);
});

test('a queued retest decision is stale if the defect finishes another repair round during the wait', async () => {
  const ctx = await readyForRetest();
  const [result] = await queuedDefectWrites(ctx, ['closed'], async tx => {
    await readyForRetest({ ...ctx, db: tx, dc: createDefectUseCases(tx) });
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'defect_transition_invalid');
  assert.equal((await storedState(ctx)).status, 'retest');
});

test('a queued repair creation checks its round after the defect lock and leaves no draft, audit or receipt on conflict', async () => {
  const ctx = await readyForRetest();
  const { db, defect, users, feature, list } = ctx;
  const cmd = { defectCode: defect.code, principalCode: users.chen.code, featureCode: feature.code, title: 'New fix',
    source: 'defect-fix', profile: 'builder', acceptance: [{ id: 'AC-1', text: '登录成功' }],
    expectedRoundCode: null, idempotencyKey: 'fix:retest' };
  const state = async () => ({
    tasks: await db.select({ code: schema.tasks.code }).from(schema.tasks),
    created: await db.select({ code: schema.auditEvents.code }).from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.created')),
    receipts: await db.select({ key: schema.commandReceipts.key }).from(schema.commandReceipts),
  });
  const before = await state();
  const [stale] = await queuedDefectWrites(ctx, [peer => createProjectUseCases(peer).createTask(cmd)], async tx => {
    const reopened = await createDefectUseCases(tx).transitionDefect({
      defectCode: defect.code, principalCode: users.chen.code, to: 'triaged', expectedRoundCode: null,
    });
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
  });
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.error.code, 'defect_transition_invalid');
  assert.deepEqual(await state(), before);
  const { createTask } = createProjectUseCases(db);
  const current = { ...cmd, expectedRoundCode: (await list()).round_code };
  const created = await createTask(current);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal((await createTask(cmd)).error.code, 'idempotency_conflict');
  await ctx.setStatus(created.data.task_code, 'verified');
  assert.equal((await ctx.move('fixing', { fixTaskCode: created.data.task_code })).ok, true);
  assert.equal((await ctx.move('retest')).ok, true);
  assert.equal((await ctx.move('triaged')).ok, true);
  assert.deepEqual(await createTask(current), created);
  assert.equal((await createTask({ ...current, idempotencyKey: 'fix:stale' })).error.code, 'defect_transition_invalid');
  const after = await state();
  for (const key of Object.keys(before)) assert.equal(after[key].length, before[key].length + 1, key);
});

test('listing current and previous repairs preserves constant SQL count', async t => {
  const { db, move, users, repair } = await readyForRetest();
  assert.equal((await move('triaged')).ok, true);
  async function measure(expected) {
    let count = 0;
    const measured = drizzle(db.$client, { schema, logger: { logQuery(query) {
      if (!/^(begin|commit|rollback)\b/i.test(query)) count++;
    } } });
    const [row] = await createDefectUseCases(measured).listDefects({ principalCode: users.wang.code });
    assert.equal(row.fix_tasks.length, expected);
    assert.equal(row.fix_tasks.filter(task => task.current_round).length, expected - 1);
    return count;
  }
  const first = await measure(1);
  for (let i = 0; i < 12; i++) await repair('Fix ' + i);
  const more = await measure(13);
  t.diagnostic(`Defect list reads across one vs thirteen linked tasks: ${first} vs ${more}`);
  assert.equal(more, first);
  assert.ok(more <= 3);
});

test('failed audit insertion rolls back the defect transition', async () => {
  const ctx = await reportedDefect();
  await ctx.db.execute(sql`alter table audit_events add constraint test_reject_triage check (action <> 'defect.triaged')`);
  try {
    const result = await ctx.dc.transitionDefect({ defectCode: ctx.defect.code, principalCode: ctx.users.chen.code, to: 'triaged' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'internal_error');
    assert.deepEqual(await storedState(ctx), { status: 'reported', transitions: [] });
  } finally {
    await ctx.db.execute(sql`alter table audit_events drop constraint test_reject_triage`);
  }
});
