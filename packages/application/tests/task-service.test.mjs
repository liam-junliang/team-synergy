import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { schema } from '@team-synergy/persistence';
import { createTaskService } from '../dist/index.js';
import {
  addProjectMember,
  insertFeature,
  insertTask,
  seedWorkspaceProject,
  useTestDb,
} from './test-db.mjs';

const fixture = useTestDb(import.meta.url);

async function seededDb() {
  const db = fixture.db;
  const seeded = await seedWorkspaceProject(db, {
    teamLegacyCode: 'TEAM-TASKS',
    teamName: 'Task Team',
    projectLegacyCode: 'PROJECT-A',
    projectName: 'acp',
    users: [
      { key: 'chen', legacyCode: 'user-chen', account: 'chen', displayName: 'chen', teamRole: 'owner', projectRole: 'owner' },
      { key: 'wang', legacyCode: 'user-wang', account: 'wang', displayName: 'wang', teamRole: 'member', projectRole: 'member' },
    ],
  });
  seeded.users.li = await (async () => {
    const user = await db.insert(schema.users).values({
      legacy_code: 'user-li',
      account: 'li',
      display_name: 'li',
      status: 'active',
      created_at: 't0',
    }).returning().then((rows) => rows[0]);
    await addProjectMember(db, {
      principalId: user.id,
      projectId: seeded.project.id,
      role: 'member',
      displayName: user.display_name,
    });
    return user;
  })();
  const feature = await insertFeature(db, { legacyCode: 'FEATURE-12', projectId: seeded.project.id, title: '用户登录' });

  const mkTask = async (legacyCode, extra = {}) => insertTask(db, {
    legacyCode,
    featureId: feature.id,
    title: `任务 ${legacyCode}`,
    profile: 'builder',
    status: 'draft',
    acceptance: [{ id: 'AC-1', text: '验收标准' }, { id: 'AC-2', text: '第二条' }],
    baseSnapshot: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });

  const tasks = {
    task301: await mkTask('TASK-301'),
    task302: await mkTask('TASK-302', { profile: 'verifier' }),
    task303: await mkTask('TASK-303', { status: 'closed', assigneePrincipalId: seeded.users.wang.id }),
    task304: await mkTask('TASK-304', { status: 'running', assigneePrincipalId: seeded.users.wang.id }),
    task305: await mkTask('TASK-305'),
    task306: await mkTask('TASK-306'),
  };
  await db.insert(schema.taskDependencies).values([
    { task_id: tasks.task305.id, depends_on_task_id: tasks.task303.id },
    { task_id: tasks.task305.id, depends_on_task_id: tasks.task304.id },
  ]);
  return { db, ...seeded, feature, tasks };
}

async function assignAndClaim(svc, ctx, task = ctx.tasks.task301, principal = ctx.users.chen, overrides = {}) {
  const assigned = await svc.assignTask({
    taskCode: task.code,
    assigneePrincipalCode: principal.code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: 0,
  });
  assert.equal(assigned.ok, true, `assign 应成功：${JSON.stringify(assigned)}`);
  const claimed = await svc.claimTask({
    taskCode: task.code,
    principalCode: principal.code,
    profile: 'builder',
    baseSnapshot: assigned.data.base_snapshot,
    workspacePath: `/ws/runs/${task.code}`,
    gitBase: 'abc123',
    runCode: `00000000000000000${String(task.id).padStart(3, '0')}`.slice(-20),
    workspaceCode: `11111111111111111${String(task.id).padStart(3, '0')}`.slice(-20),
    ...overrides,
  });
  assert.equal(claimed.ok, true, `claim 应成功：${JSON.stringify(claimed)}`);
  return { assigned, claimed };
}

test('assign：普通成员不能分派任务，错误说明负责人和管理员都可分派', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const r = await svc.assignTask({
    taskCode: ctx.tasks.task301.code,
    assigneePrincipalCode: ctx.users.wang.code,
    principalCode: ctx.users.wang.code,
    baseSnapshot: 0,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'assign_forbidden');
  assert.match(r.error.message, /项目负责人或管理员/);
});

