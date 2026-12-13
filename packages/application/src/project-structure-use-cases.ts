import { writeProjectModule } from './intake-entity-writers.js';
import { reorderProjectItems } from './project-order.js';
import { lockAggregate } from './aggregate-lock.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { assertProjectAccess, effectiveProjectMember, isProjectManager, type AccessDb } from './project-access.js';
import { accessibleProjects, membershipAccess } from './project-membership.js';
import { and, asc, count, countDistinct, eq, gt, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import { fail, insertAudit, now } from './task-service.js';
import {
  codeCondition,
  createPublicCode,
  findProjectMilestoneByCode,
  findProjectModuleByCode,
  findProjectPhaseByCode,
  findUserByCode,
} from './public-code.js';
import { assertScheduleOrder, normalizeScheduleDate } from './schedule.js';

export const MODULE_STATUSES = ['active', 'archived'] as const;
export type ModuleStatus = (typeof MODULE_STATUSES)[number];
export const PHASE_STATUSES = ['planned', 'active', 'completed', 'archived'] as const;
export type PhaseStatus = (typeof PHASE_STATUSES)[number];
export const MILESTONE_STATUSES = ['planned', 'active', 'at_risk', 'completed', 'cancelled'] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

type ModuleRow = typeof schema.projectModules.$inferSelect;
type PhaseRow = typeof schema.projectPhases.$inferSelect;

function toModuleSummary(module: ModuleRow, projectCode: string) {
  return {
    module_code: module.code,
    project_code: projectCode,
    name: module.name,
    description: module.description,
    sort_order: module.sort_order,
    status: module.status,
    created_at: module.created_at,
    updated_at: module.updated_at,
  };
}

function toPhaseSummary(phase: PhaseRow, projectCode: string) {
  return {
    phase_code: phase.code,
    project_code: projectCode,
    name: phase.name,
    goal: phase.goal,
    sort_order: phase.sort_order,
    start_date: phase.start_date,
    end_date: phase.end_date,
    status: phase.status,
    created_at: phase.created_at,
    updated_at: phase.updated_at,
  };
}

type ProjectIdentity = Pick<typeof schema.projects.$inferSelect, 'id' | 'code'>;

function milestoneSummaries(db: AccessDb, project: ProjectIdentity, milestoneId?: bigint) {
  const { projectMilestones: milestones, projectPhases: phases, users, features, tasks } = schema;
  // A feature with multiple tasks contributes once; a feature without tasks still counts.
  return db.select({
    milestone_code: milestones.code,
    project_code: sql<string>`${project.code}::text`,
    phase_code: sql<string>`coalesce(${phases.code}, '')`,
    phase_name: sql<string>`coalesce(${phases.name}, '')`,
    name: milestones.name,
    goal: milestones.goal,
    start_date: milestones.start_date,
    target_date: milestones.target_date,
    sort_order: milestones.sort_order,
    status: milestones.status,
    owner_principal_code: users.code,
    owner_display_name: users.display_name,
    created_at: milestones.created_at,
    updated_at: milestones.updated_at,
    feature_count: countDistinct(features.id),
    delivered_feature_count: sql<number>`count(distinct ${features.id}) filter (where ${features.status} = 'delivered')`.mapWith(Number),
    task_total: count(tasks.id),
    closed_task_count: sql<number>`count(${tasks.id}) filter (where ${tasks.status} = 'closed')`.mapWith(Number),
  }).from(milestones)
    .leftJoin(phases, and(eq(phases.project_id, milestones.project_id), eq(phases.id, milestones.phase_id)))
    .leftJoin(users, eq(users.id, milestones.owner_principal_id))
    .leftJoin(features, and(eq(features.project_id, milestones.project_id), eq(features.milestone_id, milestones.id)))
    .leftJoin(tasks, eq(tasks.feature_id, features.id))
    .where(and(eq(milestones.project_id, project.id), milestoneId === undefined ? undefined : eq(milestones.id, milestoneId)))
    .groupBy(milestones.id, phases.id, users.id)
    .orderBy(asc(milestones.sort_order), asc(milestones.id));
}

async function savedMilestone(tx: AccessDb, project: ProjectIdentity, milestoneId: bigint) {
  const [data] = await milestoneSummaries(tx, project, milestoneId);
  if (!data) throw new DomainError('internal_error', '无法读取已保存的里程碑');
  return { ok: true as const, data };
}

async function mustAccessProject(db: AccessDb, projectCode: string, principalCode: string) {
  const { projects, users } = schema;
  const requested = codeCondition(projects, projectCode);
  const identity = codeCondition(users, principalCode);
  const forbidden = () => new DomainError('project_forbidden', '项目不存在或当前用户无权访问', { project_code: projectCode });
  if (!requested || !identity) throw forbidden();
  const access = accessibleProjects(db, identity);
  const [row] = await db.select({
    project: { id: projects.id, code: projects.code },
    actorId: access.actorId, ownerId: access.ownerId, policy: access.policy,
    explicitRole: access.explicitRole, teamMemberId: access.teamMemberId,
  }).from(projects).innerJoin(access, eq(access.projectId, projects.id)).where(requested).limit(1);
  if (!row) throw forbidden();
  return { project: row.project, principal: { id: row.actorId }, membership: membershipAccess(row) };
}

async function mustAccessProjectOwnerByEntity(
  db: Db,
  entity:
    | { project_id: bigint }
    | undefined,
  principalCode: string,
  errorCode: string,
  errorMessage: string,
) {
  if (!entity) throw new DomainError(errorCode, errorMessage);
  const [project, principal] = await Promise.all([
    db.select().from(schema.projects).where(eq(schema.projects.id, entity.project_id)).limit(1).then((rows) => rows[0]),
    findUserByCode(db, principalCode),
  ]);
  if (!project || !principal || principal.status !== 'active') {
    throw new DomainError('project_forbidden', '项目不存在或当前用户无权访问', { project_id: String(entity.project_id) });
  }
  const membership = await effectiveProjectMember(db, project.id, principal.id);
  if (!membership || !isProjectManager(membership.role)) {
    throw new DomainError('project_forbidden', '只有项目负责人或管理员可以修改项目结构', { principal_code: principal.code });
  }
  await assertProjectAccess(db, project.id, principal.id, 'manage');
  return { project, principal, membership };
}

type PlanScope = { project: { id: bigint }; principal: { id: bigint } };

async function lockPlanWrite(tx: AccessDb, scope: PlanScope, ownerCode?: string | null) {
  const owner = ownerCode ? await findUserByCode(tx, ownerCode) : undefined;
  if (ownerCode && !owner) throw new DomainError('milestone_owner_invalid', '里程碑负责人必须是项目成员');
  await lockAggregate(tx, 'project', scope.project.id, true);
  await lockProjectWriteRows(tx, scope.project.id, scope.principal.id, owner?.id);
  return owner;
}

async function authorizeMilestone(
  tx: AccessDb, scope: PlanScope, phaseKey: string | bigint, owner?: typeof schema.users.$inferSelect,
) {
  const { projectPhases } = schema;
  const [phase] = await tx.select().from(projectPhases).where(and(
    eq(projectPhases.project_id, scope.project.id),
    typeof phaseKey === 'string' ? eq(projectPhases.code, phaseKey.trim()) : eq(projectPhases.id, phaseKey),
  )).for('share');
  await assertProjectAccess(tx, scope.project.id, scope.principal.id, 'manage');
  if (!phase) throw new DomainError('phase_not_found', '请选择当前项目中已有的阶段。');
  if (owner) {
    const membership = await effectiveProjectMember(tx, scope.project.id, owner.id);
    if (!membership || membership.role === 'viewer') {
      throw new DomainError('milestone_owner_invalid', '里程碑负责人必须是项目成员');
    }
  }
  return phase;
}

export function createProjectStructureUseCases(db: Db) {
  async function listModules(cmd: { projectCode: string; principalCode: string }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      const rows = await db.select().from(schema.projectModules)
        .where(eq(schema.projectModules.project_id, access.project.id))
        .orderBy(asc(schema.projectModules.sort_order), asc(schema.projectModules.id));
      return { ok: true as const, data: rows.map((row) => toModuleSummary(row, access.project.code)) };
    } catch (error) {
      return fail(error);
    }
  }

  async function createModule(cmd: {
    projectCode: string;
    principalCode: string;
    name: string;
    description?: string;
    sortOrder?: number;
    status?: ModuleStatus;
  }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      await assertProjectAccess(db, access.project.id, access.principal.id, 'manage');
      if (!isProjectManager(access.membership.role)) {
        return fail(new DomainError('project_forbidden', '只有项目负责人或管理员可以创建功能模块'));
      }
      const name = cmd.name.trim();
      if (!name) return fail(new DomainError('module_name_required', '功能模块名称不能为空'));
      return await db.transaction(async tx => {
        await lockPlanWrite(tx, access);
        // Serialize only appends within this project while the shared writer assigns max(sort_order) + 1.
        if (cmd.sortOrder === undefined) await lockAggregate(tx, 'module_order', access.project.id);
        const module = await writeProjectModule(tx, {
          projectId: access.project.id, projectCode: access.project.code, principalId: access.principal.id,
        }, { name, description: cmd.description, sortOrder: cmd.sortOrder, status: cmd.status });
        return { ok: true as const, data: toModuleSummary(module, access.project.code) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function reorderModules(cmd: { projectCode: string; principalCode: string; moduleCodes: string[] }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      if (!isProjectManager(access.membership.role)) {
        return fail(new DomainError('project_forbidden', '只有项目负责人或管理员可以调整功能模块顺序'));
      }
      await reorderProjectItems(db, access.project.id, access.principal.id, 'module', cmd.moduleCodes);
      return { ok: true as const, data: { module_codes: cmd.moduleCodes } };
    } catch (error) {
      return fail(error);
    }
  }

  async function updateModule(cmd: {
    moduleCode: string;
    principalCode: string;
    name?: string;
    description?: string | null;
    sortOrder?: number;
    status?: ModuleStatus;
  }) {
    try {
      const initial = await findProjectModuleByCode(db, cmd.moduleCode);
      const access = await mustAccessProjectOwnerByEntity(db, initial, cmd.principalCode, 'module_not_found', `功能模块不存在：${cmd.moduleCode}`);
      if (!initial) return fail(new DomainError('module_not_found', `功能模块不存在：${cmd.moduleCode}`));
      return await db.transaction(async tx => {
        await lockPlanWrite(tx, access);
        const { projectModules, features } = schema;
        const target = and(eq(projectModules.id, initial.id), eq(projectModules.project_id, access.project.id));
        const [module] = await tx.select({ id: projectModules.id, status: projectModules.status })
          .from(projectModules).where(target).for('update');
        if (!module) throw new DomainError('project_forbidden', '功能模块已不属于当前项目，请刷新后重试。');
        await assertProjectAccess(tx, access.project.id, access.principal.id, 'manage');
        const name = cmd.name?.trim();
        if (name === '') throw new DomainError('module_name_required', '功能模块名称不能为空');
        if (cmd.status === 'archived' && module.status !== 'archived') {
          // Feature writers share-lock the module. Locking features here would invert their lock order.
          const [blockingFeature] = await tx.select({ id: features.id }).from(features).where(and(
            eq(features.project_id, access.project.id), eq(features.module_id, module.id), ne(features.status, 'archived'),
          )).limit(1);
          if (blockingFeature) {
            throw new DomainError('module_has_active_features', '模块仍有关联的未归档功能，请先归档这些功能或将其移出模块。');
          }
        }
        const changedAt = now();
        const [updated] = await tx.update(projectModules).set({
          name,
          description: cmd.description === undefined ? undefined : (cmd.description?.trim() || null),
          sort_order: cmd.sortOrder,
          status: cmd.status,
          updated_at: changedAt,
        }).where(target).returning();
        if (!updated) throw new DomainError('internal_error', '功能模块更新失败');
        const audit = {
          entity_type: 'project_module',
          entity_id: module.id,
          principal_id: access.principal.id,
          base_snapshot: 0,
          action: 'project_module.updated',
          payload: { name: updated.name, status: updated.status },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return { ok: true as const, data: toModuleSummary(updated, access.project.code) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function listPhases(cmd: { projectCode: string; principalCode: string }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      const rows = await db.select().from(schema.projectPhases)
        .where(eq(schema.projectPhases.project_id, access.project.id))
        .orderBy(asc(schema.projectPhases.sort_order), asc(schema.projectPhases.id));
      return { ok: true as const, data: rows.map((row) => toPhaseSummary(row, access.project.code)) };
    } catch (error) {
      return fail(error);
    }
  }

  async function createPhase(cmd: {
    projectCode: string;
    principalCode: string;
    name: string;
    goal?: string;
    sortOrder?: number;
    startDate?: string | null;
    endDate?: string | null;
    status?: PhaseStatus;
  }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      if (!isProjectManager(access.membership.role)) {
        return fail(new DomainError('project_forbidden', '只有项目负责人或管理员可以创建阶段'));
      }
      const name = cmd.name.trim();
      if (!name) return fail(new DomainError('phase_name_required', '阶段名称不能为空'));
      const startDate = normalizeScheduleDate(cmd.startDate, 'start_date');
      const endDate = normalizeScheduleDate(cmd.endDate, 'end_date');
      assertScheduleOrder(startDate, endDate, 'phase');
      return await db.transaction(async tx => {
        await lockPlanWrite(tx, access);
        await assertProjectAccess(tx, access.project.id, access.principal.id, 'manage');
        const changedAt = now();
        const [phase] = await tx.insert(schema.projectPhases).values({
          code: createPublicCode(),
          project_id: access.project.id,
          name,
          goal: cmd.goal?.trim() || null,
          sort_order: cmd.sortOrder ?? 0,
          start_date: startDate,
          end_date: endDate,
          status: cmd.status ?? 'planned',
          created_at: changedAt,
          updated_at: changedAt,
        }).returning();
        if (!phase) throw new DomainError('internal_error', '阶段创建失败');
        const audit = {
          entity_type: 'project_phase',
          entity_id: phase.id,
          principal_id: access.principal.id,
          base_snapshot: 0,
          action: 'project_phase.created',
          payload: { project_code: access.project.code, name },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return { ok: true as const, data: toPhaseSummary(phase, access.project.code) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function updatePhase(cmd: {
    phaseCode: string;
    principalCode: string;
    name?: string;
    goal?: string | null;
    sortOrder?: number;
    startDate?: string | null;
    endDate?: string | null;
    status?: PhaseStatus;
  }) {
    try {
      const initial = await findProjectPhaseByCode(db, cmd.phaseCode);
      const access = await mustAccessProjectOwnerByEntity(db, initial, cmd.principalCode, 'phase_not_found', `阶段不存在：${cmd.phaseCode}`);
      if (!initial) return fail(new DomainError('phase_not_found', `阶段不存在：${cmd.phaseCode}`));
      return await db.transaction(async tx => {
        await lockPlanWrite(tx, access);
        const [phase] = await tx.select().from(schema.projectPhases).where(and(
          eq(schema.projectPhases.id, initial.id), eq(schema.projectPhases.project_id, access.project.id),
        )).for('update');
        if (!phase) throw new DomainError('project_forbidden', '阶段已不属于当前项目，请刷新后重试。');
        await assertProjectAccess(tx, access.project.id, access.principal.id, 'manage');
        const nextName = cmd.name === undefined ? phase.name : cmd.name.trim();
        if (!nextName) throw new DomainError('phase_name_required', '阶段名称不能为空');
        const startDate = cmd.startDate === undefined ? phase.start_date : normalizeScheduleDate(cmd.startDate, 'start_date');
        const endDate = cmd.endDate === undefined ? phase.end_date : normalizeScheduleDate(cmd.endDate, 'end_date');
        assertScheduleOrder(startDate, endDate, 'phase');
        const changedAt = now();
        const [updated] = await tx.update(schema.projectPhases).set({
          name: nextName,
          goal: cmd.goal === undefined ? phase.goal : (cmd.goal?.trim() || null),
          sort_order: cmd.sortOrder ?? phase.sort_order,
          start_date: startDate,
          end_date: endDate,
          status: cmd.status ?? phase.status,
          updated_at: changedAt,
        }).where(eq(schema.projectPhases.id, phase.id)).returning();
        if (!updated) throw new DomainError('internal_error', '阶段更新失败');
        const audit = {
          entity_type: 'project_phase',
          entity_id: phase.id,
          principal_id: access.principal.id,
          base_snapshot: 0,
          action: 'project_phase.updated',
          payload: { name: updated.name, status: updated.status },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return { ok: true as const, data: toPhaseSummary(updated, access.project.code) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function listMilestones(cmd: { projectCode: string; principalCode: string }) {
    try {
      return await db.transaction(async tx => {
        const { project } = await mustAccessProject(tx, cmd.projectCode, cmd.principalCode);
        return { ok: true as const, data: await milestoneSummaries(tx, project) };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } catch (error) {
      return fail(error);
    }
  }

  async function createMilestone(cmd: {
    projectCode: string;
    principalCode: string;
    phaseCode: string;
    name: string;
    goal?: string;
    startDate?: string | null;
    targetDate?: string | null;
    sortOrder?: number;
    status?: MilestoneStatus;
    ownerPrincipalCode?: string | null;
  }) {
    try {
      const access = await mustAccessProject(db, cmd.projectCode, cmd.principalCode);
      if (!isProjectManager(access.membership.role)) {
        return fail(new DomainError('project_forbidden', '只有项目负责人或管理员可以创建里程碑'));
      }
      const name = cmd.name.trim();
      if (!name) return fail(new DomainError('milestone_name_required', '里程碑名称不能为空'));
      const startDate = normalizeScheduleDate(cmd.startDate, 'start_date');
      const targetDate = normalizeScheduleDate(cmd.targetDate, 'target_date');
      // docs/30 P2-2：新建里程碑不允许直接以 completed 起步——
      // 完成必须来自交付事实（updateMilestone 的门槛校验），不能凭空创建。
      if (cmd.status === 'completed') {
        return fail(new DomainError('milestone_completion_blocked', '请先创建里程碑，关联并交付功能后再将它标为已完成。'));
      }
      assertScheduleOrder(startDate, targetDate, 'milestone');
      return await db.transaction(async tx => {
        const owner = await lockPlanWrite(tx, access, cmd.ownerPrincipalCode);
        const phase = await authorizeMilestone(tx, access, cmd.phaseCode, owner);
        const changedAt = now();
        const [milestone] = await tx.insert(schema.projectMilestones).values({
          code: createPublicCode(),
          project_id: access.project.id,
          phase_id: phase.id,
          name,
          goal: cmd.goal?.trim() || null,
          start_date: startDate,
          target_date: targetDate,
          sort_order: cmd.sortOrder ?? 0,
          status: cmd.status ?? 'planned',
          owner_principal_id: owner?.id ?? null,
          created_at: changedAt,
          updated_at: changedAt,
        }).returning();
        if (!milestone) throw new DomainError('internal_error', '里程碑创建失败');
        const audit = {
          entity_type: 'project_milestone',
          entity_id: milestone.id,
          principal_id: access.principal.id,
          base_snapshot: 0,
          action: 'project_milestone.created',
          payload: { project_code: access.project.code, phase_code: phase.code, name },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return savedMilestone(tx, access.project, milestone.id);
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function updateMilestone(cmd: {
    milestoneCode: string;
    principalCode: string;
    phaseCode?: string;
    name?: string;
    goal?: string | null;
    startDate?: string | null;
    targetDate?: string | null;
    sortOrder?: number;
    status?: MilestoneStatus;
    ownerPrincipalCode?: string | null;
  }) {
    try {
      const initial = await findProjectMilestoneByCode(db, cmd.milestoneCode);
      const access = await mustAccessProjectOwnerByEntity(db, initial, cmd.principalCode, 'milestone_not_found', `里程碑不存在：${cmd.milestoneCode}`);
      if (!initial) return fail(new DomainError('milestone_not_found', `里程碑不存在：${cmd.milestoneCode}`));
      return await db.transaction(async tx => {
        const requestedOwner = await lockPlanWrite(tx, access, cmd.ownerPrincipalCode);
        const [milestone] = await tx.select().from(schema.projectMilestones).where(and(
          eq(schema.projectMilestones.id, initial.id), eq(schema.projectMilestones.project_id, access.project.id),
        )).for('update');
        if (!milestone) throw new DomainError('project_forbidden', '里程碑已不属于当前项目，请刷新后重试。');
        const phase = await authorizeMilestone(tx, access, cmd.phaseCode ?? milestone.phase_id, requestedOwner);
        const nextName = cmd.name === undefined ? milestone.name : cmd.name.trim();
        if (!nextName) throw new DomainError('milestone_name_required', '里程碑名称不能为空');
        const startDate = cmd.startDate === undefined ? milestone.start_date : normalizeScheduleDate(cmd.startDate, 'start_date');
        const targetDate = cmd.targetDate === undefined ? milestone.target_date : normalizeScheduleDate(cmd.targetDate, 'target_date');
        assertScheduleOrder(startDate, targetDate, 'milestone');
        const nextStatus = cmd.status ?? milestone.status;
        // Feature planning holds a shared lock on this milestone. Only read
        // its children after the row wait; locking children would invert that order.
        const { features } = schema;
        const linked = and(eq(features.project_id, access.project.id), eq(features.milestone_id, milestone.id));
        if (nextStatus === 'completed' && milestone.status !== 'completed') {
          const [totals] = await tx.select({
            total: count(),
            unarchived: sql<number>`count(*) filter (where ${features.status} <> 'archived')`.mapWith(Number),
            delivered: sql<number>`count(*) filter (where ${features.status} = 'delivered')`.mapWith(Number),
          }).from(features).where(linked);
          if (!totals?.unarchived || totals.unarchived !== totals.delivered) {
            throw new DomainError('milestone_completion_blocked', '里程碑下至少要有一个未归档功能，且所有未归档功能都已交付。', {
              feature_total: totals?.total ?? 0, delivered: totals?.delivered ?? 0,
            });
          }
        }
        const start = sql`nullif(${features.start_date}, '')`;
        const end = sql`nullif(${features.end_date}, '')`;
        const outside = startDate && targetDate
          ? or(isNull(start), isNull(end), lt(start, startDate), gt(end, targetDate))
          : undefined;
        const [conflictingFeature] = await tx.select({
          code: features.code, start_date: features.start_date, end_date: features.end_date,
        }).from(features).where(and(linked, or(isNotNull(start), isNotNull(end)), outside))
          .orderBy(asc(features.id)).limit(1);
        if (conflictingFeature) {
          throw new DomainError('milestone_feature_schedule_conflict', '里程碑日期必须覆盖已安排的功能。', {
            feature_code: conflictingFeature.code,
            feature_start_date: conflictingFeature.start_date,
            feature_end_date: conflictingFeature.end_date,
            milestone_start_date: startDate,
            milestone_target_date: targetDate,
          });
        }
        const changedAt = now();
        const [updated] = await tx.update(schema.projectMilestones).set({
          phase_id: phase.id,
          name: nextName,
          goal: cmd.goal === undefined ? milestone.goal : (cmd.goal?.trim() || null),
          start_date: startDate,
          target_date: targetDate,
          sort_order: cmd.sortOrder ?? milestone.sort_order,
          status: nextStatus,
          owner_principal_id: cmd.ownerPrincipalCode === undefined
            ? milestone.owner_principal_id
            : (requestedOwner?.id ?? null),
          updated_at: changedAt,
        }).where(eq(schema.projectMilestones.id, milestone.id)).returning();
        if (!updated) throw new DomainError('internal_error', '里程碑更新失败');
        // 审计与更新同事务：审计缺失即整体回滚（与 closeTask/changePassword 约定一致）。
        const audit = {
          entity_type: 'project_milestone',
          entity_id: milestone.id,
          principal_id: access.principal.id,
          base_snapshot: 0,
          action: 'project_milestone.updated',
          payload: { name: updated.name, status: updated.status, phase_code: phase.code },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return savedMilestone(tx, access.project, updated.id);
      });
    } catch (error) {
      return fail(error);
    }
  }

  return {
    listModules,
    createModule,
    updateModule,
    reorderModules,
    listPhases,
    createPhase,
    updatePhase,
    listMilestones,
    createMilestone,
    updateMilestone,
  };
}

export type ProjectStructureUseCases = ReturnType<typeof createProjectStructureUseCases>;