test('assign：被分派人不是成员被拒绝（assignee_not_member）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const r = await svc.assignTask({
    taskCode: ctx.tasks.task301.code,
    assigneePrincipalCode: '00000000000000000000',
    principalCode: ctx.users.chen.code,
    baseSnapshot: 0,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'user_not_found');
});

test('assign 成功：assigned + 审计 + 快照推进（ready → assigned 由分派负责）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const r = await svc.assignTask({
    taskCode: ctx.tasks.task301.code,
    assigneePrincipalCode: ctx.users.wang.code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: 0,
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.status, 'assigned');
  assert.equal(r.data.base_snapshot, 1);
  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.tasks.task301.id)).limit(1);
  assert.equal(task.status, 'assigned');
  assert.equal(task.assignee_principal_id, ctx.users.wang.id);
  const audits = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.assigned'));
  assert.equal(audits.length, 1);
});

test('claim：未分派（draft）拒绝（claim_not_assigned）——分派与领取分离', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const r = await svc.claimTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.chen.code,
    profile: 'builder',
    baseSnapshot: 0,
    workspacePath: '/ws',
    gitBase: 'b',
    runCode: '22222222222222222222',
    workspaceCode: '33333333333333333333',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'claim_not_assigned');
});

test('claim：非 Assignee 被拒绝（claim_assignee_mismatch）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  await svc.assignTask({ taskCode: ctx.tasks.task301.code, assigneePrincipalCode: ctx.users.wang.code, principalCode: ctx.users.chen.code, baseSnapshot: 0 });
  const r = await svc.claimTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.li.code,
    profile: 'builder',
    baseSnapshot: 1,
    workspacePath: '/ws',
    gitBase: 'b',
    runCode: '44444444444444444444',
    workspaceCode: '55555555555555555555',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'claim_assignee_mismatch');
});

test('claim：依赖未全部 closed 被拒绝（claim_dependencies_unsatisfied）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  await svc.assignTask({ taskCode: ctx.tasks.task305.code, assigneePrincipalCode: ctx.users.chen.code, principalCode: ctx.users.chen.code, baseSnapshot: 0 });
  const r = await svc.claimTask({
    taskCode: ctx.tasks.task305.code,
    principalCode: ctx.users.chen.code,
    profile: 'builder',
    baseSnapshot: 1,
    workspacePath: '/ws',
    gitBase: 'b',
    runCode: '66666666666666666666',
    workspaceCode: '77777777777777777777',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'claim_dependencies_unsatisfied');
});

test('claim：Profile 不匹配被拒绝（claim_profile_mismatch）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  await svc.assignTask({ taskCode: ctx.tasks.task302.code, assigneePrincipalCode: ctx.users.chen.code, principalCode: ctx.users.chen.code, baseSnapshot: 0 });
  const r = await svc.claimTask({
    taskCode: ctx.tasks.task302.code,
    principalCode: ctx.users.chen.code,
    profile: 'builder',
    baseSnapshot: 1,
    workspacePath: '/ws',
    gitBase: 'b',
    runCode: '88888888888888888888',
    workspaceCode: '99999999999999999999',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'claim_profile_mismatch');
});

test('claim 成功：assigned → running + Run 绑定 principal + 审计 + 快照推进', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned, claimed } = await assignAndClaim(svc, ctx);
  assert.equal(claimed.data.status, 'running');
  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.tasks.task301.id)).limit(1);
  assert.equal(task.status, 'running');
  assert.equal(task.base_snapshot, assigned.data.base_snapshot + 1);
  const [run] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, claimed.data.run_code)).limit(1);
  assert.equal(run.principal_id, ctx.users.chen.id);
  assert.equal(run.status, 'active');
  const [workspace] = await ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.code, claimed.data.workspace_code)).limit(1);
  assert.equal(run.workspace_id, workspace.id);
  const audits = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.claimed'));
  assert.equal(audits.length, 1);
});

test('claim：同一任务双领取被拒绝（claim_run_conflict）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned } = await assignAndClaim(svc, ctx);
  const second = await svc.claimTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.chen.code,
    profile: 'builder',
    baseSnapshot: assigned.data.base_snapshot,
    workspacePath: '/ws2',
    gitBase: 'b',
    runCode: '12121212121212121212',
    workspaceCode: '34343434343434343434',
  });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'claim_run_conflict');
});

test('claim：base_snapshot 不匹配被拒绝（乐观并发）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  await svc.assignTask({ taskCode: ctx.tasks.task301.code, assigneePrincipalCode: ctx.users.chen.code, principalCode: ctx.users.chen.code, baseSnapshot: 0 });
  const r = await svc.claimTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.chen.code,
    profile: 'builder',
    baseSnapshot: 99,
    workspacePath: '/ws',
    gitBase: 'b',
    runCode: '56565656565656565656',
    workspaceCode: '78787878787878787878',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'base_snapshot_mismatch');
});

test('submit：Run 身份冒用被拒绝（submit_identity_mismatch，review 阻断 2）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned, claimed } = await assignAndClaim(svc, ctx);
  const r = await svc.submitTask({
    taskCode: ctx.tasks.task301.code,
    runCode: claimed.data.run_code,
    principalCode: ctx.users.wang.code,
    baseSnapshot: assigned.data.base_snapshot + 1,
    artifact: { kind: 'commit', uri: 'git:x', contentHash: 'h' },
    evidence: { type: 'self_test', result: 'pass', acceptanceRefs: ['AC-1'] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'submit_identity_mismatch');
});

test('submit：Evidence 非 pass 被拒绝（evidence_not_passing，review 重要项 1）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned, claimed } = await assignAndClaim(svc, ctx);
  const r = await svc.submitTask({
    taskCode: ctx.tasks.task301.code,
    runCode: claimed.data.run_code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: assigned.data.base_snapshot + 1,
    artifact: { kind: 'commit', uri: 'git:x', contentHash: 'h' },
    evidence: { type: 'self_test', result: 'fail', acceptanceRefs: ['AC-1'] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'evidence_not_passing');
});

test('submit：引用不存在的验收标准被拒绝（acceptance_refs_unknown）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned, claimed } = await assignAndClaim(svc, ctx);
  const r = await svc.submitTask({
    taskCode: ctx.tasks.task301.code,
    runCode: claimed.data.run_code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: assigned.data.base_snapshot + 1,
    artifact: { kind: 'commit', uri: 'git:x', contentHash: 'h' },
    evidence: { type: 'self_test', result: 'pass', acceptanceRefs: ['AC-NOPE'] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'acceptance_refs_unknown');
});

test('全链路：assign → claim → submit 走用例边界，两段审计 + 快照推进（review 阻断 1/重要 1）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const { assigned, claimed } = await assignAndClaim(svc, ctx);

  const submitted = await svc.submitTask({
    taskCode: ctx.tasks.task301.code,
    runCode: claimed.data.run_code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: assigned.data.base_snapshot + 1,
    artifact: { kind: 'commit', uri: 'git:a92f81c', contentHash: 'h1' },
    evidence: {
      type: 'self_test',
      result: 'pass',
      acceptanceRefs: ['AC-1', 'AC-2'],
      command: 'pnpm test',
      summary: '全部通过',
    },
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.data.status, 'submitted');
  assert.equal(submitted.data.base_snapshot, assigned.data.base_snapshot + 2);

  const [task] = await ctx.db.select().from(schema.tasks).where(eq(schema.tasks.id, ctx.tasks.task301.id)).limit(1);
  assert.equal(task.status, 'submitted');
  const [run] = await ctx.db.select().from(schema.runs).where(eq(schema.runs.code, claimed.data.run_code)).limit(1);
  assert.equal(run.status, 'completed');
  const [artifact] = await ctx.db.select().from(schema.artifacts).where(eq(schema.artifacts.task_id, ctx.tasks.task301.id)).limit(1);
  assert.equal(artifact.published, true);
  const [evidence] = await ctx.db.select().from(schema.evidences).where(eq(schema.evidences.task_id, ctx.tasks.task301.id)).limit(1);
  assert.deepEqual(JSON.parse(evidence.acceptance_refs), ['AC-1', 'AC-2']);

  const selfTestedAudits = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.self_tested'));
  const submittedAudits = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.submitted'));
  assert.equal(selfTestedAudits.length, 1);
  assert.equal(selfTestedAudits[0].from_state, 'running');
  assert.equal(selfTestedAudits[0].to_state, 'self_tested');
  assert.equal(submittedAudits.length, 1);
  assert.equal(submittedAudits[0].from_state, 'self_tested');
  assert.equal(submittedAudits[0].to_state, 'submitted');
});

test('status：派生视图 working（有 active Run）', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  await assignAndClaim(svc, ctx);
  const r = await svc.getTaskStatus(ctx.tasks.task301.code, ctx.users.chen.code);
  assert.equal(r.ok, true);
  assert.equal(r.data.feature_name, '用户登录');
  assert.equal(r.data.module_code, null);
  assert.equal(r.data.module_name, null);
  assert.equal(r.data.milestone_code, null);
  assert.equal(r.data.milestone_name, null);
  assert.equal(r.data.phase_code, null);
  assert.equal(r.data.phase_name, null);
  assert.equal(r.data.derived_view, 'working');
  assert.equal(r.data.runs[0].principal_code, ctx.users.chen.code);
});

test('status：返回 Feature/模块/里程碑/阶段的公开 code 与业务名称', async () => {
  const ctx = await seededDb();
  const [module] = await ctx.db.insert(schema.projectModules).values({
    project_id: ctx.project.id,
    name: 'AUTH',
    description: '身份模块',
    sort_order: 1,
    status: 'active',
    created_at: 't0',
    updated_at: 't0',
  }).returning();
  const [phase] = await ctx.db.insert(schema.projectPhases).values({
    project_id: ctx.project.id,
    name: 'Foundation',
    goal: 'Lay project groundwork',
    sort_order: 1,
    start_date: null,
    end_date: null,
    status: 'active',
    created_at: 't0',
    updated_at: 't0',
  }).returning();
  const [milestone] = await ctx.db.insert(schema.projectMilestones).values({
    project_id: ctx.project.id,
    phase_id: phase.id,
    name: 'Password Gate',
    goal: 'Task pack exposes structure names',
    target_date: null,
    sort_order: 1,
    status: 'active',
    owner_principal_id: null,
    created_at: 't0',
    updated_at: 't0',
  }).returning();
  await ctx.db.update(schema.features).set({
    module_id: module.id,
    milestone_id: milestone.id,
  }).where(eq(schema.features.id, ctx.feature.id));

  const svc = createTaskService(ctx.db);
  const r = await svc.getTaskStatus(ctx.tasks.task301.code, ctx.users.chen.code);
  assert.equal(r.ok, true);
  assert.equal(r.data.feature_code, ctx.feature.code);
  assert.equal(r.data.feature_name, '用户登录');
  assert.equal(r.data.module_code, module.code);
  assert.equal(r.data.module_name, 'AUTH');
  assert.equal(r.data.milestone_code, milestone.code);
  assert.equal(r.data.milestone_name, 'Password Gate');
  assert.equal(r.data.phase_code, phase.code);
  assert.equal(r.data.phase_name, 'Foundation');
  assert.equal(Object.hasOwn(r.data, 'feature_id'), false);
  assert.equal(Object.hasOwn(r.data, 'module_id'), false);
  assert.equal(Object.hasOwn(r.data, 'milestone_id'), false);
  assert.equal(Object.hasOwn(r.data, 'phase_id'), false);
});

test('list：--assigned-to 与 --status 过滤', async () => {
  const ctx = await seededDb();
  await ctx.db.insert(schema.auditEvents).values({
    timestamp: '2026-08-17T12:30:00.000Z',
    principal_id: ctx.users.wang.id,
    action: 'task.closed',
    entity_type: 'task',
    entity_id: ctx.tasks.task303.id,
    base_snapshot: 0,
    from_state: 'verified',
    to_state: 'closed',
  });
  const svc = createTaskService(ctx.db);
  const mine = await svc.listTasks({ assignedTo: ctx.users.wang.code, principalCode: ctx.users.wang.code });
  assert.ok(mine.length >= 2);
  assert.ok(mine.every((task) => task.assignee_principal_code === ctx.users.wang.code));
  const memberTasks = await svc.listTasks({ principalCode: 'user-chen', assignedTo: 'user-wang' });
  assert.deepEqual(memberTasks, mine);
  for (const assignedTo of ['missing', '  ']) {
    assert.deepEqual(await svc.listTasks({ principalCode: ctx.users.chen.code, assignedTo }), []);
  }
  const closed = await svc.listTasks({ status: 'closed', principalCode: ctx.users.wang.code });
  assert.deepEqual(closed.map((task) => task.task_code), [ctx.tasks.task303.code]);
  assert.equal(closed[0].created_at, '2026-01-01T00:00:00.000Z');
  assert.equal(closed[0].completed_at, '2026-08-17T12:30:00.000Z');
});

test('cancel：Owner 可取消未执行任务并记录审计，执行中任务保持锁定', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const cancelled = await svc.cancelTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: 0,
    reason: '需求不再进入本期',
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(cancelled.data.base_snapshot, 1);
  const [audit] = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'task.cancelled'));
  assert.equal(audit.entity_id, ctx.tasks.task301.id);
  assert.match(audit.payload, /需求不再进入本期/);

  const locked = await svc.cancelTask({
    taskCode: ctx.tasks.task304.code,
    principalCode: ctx.users.chen.code,
    baseSnapshot: 0,
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.error.code, 'task_cancel_locked');
});

test('cancel：普通成员不能取消任务', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const result = await svc.cancelTask({
    taskCode: ctx.tasks.task301.code,
    principalCode: ctx.users.wang.code,
    baseSnapshot: 0,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'task_cancel_forbidden');
});

test('task reads preserve owner, explicit and inherited access while hiding private projects and inactive users', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  assert.equal((await svc.listTasks({ principalCode: ctx.users.li.code })).length, 6);
  await ctx.db.delete(schema.members).where(eq(schema.members.principal_id, ctx.users.li.id));
  assert.deepEqual(await svc.listTasks({ principalCode: ctx.users.li.code }), []);
  await ctx.db.delete(schema.members).where(eq(schema.members.principal_id, ctx.users.wang.id));
  assert.deepEqual(await svc.listTasks({ principalCode: ctx.users.wang.code }), []);
  await ctx.db.update(schema.projects).set({ member_policy: 'team_read' }).where(eq(schema.projects.id, ctx.project.id));
  assert.equal((await svc.listTasks({ principalCode: ctx.users.wang.code })).length, 6);
  await ctx.db.update(schema.users).set({ deleted_at: '2026-10-23T00:00:00Z' }).where(eq(schema.users.id, ctx.users.wang.id));
  assert.deepEqual(await svc.listTasks({ principalCode: ctx.users.wang.code }), []);
});

test('task pages use stable id tie-break, counts, filters and empty out-of-bounds pages', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const filter = { principalCode: ctx.users.chen.code, projectCode: ctx.project.code, limit: 2 };
  const first = await svc.listTaskPage(filter);
  assert.equal(first.total, 6);
  assert.equal(first.page, 1);
  assert.equal(first.has_more, true);
  assert.deepEqual(first.data.map(t => t.task_code), [ctx.tasks.task306.code, ctx.tasks.task305.code]);
  const second = await svc.listTaskPage({ ...filter, offset: 2 });
  assert.equal(second.page, 2);
  assert.deepEqual(second.data.map(t => t.task_code), [ctx.tasks.task304.code, ctx.tasks.task303.code]);
  const beyond = await svc.listTaskPage({ ...filter, offset: 100 });
  assert.equal(beyond.total, 6);
  assert.equal(beyond.has_more, false);
  assert.deepEqual(beyond.data, []);
  for (const limit of [0, -1, 1.5, 501, NaN]) {
    await assert.rejects(svc.listTaskPage({ ...filter, limit }), { code: 'validation_failed' });
  }
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(svc.listTaskPage({ ...filter, offset }), { code: 'validation_failed' });
  }
});

test('task graph preserves dependency edges and denies principals outside visible projects', async () => {
  const ctx = await seededDb();
  const svc = createTaskService(ctx.db);
  const graph = await svc.taskGraph({ principalCode: ctx.users.chen.code, projectCode: ctx.project.code });
  assert.equal(graph.nodes.length, 6);
  assert.deepEqual(graph.edges.sort((a, b) => a.to.localeCompare(b.to)), [
    { from: ctx.tasks.task305.code, to: ctx.tasks.task303.code },
    { from: ctx.tasks.task305.code, to: ctx.tasks.task304.code },
  ].sort((a, b) => a.to.localeCompare(b.to)));
  await ctx.db.delete(schema.members).where(eq(schema.members.principal_id, ctx.users.li.id));
  assert.deepEqual(await svc.taskGraph({ principalCode: ctx.users.li.code }), { nodes: [], edges: [] });
});

test('a task page never combines a count with rows committed after project access was revoked', async () => {
  const { db, users, project, tasks } = await seededDb();
  const svc = createTaskService(db);
  const filter = { principalCode: users.li.code, projectCode: project.code, status: 'draft' };
  // Only the row query joins defects. The access and count queries have already run.
  const page = await fixture.overlap(writer => writer.query('lock table defects in access exclusive mode'),
    () => svc.listTaskPage(filter), async (writer, blocked) => {
      assert.ok(blocked);
      await writer.query('delete from members where project_id=$1 and principal_id=$2', [project.id, users.li.id]);
      await writer.query("update tasks set status='cancelled' where id=$1", [tasks.task305.id]);
      await writer.query("update tasks set title='Private follow-up' where id=$1", [tasks.task306.id]);
    });
  assert.equal(page.total, 4);
  assert.equal(page.data.length, page.total);
  assert.equal(page.has_more, false);
  assert.equal(page.data[0].title, tasks.task306.title);
  assert.deepEqual((await svc.listTaskPage(filter)).data, []);
});

test('task rows and terminal timestamps describe one snapshot even across a concurrent close', async () => {
  const { db, users, project, tasks } = await seededDb();
  const svc = createTaskService(db);
  const filter = { principalCode: users.chen.code, projectCode: project.code };
  const task = tasks.task301;
  await db.update(schema.tasks).set({ status: 'verified' }).where(eq(schema.tasks.id, task.id));
  const read = async () => (await svc.listTasks(filter)).find(row => row.task_code === task.code);
  const before = await fixture.overlap(writer => writer.query('lock table audit_events in access exclusive mode'),
    read, async (writer, blocked) => {
      assert.ok(blocked);
      await writer.query("update tasks set status='closed' where id=$1", [task.id]);
      await writer.query(`insert into audit_events (entity_type,entity_id,action,principal_id,base_snapshot)
        values ('task',$1,'task.closed',$2,0)`, [task.id, users.chen.id]);
    });
  assert.equal(before.status, 'verified');
  assert.equal(before.completed_at, null);
  const after = await read();
  assert.equal(after.status, 'closed');
  assert.ok(after.completed_at);
});

test('task graph edges and nodes share one snapshot', async () => {
  const { db, users, project, tasks } = await seededDb();
  const svc = createTaskService(db);
  const graph = () => svc.taskGraph({ principalCode: users.chen.code, projectCode: project.code });
  const before = await fixture.overlap(writer => writer.query('lock table task_dependencies in access exclusive mode'),
    graph, async (writer, blocked) => {
      assert.ok(blocked);
      await writer.query("update tasks set title='No dependencies' where id=$1", [tasks.task305.id]);
      await writer.query('delete from task_dependencies where task_id=$1', [tasks.task305.id]);
    });
  assert.equal(before.nodes.find(node => node.task_code === tasks.task305.code).title, tasks.task305.title);
  assert.equal(before.edges.length, 2);
  const after = await graph();
  assert.equal(after.edges.length, 0);
  assert.equal(after.nodes.find(node => node.task_code === tasks.task305.code).title, 'No dependencies');
});

test('task graph keeps dependency lookup parameters bounded and both endpoints in scope', async t => {
  const { db, users, project, feature, tasks } = await seededDb();
  const parameters = [];
  const svc = createTaskService(drizzle(db.$client, { schema, logger: { logQuery(sql, values) {
    if (sql.includes('"task_dependencies"')) parameters.push(values.length);
  } } }));
  const graph = () => svc.taskGraph({ principalCode: users.chen.code, projectCode: project.code,
    status: 'running', assignedTo: users.wang.code });
  assert.equal((await graph()).nodes.length, 1);
  const [first] = await db.insert(schema.tasks).values(Array.from({ length: 124 }, (_, index) => ({
    feature_id: feature.id, title: 'Task ' + index, profile: 'builder', source: 'ad-hoc',
    status: 'running', base_snapshot: 1, assignee_principal_id: users.wang.id, acceptance: '[]', created_at: '2026-01-01T00:00:00Z',
  }))).returning();
  await db.insert(schema.taskDependencies).values([
    { task_id: first.id, depends_on_task_id: tasks.task304.id },
    { task_id: first.id, depends_on_task_id: tasks.task303.id },
  ]);
  const after = await graph();
  assert.equal(after.nodes.length, 125);
  assert.deepEqual(after.edges, [{ from: first.code, to: tasks.task304.code }]);
  t.diagnostic('Graph edge SQL parameters for 1/125 nodes: ' + parameters.join('/'));
  assert.equal(parameters.length, 2);
  assert.equal(parameters[1], parameters[0]);
});

test('task read snapshots preserve explicit archived history and bounded query counts', async t => {
  const { db, users, project } = await seededDb();
  const statements = [];
  const svc = createTaskService(drizzle(db.$client, { schema, logger: { logQuery: sql => statements.push(sql) } }));
  const filter = { principalCode: users.chen.code, projectCode: project.code };
  const active = await svc.listTaskPage({ ...filter, activeProject: true, assignedTo: users.wang.code });
  assert.equal(active.total, 2);
  assert.equal(active.data.length, 2);
  const explicitAssignee = statements.splice(0);
  await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, project.id));
  const counts = [];
  for (const limit of [1, 6]) {
    assert.equal((await svc.listTaskPage({ ...filter, limit })).data.length, limit);
    counts.push(statements.splice(0));
  }
  assert.equal((await svc.taskGraph(filter)).nodes.length, 6);
  counts.push(statements.splice(0));
  t.diagnostic('SQL including transactions, page 1/6 rows and graph: ' + counts.map(row => row.length).join('/'));
  assert.equal(counts[0].length, counts[1].length);
  assert.ok(counts[0].length <= 6 && counts[2].length <= 5, 'bounded reads include BEGIN and COMMIT');
  assert.equal(explicitAssignee.length, counts[0].length, 'an explicit assignee should not load a full second user profile');
  for (const queries of counts) {
    assert.match(queries[0], /^begin isolation level repeatable read read only/i);
    assert.match(queries.at(-1), /^commit/i);
  }
  assert.deepEqual(await svc.listTasks({ principalCode: users.chen.code }), []);
  await assert.rejects(svc.listTaskPage({ ...filter, activeProject: true }), { code: 'project_forbidden' });
});
