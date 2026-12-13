import { createHash } from 'node:crypto';
import { lockAggregate } from './aggregate-lock.js';
import { reorderProjectItems } from './project-order.js';
import { canonicalContextJson } from './handover-use-cases.js';
import { writeFeature } from './intake-entity-writers.js';
import { isPublicCode, type EvidenceType, type Profile, type TaskSource } from '@team-synergy/contracts';
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or } from 'drizzle-orm';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent, transitionOrThrow } from '@team-synergy/domain';
import {
  fail,
  checkedTaskAcceptance,
  insertAudit,
  normalizeTaskAcceptance,
  now,
  parseAcceptance,
} from './task-service.js';
import {
  codeCondition,
  createPublicCode,
  findFeatureByCode,
  findProjectByCode,
  findRunByCode,
  findTaskByCode,
  findUserByCode,
} from './public-code.js';
import { assertExecutionWrite, assertNoPendingHandover, executionDeviceId } from './execution-guard.js';
import { assertFeatureScheduleWithinMilestone, normalizeScheduleDate } from './schedule.js';
import { loadRequirementBaseline } from './baseline-use-cases.js';
import { assertProjectAccess, effectiveProjectMember, isProjectManager, resolveProjectAccess, type AccessDb } from './project-access.js';
import { accessibleProjects } from './project-membership.js';
import { assertNativeReviewAvailable } from './task-web-review-guard.js';
import { authorizeTaskWrite, lockTaskForWrite, lockProjectWriteRows, type TaskWriteOrigin } from './task-write-authorization.js';
import {
  insertTaskRequirementLinks,
  normalizeTaskRequirementCodes,
  resolveFrozenTaskRequirements,
  resolveTaskRequirementsForProject,
} from './task-requirements.js';

async function usersByIds(db: Db, ids: bigint[]) {
  if (ids.length === 0) return new Map<bigint, typeof schema.users.$inferSelect>();
  const rows = await db.select().from(schema.users).where(inArray(schema.users.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

export const FEATURE_STATUSES = ['active', 'delivered', 'archived'] as const;
export type FeatureStatus = (typeof FEATURE_STATUSES)[number];

function readableFeatures(db: Db, principalCode: string) {
  const { users, projects, features, projectModules: modules, projectMilestones: milestones } = schema;
  const identity = codeCondition(users, principalCode);
  if (!identity) return;
  const access = accessibleProjects(db, identity);
  // Preserve an authorized empty project, and never follow a stale plan link outside it.
  return db.select({
    projectCode: projects.code, feature: features,
    module: { code: modules.code, name: modules.name },
    milestone: { code: milestones.code, name: milestones.name },
  }).from(projects).innerJoin(access, eq(access.projectId, projects.id))
    .leftJoin(features, eq(features.project_id, projects.id))
    .leftJoin(modules, and(eq(modules.id, features.module_id), eq(modules.project_id, projects.id)))
    .leftJoin(milestones, and(eq(milestones.id, features.milestone_id), eq(milestones.project_id, projects.id)));
}

async function memberInProject(db: Db, projectId: bigint, principalId: bigint) {
  return effectiveProjectMember(db, projectId, principalId);
}

export async function assertRequirementInProject(db: AccessDb, requirement: typeof schema.requirements.$inferSelect, projectId: bigint) {
  const [current] = await resolveTaskRequirementsForProject(db, projectId, [requirement.code]);
  if (current?.requirement.id !== requirement.id) throw new DomainError('requirement_cross_project', '关联的需求必须属于当前项目');
}

// Task creation and failed retests share a defect row lock, so the audit ID
// orders the two writes even when their timestamps tie.
export function latestDefectRound(db: Pick<Db, 'select'>, defectId: bigint | typeof schema.defects.id) {
  const { auditEvents } = schema;
  return db.select({ id: auditEvents.id, code: auditEvents.code }).from(auditEvents)
    .where(and(eq(auditEvents.entity_type, 'defect'), eq(auditEvents.entity_id, defectId),
      eq(auditEvents.action, 'defect.triaged'), eq(auditEvents.from_state, 'retest')))
    .orderBy(desc(auditEvents.id)).limit(1);
}

function toFeatureSummary(
  feature: typeof schema.features.$inferSelect,
  projectCode: string,
  module?: Pick<typeof schema.projectModules.$inferSelect, 'code' | 'name'> | null,
  milestone?: Pick<typeof schema.projectMilestones.$inferSelect, 'code' | 'name'> | null,
) {
  return {
    feature_code: feature.code,
    project_code: projectCode,
    module_code: module?.code ?? null,
    module_name: module?.name ?? null,
    milestone_code: milestone?.code ?? null,
    milestone_name: milestone?.name ?? null,
    name: feature.title,
    title: feature.title,
    goal: feature.goal,
    sort_order: feature.sort_order,
    start_date: feature.start_date,
    end_date: feature.end_date,
    status: feature.status,
  };
}

const taskRequestHash = (command: object) => createHash('sha256').update(canonicalContextJson(command)).digest('hex');

// Older Connectors hashed the exact command. Only try equivalent wire shapes on a hash mismatch.
function matchesLegacyTaskReceipt(hash: string, original: object, request: { requirementCodes?: string[]; dependsOnCodes?: string[] }) {
  const matches = (candidate: object) => taskRequestHash(candidate) === hash;
  if (matches(original)) return true;
  if (!request.dependsOnCodes && matches({ ...request, dependsOnCodes: [] })) return true;
  const [first, ...rest] = request.requirementCodes ?? [];
  const aliases = first ? [
    { ...request, requirementCode: first },
    { ...request, requirementCode: first, requirementCodes: rest },
    ...(rest.length ? [] : [{ ...request, requirementCode: first, requirementCodes: undefined }]),
  ] : [{ ...request, requirementCodes: [] }];
  return aliases.some(candidate => matches(candidate) || (!request.dependsOnCodes && matches({ ...candidate, dependsOnCodes: [] })));
}

// Share-lock parent rows before validating the module status and milestone dates.
async function lockFeatureLinks(
  tx: AccessDb,
  projectId: bigint,
  principalId: bigint,
  input: { moduleCode?: string | null; milestoneCode?: string | null; status?: FeatureStatus },
  current?: Pick<typeof schema.features.$inferSelect, 'module_id' | 'milestone_id' | 'status'>,
) {
  const moduleKey = input.moduleCode === undefined ? current?.module_id : input.moduleCode;
  const milestoneKey = input.milestoneCode === undefined ? current?.milestone_id : input.milestoneCode;
  const { projectModules, projectMilestones } = schema;
  const [module] = moduleKey ? await tx.select().from(projectModules).where(and(
    eq(projectModules.project_id, projectId),
    typeof moduleKey === 'string' ? eq(projectModules.code, moduleKey.trim()) : eq(projectModules.id, moduleKey),
  )).for('share') : [];
  if (moduleKey && !module) throw new DomainError('module_not_found', '所选功能模块不属于当前项目或已不存在。');
  const restoring = current?.status === 'archived' && input.status !== undefined && input.status !== 'archived';
  if (module?.status === 'archived' && (module.id !== current?.module_id || restoring)) {
    // The write path normally checks permission after all parent locks. Do so before exposing this status too.
    await assertProjectAccess(tx, projectId, principalId, 'manage');
    throw new DomainError('module_archived', '所选模块已归档，请选择其他模块或清空模块。');
  }
  const [milestone] = milestoneKey ? await tx.select().from(projectMilestones).where(and(
    eq(projectMilestones.project_id, projectId),
    typeof milestoneKey === 'string' ? eq(projectMilestones.code, milestoneKey.trim()) : eq(projectMilestones.id, milestoneKey),
  )).for('share') : [];
  if (milestoneKey && !milestone) throw new DomainError('milestone_not_found', '所选里程碑不属于当前项目或已不存在。');
  return { module, milestone };
}

export function createProjectUseCases(db: Db) {
  async function createFeature(cmd: {
    projectCode: string;
    title?: string;
    name?: string;
    goal?: string;
    status?: FeatureStatus;
    moduleCode?: string | null;
    milestoneCode?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    principalCode: string;
  }) {
    try {
      const [project, principal] = await Promise.all([
        findProjectByCode(db, cmd.projectCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!project) return fail(new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const membership = await memberInProject(db, project.id, principal.id);
      if (!membership || !isProjectManager(membership.role)) {
        return fail(new DomainError('feature_forbidden', '只有项目负责人或管理员可以创建功能', { principal_code: principal.code }));
      }

      const title = (cmd.name ?? cmd.title ?? '').trim();
      if (!title) return fail(new DomainError('feature_title_required', 'Feature 标题不能为空'));
      const startDate = normalizeScheduleDate(cmd.startDate, 'start_date');
      const endDate = normalizeScheduleDate(cmd.endDate, 'end_date');
      return await db.transaction(async tx => {
        await lockAggregate(tx, 'project', project.id, true);
        await lockProjectWriteRows(tx, project.id, principal.id);
        const { module, milestone } = await lockFeatureLinks(tx, project.id, principal.id, cmd);
        assertFeatureScheduleWithinMilestone(startDate, endDate, milestone);
        const feature = await writeFeature(tx, {
          projectId: project.id, projectCode: project.code, principalId: principal.id,
        }, { title, goal: cmd.goal, moduleId: module?.id, milestoneId: milestone?.id, milestoneCode: milestone?.code,
          startDate, endDate, status: cmd.status ?? 'active' });
        return { ok: true as const, data: toFeatureSummary(feature, project.code, module, milestone) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function listFeatures(cmd: { projectCode: string; principalCode: string }) {
    try {
      const target = codeCondition(schema.projects, cmd.projectCode);
      const query = readableFeatures(db, cmd.principalCode);
      const rows = target && query ? await query.where(target)
        .orderBy(asc(schema.features.sort_order), asc(schema.features.id)) : [];
      if (!rows.length) {
        return fail(new DomainError('project_forbidden', '项目不存在或当前用户无权访问', { project_code: cmd.projectCode }));
      }
      return {
        ok: true as const,
        data: rows.flatMap(({ feature, projectCode, module, milestone }) =>
          feature ? [toFeatureSummary(feature, projectCode, module, milestone)] : []),
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function reorderFeatures(cmd: { projectCode: string; principalCode: string; featureCodes: string[] }) {
    try {
      const [project, principal] = await Promise.all([
        findProjectByCode(db, cmd.projectCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!project) return fail(new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const membership = await memberInProject(db, project.id, principal.id);
      if (!membership || !isProjectManager(membership.role)) {
        return fail(new DomainError('feature_forbidden', '只有项目负责人或管理员可以调整功能顺序', { principal_code: principal.code }));
      }
      await reorderProjectItems(db, project.id, principal.id, 'feature', cmd.featureCodes);
      return { ok: true as const, data: { feature_codes: cmd.featureCodes } };
    } catch (error) {
      return fail(error);
    }
  }

  async function getFeature(cmd: { featureCode: string; principalCode: string }) {
    try {
      const target = codeCondition(schema.features, cmd.featureCode);
      const query = readableFeatures(db, cmd.principalCode);
      const [row] = target && query ? await query.where(target).limit(1) : [];
      if (!row?.feature) {
        const [exists] = target ? await db.select({ id: schema.features.id }).from(schema.features).where(target).limit(1) : [];
        if (!exists) return fail(new DomainError('feature_not_found', `Feature 不存在：${cmd.featureCode}`));
        return fail(new DomainError('project_forbidden', '项目不存在或当前用户无权访问', { feature_code: cmd.featureCode }));
      }
      return { ok: true as const, data: toFeatureSummary(row.feature, row.projectCode, row.module, row.milestone) };
    } catch (error) {
      return fail(error);
    }
  }

  async function updateFeature(cmd: {
    featureCode: string;
    principalCode: string;
    title?: string;
    name?: string;
    goal?: string | null;
    status?: FeatureStatus;
    moduleCode?: string | null;
    milestoneCode?: string | null;
    startDate?: string | null;
    endDate?: string | null;
  }) {
    try {
      const [initial, principal] = await Promise.all([
        findFeatureByCode(db, cmd.featureCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!initial) return fail(new DomainError('feature_not_found', `Feature 不存在：${cmd.featureCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));

      const membership = await memberInProject(db, initial.project_id, principal.id);
      if (!membership || !isProjectManager(membership.role)) {
        return fail(new DomainError('feature_forbidden', '只有项目负责人或管理员可以更新功能', { principal_code: principal.code }));
      }
      const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, initial.project_id)).limit(1);
      if (!project) return fail(new DomainError('project_not_found', `项目不存在：${initial.project_id}`));
      return await db.transaction(async tx => {
        await lockAggregate(tx, 'project', project.id, true);
        await lockProjectWriteRows(tx, project.id, principal.id);
        const [feature] = await tx.select().from(schema.features).where(and(
          eq(schema.features.id, initial.id), eq(schema.features.project_id, project.id),
        )).for('update');
        if (!feature) throw new DomainError('project_forbidden', '功能已不属于当前项目，请刷新后重试。');
        const { module, milestone } = await lockFeatureLinks(tx, project.id, principal.id, cmd, feature);
        await assertProjectAccess(tx, project.id, principal.id, 'manage');

        const nextTitle = cmd.title === undefined && cmd.name === undefined
          ? feature.title
          : (cmd.name ?? cmd.title ?? '').trim();
        if (!nextTitle) throw new DomainError('feature_title_required', '功能标题不能为空');
        const nextGoal = cmd.goal === undefined ? feature.goal : (cmd.goal?.trim() || null);
        const nextStatus = cmd.status ?? feature.status;
        const startDate = cmd.startDate === undefined ? feature.start_date : normalizeScheduleDate(cmd.startDate, 'start_date');
        const endDate = cmd.endDate === undefined ? feature.end_date : normalizeScheduleDate(cmd.endDate, 'end_date');
        assertFeatureScheduleWithinMilestone(startDate, endDate, milestone);
        const changedAt = now();
        const [updated] = await tx.update(schema.features).set({
          title: nextTitle,
          goal: nextGoal,
          status: nextStatus,
          module_id: module?.id ?? null,
          milestone_id: milestone?.id ?? null,
          start_date: startDate,
          end_date: endDate,
        }).where(eq(schema.features.id, feature.id)).returning();
        if (!updated) throw new DomainError('internal_error', '功能更新失败');

        const audit = {
          entity_type: 'feature',
          entity_id: feature.id,
          legacy_entity_code: feature.legacy_code ?? undefined,
          principal_id: principal.id,
          base_snapshot: 0,
          action: 'feature.updated',
          from: feature.status,
          to: nextStatus,
          payload: {
            title: nextTitle,
            status: nextStatus,
            module_code: module?.code ?? null,
            milestone_code: milestone?.code ?? null,
            start_date: startDate,
            end_date: endDate,
          },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return { ok: true as const, data: toFeatureSummary(updated, project.code, module, milestone) };
      });
    } catch (error) {
      return fail(error);
    }
  }

  async function reopenAutomaticDelivery(
    tx: AccessDb,
    feature: Pick<typeof schema.features.$inferSelect, 'id' | 'legacy_code' | 'project_id' | 'milestone_id'>,
    principalId: bigint,
    taskCode: string,
  ) {
    const { auditEvents, features, projectMilestones } = schema;
    // Metadata edits can echo the original status. Preserve older decisions
    // when their audit record lacks before/after states.
    const [lastChange] = await tx.select({ action: auditEvents.action }).from(auditEvents).where(and(
      eq(auditEvents.entity_type, 'feature'), eq(auditEvents.entity_id, feature.id),
      inArray(auditEvents.action, ['feature.delivered', 'feature.updated', 'feature.reopened']),
      or(isNull(auditEvents.from_state), isNull(auditEvents.to_state), ne(auditEvents.from_state, auditEvents.to_state)),
    )).orderBy(desc(auditEvents.id)).limit(1);
    if (lastChange?.action !== 'feature.delivered') return;

    // Use planning's feature → milestone lock order so a completion queued
    // behind this write sees the reopened feature.
    if (feature.milestone_id !== null) {
      await tx.select({ id: projectMilestones.id }).from(projectMilestones).where(and(
        eq(projectMilestones.id, feature.milestone_id), eq(projectMilestones.project_id, feature.project_id),
      )).for('share');
    }
    await tx.update(features).set({ status: 'active' }).where(eq(features.id, feature.id));
    await insertAudit(tx, toAuditEvent({
      entity_type: 'feature', entity_id: feature.id, legacy_entity_code: feature.legacy_code ?? undefined,
      from: 'delivered', to: 'active', principal_id: principalId, base_snapshot: 0,
      action: 'feature.reopened', payload: { derived_from_task: taskCode },
    }, createPublicCode(), now()));
  }

  async function createTask(cmd: {
    featureCode: string;
    title: string;
    brief?: string;
    profile: Profile;
    source: TaskSource;
    requirementCode?: string;
    requirementCodes?: string[];
    requirementBaselineCode?: string;
    defectCode?: string;
    expectedRoundCode?: string | null;
    acceptance: Array<{ id: string; text: string }>;
    scope?: { writable_paths: string[] };
    validationSeams?: string[];
    dependsOnCodes?: string[];
    principalCode: string;
    idempotencyKey?: string;
  }, origin?: TaskWriteOrigin) {
    try {
      const idempotencyKey = cmd.idempotencyKey;
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(idempotencyKey))) {
        return fail(new DomainError('validation_failed', '请求键只能使用 1 至 128 个英文字母、数字或 . _ : -'));
      }
      const [feature, principal] = await Promise.all([
        findFeatureByCode(db, cmd.featureCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!feature) return fail(new DomainError('feature_not_found', `Feature 不存在：${cmd.featureCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const title = cmd.title.trim();
      if (!title) return fail(new DomainError('task_title_required', '任务标题不能为空。'));
      const acceptance = normalizeTaskAcceptance(cmd.acceptance);
      const actor = await effectiveProjectMember(db, feature.project_id, principal.id);
      if (!actor || actor.role === 'viewer' || (cmd.source !== 'ad-hoc' && !isProjectManager(actor.role))) {
        return fail(new DomainError('create_task_forbidden', '有写权限的成员可创建临时任务。其他任务仅限项目负责人或管理员创建。', {
          principal_code: principal.code,
        }));
      }

      const requestedRequirementCodes = normalizeTaskRequirementCodes(cmd.requirementCode, cmd.requirementCodes) ?? [];

      if (cmd.source === 'defect-fix' && !cmd.defectCode) {
        return fail(new DomainError('defect_required', '缺陷修复任务必须绑定 defect_code'));
      }
      if (cmd.source !== 'defect-fix' && cmd.defectCode) {
        return fail(new DomainError('defect_source_mismatch', '只有 defect-fix 来源的任务可以绑定缺陷'));
      }
      if (cmd.expectedRoundCode !== undefined && cmd.source !== 'defect-fix') {
        return fail(new DomainError('validation_failed', '只有缺陷修复任务可以指定修复轮次。'));
      }

      let dependencyIds: bigint[] = [];
      if (cmd.dependsOnCodes?.length) {
        const codes = cmd.dependsOnCodes.map(code => code.trim());
        const dependencies = await db.select({
          id: schema.tasks.id, code: schema.tasks.code, legacyCode: schema.tasks.legacy_code, projectId: schema.features.project_id,
        }).from(schema.tasks).innerJoin(schema.features, eq(schema.features.id, schema.tasks.feature_id)).where(or(
          inArray(schema.tasks.code, codes.filter(isPublicCode)),
          inArray(schema.tasks.legacy_code, codes.filter(code => code && !isPublicCode(code))),
        ));
        const publicCodes = new Set(dependencies.map(row => row.code));
        const legacyCodes = new Set(dependencies.map(row => row.legacyCode));
        const missing = cmd.dependsOnCodes.filter(raw => {
          const code = raw.trim();
          return !code || !(isPublicCode(code) ? publicCodes : legacyCodes).has(code);
        });
        if (missing.length > 0) {
          return fail(new DomainError('dependency_missing', '依赖任务不存在', { missing_codes: missing }));
        }
        if (dependencies.some(row => row.projectId !== feature.project_id)) {
          return fail(new DomainError('dependency_cross_project', '任务依赖不能跨项目', { project_code: cmd.featureCode }));
        }
        dependencyIds = dependencies.map(row => row.id);
      }

      const taskCode = createPublicCode();
      const request = {
        ...cmd, principalCode: principal.code, featureCode: feature.code, title, brief: cmd.brief?.trim() || undefined, acceptance,
        requirementCode: undefined, requirementCodes: requestedRequirementCodes.length ? requestedRequirementCodes : undefined,
        dependsOnCodes: cmd.dependsOnCodes?.length ? cmd.dependsOnCodes : undefined,
      };
      const requestHash = idempotencyKey === undefined ? undefined : taskRequestHash(request);
      const attempt = (lockDelivery: boolean) => db.transaction(async (tx) => {
        await lockAggregate(tx, 'project', feature.project_id, true);
        if (idempotencyKey !== undefined) {
          await lockAggregate(tx, 'task.create', `${principal.id}:${idempotencyKey}`);
        }
        await lockProjectWriteRows(tx, feature.project_id, principal.id);
        const [receipt] = idempotencyKey === undefined ? [] : await tx.select({
          requestHash: schema.commandReceipts.request_hash, result: schema.commandReceipts.result,
        }).from(schema.commandReceipts).where(and(eq(schema.commandReceipts.principal_id, principal.id),
          eq(schema.commandReceipts.operation, 'task.create'), eq(schema.commandReceipts.key, idempotencyKey))).limit(1);
        // New repairs lock the defect before the feature, in the same order as defect transitions.
        const targetDefect = !receipt && cmd.defectCode ? codeCondition(schema.defects, cmd.defectCode) : undefined;
        const [defect] = targetDefect ? await tx.select({
          id: schema.defects.id, code: schema.defects.code, featureId: schema.defects.feature_id, status: schema.defects.status,
        }).from(schema.defects).where(targetDefect).for('share').limit(1) : [];
        const { features } = schema;
        const [current] = await tx.select({
          id: features.id, project_id: features.project_id, status: features.status,
          legacy_code: features.legacy_code, milestone_id: features.milestone_id,
        }).from(features).where(eq(features.id, feature.id)).for(lockDelivery && !receipt ? 'no key update' : 'share');
        if (current?.project_id !== feature.project_id) throw new DomainError('project_forbidden', '所选功能已不属于当前项目。');
        // If the last close won the race, release the read locks and retry once.
        // Two creators upgrading a shared feature lock in place would deadlock.
        if (!receipt && !lockDelivery && current.status === 'delivered') return null;
        // Permission may change while an HTTP or Connector request waits for another creator.
        const access = await assertProjectAccess(tx, feature.project_id, principal.id, cmd.source === 'ad-hoc' ? 'write' : 'manage');
        await authorizeTaskWrite(tx, origin, principal.id, feature.project_id, feature.id);
        if (cmd.requirementBaselineCode && !isProjectManager(access.role)) {
          throw new DomainError('baseline_forbidden', '只有项目负责人或管理员可以为任务选择需求基线。');
        }
        if (receipt) {
          if (receipt.requestHash !== requestHash && !matchesLegacyTaskReceipt(receipt.requestHash, cmd, request)) {
            throw new DomainError('idempotency_conflict', '此请求键已用于其他任务内容。重试请使用原参数，创建新任务请更换请求键。');
          }
          const saved = JSON.parse(receipt.result) as { task_code: string; status: 'draft'; base_snapshot: number };
          const [target] = await tx.select({ projectId: schema.features.project_id }).from(schema.tasks)
            .innerJoin(schema.features, eq(schema.tasks.feature_id, schema.features.id))
            .where(eq(schema.tasks.code, saved.task_code)).limit(1);
          if (target?.projectId !== feature.project_id) throw new DomainError('project_forbidden', '任务已不属于当前项目。');
          return saved;
        }
        if (cmd.source === 'defect-fix') {
          if (!defect) throw new DomainError('defect_not_found', `缺陷不存在：${cmd.defectCode}`);
          if (defect.featureId !== feature.id) {
            throw new DomainError('defect_feature_mismatch', '修复任务必须与缺陷属于同一个功能。', {
              defect_code: defect.code, feature_code: feature.code,
            });
          }
          if (defect.status === 'closed' || defect.status === 'rejected') {
            throw new DomainError('defect_transition_invalid', '缺陷已关闭或已拒绝，无法创建新的修复任务。', { status: defect.status });
          }
          if (cmd.expectedRoundCode !== undefined) {
            // Re-read after acquiring the shared row lock. A waiting creator can cross a failed retest.
            const [round] = await latestDefectRound(tx, defect.id);
            if ((round?.code ?? null) !== cmd.expectedRoundCode) {
              throw new DomainError('defect_transition_invalid', '缺陷修复轮次已变化，请刷新后核对最新进展。');
            }
          }
        }
        let requirementBaselineId: bigint | null = null;
        let txRequirements = await resolveTaskRequirementsForProject(tx, feature.project_id, requestedRequirementCodes);
        if (cmd.requirementBaselineCode) {
          const loaded = await loadRequirementBaseline(tx, feature.project_id, cmd.requirementBaselineCode);
          if (!loaded) throw new DomainError('baseline_not_found', '需求基线不存在或不属于此项目');
          requirementBaselineId = loaded.row.id;
          txRequirements = await resolveFrozenTaskRequirements(tx, loaded, txRequirements.map(item => item.requirement.id));
        }
        const primary = txRequirements[0];
        const createdAt = now();
        const [task] = await tx.insert(schema.tasks).values({
          code: taskCode,
          feature_id: feature.id,
          title,
          brief: cmd.brief?.trim() || '',
          profile: cmd.profile,
          source: cmd.source,
          requirement_id: primary?.requirement.id ?? null,
          requirement_baseline_id: requirementBaselineId,
          source_requirement_revision_id: primary?.sourceRequirementRevisionId ?? null,
          source_document_revision_id: primary?.sourceDocumentRevisionId ?? null,
          defect_id: defect?.id ?? null,
          status: 'draft',
          acceptance: JSON.stringify(acceptance),
          validation_seams: cmd.validationSeams ? JSON.stringify(cmd.validationSeams) : null,
          scope: cmd.scope ? JSON.stringify(cmd.scope) : null,
          base_snapshot: 0,
          created_at: createdAt,
        }).returning({ id: schema.tasks.id });
        if (!task) throw new DomainError('internal_error', '任务创建失败');
        await insertTaskRequirementLinks(tx, task.id, txRequirements, createdAt);
        if (dependencyIds.length) {
          await tx.insert(schema.taskDependencies).values(dependencyIds.map(id => ({ task_id: task.id, depends_on_task_id: id })));
        }
        const audit = {
          entity_type: 'task',
          entity_id: task.id,
          principal_id: principal.id,
          base_snapshot: 0,
          action: 'task.created',
          payload: {
            feature_code: feature.code,
            source: cmd.source,
            defect_code: cmd.defectCode ?? null,
            requirement_codes: txRequirements.map((item) => item.requirement.code),
            requirement_baseline_code: cmd.requirementBaselineCode ?? null,
            acceptance_count: cmd.acceptance.length,
          },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), now()));
        if (current.status === 'delivered') await reopenAutomaticDelivery(tx, current, principal.id, taskCode);
        const result = { task_code: taskCode, status: 'draft' as const, base_snapshot: 0 };
        if (idempotencyKey !== undefined && requestHash !== undefined) {
          await tx.insert(schema.commandReceipts).values({ code: createPublicCode(), principal_id: principal.id,
            operation: 'task.create', key: idempotencyKey, request_hash: requestHash, result: JSON.stringify(result), created_at: now() });
        }
        return result;
      });

      const data = await attempt(feature.status === 'delivered') ?? await attempt(true);
      if (!data) throw new DomainError('concurrent_modification', '功能状态已变化，请刷新后重试。');
      return { ok: true as const, data };
    } catch (error) {
      return fail(error);
    }
  }

  return { createFeature, listFeatures, getFeature, updateFeature, reorderFeatures, createTask };
}

export function createVerificationUseCases(db: Db) {
  async function verifyTask(cmd: {
    taskCode: string;
    runCode: string;
    principalCode: string;
    baseSnapshot: number;
    deviceCode?: string;
    executionEpoch?: number;
    leaseToken?: string;
    evidence: {
      type: EvidenceType;
      result: 'pass' | 'fail' | 'inconclusive';
      acceptanceRefs: string[];
      command?: string;
      summary?: string;
    };
  }) {
    try {
      const [task, run, principal] = await Promise.all([
        findTaskByCode(db, cmd.taskCode),
        findRunByCode(db, cmd.runCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!task) return fail(new DomainError('task_not_found', `任务不存在：${cmd.taskCode}`));
      if (!run || run.task_id !== task.id) {
        return fail(new DomainError('verify_run_mismatch', 'Run 不存在或不属于该任务', { run_code: cmd.runCode }));
      }
      if (!principal) return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));

      const result = await db.transaction(async (tx) => {
        const { currentTask, projectId } = await lockTaskForWrite(tx, task, principal.id, { access: 'execution' });
        await assertNoPendingHandover(tx, currentTask.id);
        const [currentRun] = await tx.select().from(schema.runs).where(eq(schema.runs.id, run.id)).limit(1);
        if (!currentRun || currentRun.task_id !== currentTask.id) {
          throw new DomainError('verify_run_mismatch', 'Run 不存在或不属于该任务', { run_code: cmd.runCode });
        }
        if (currentRun.principal_id !== principal.id) {
          throw new DomainError('verify_identity_mismatch', 'Run 身份与当前 Principal 不匹配，拒绝冒用验证', {
            run_code: currentRun.code,
            principal_code: principal.code,
          });
        }
        if (currentRun.profile !== 'verifier') {
          throw new DomainError('verify_profile_forbidden', `Run 的 Profile 是 ${currentRun.profile}，只有 verifier 可以验证（docs/02）`, {
            profile: currentRun.profile,
          });
        }
        if (currentRun.status !== 'active') throw new DomainError('verify_run_inactive', 'Run 已结束，不能验证', { status: currentRun.status });
        await assertExecutionWrite(tx, { taskId: currentTask.id, runId: currentRun.id, principalId: principal.id, deviceId: await executionDeviceId(tx, principal.id, cmd.deviceCode), epoch: cmd.executionEpoch, leaseToken: cmd.leaseToken });
        if (currentTask.status !== 'submitted') {
          throw new DomainError('verify_task_not_submitted', `任务状态 ${currentTask.status}，不能验证`, { status: currentTask.status });
        }
        if (currentTask.base_snapshot !== cmd.baseSnapshot) {
          throw new DomainError('base_snapshot_mismatch', '任务基线快照已变化，请刷新后重试（乐观并发）', {
            current: currentTask.base_snapshot,
            provided: cmd.baseSnapshot,
          });
        }
        await assertNativeReviewAvailable(tx, currentTask.id, projectId, principal.id, 'verify');
        if (cmd.evidence.type !== 'verifier_review') {
          throw new DomainError('verifier_evidence_required', '验证需要 verifier_review 类型证据（架构不变量 5）', {
            provided: cmd.evidence.type,
          });
        }

        const { acceptance, refs } = checkedTaskAcceptance(currentTask.acceptance, cmd.evidence.acceptanceRefs, false, cmd.evidence.result === 'pass');

        const contractsEvidence = {
          evidence_code: createPublicCode(),
          task_code: currentTask.code,
          run_code: currentRun.code,
          type: cmd.evidence.type,
          acceptance_refs: refs,
          result: cmd.evidence.result,
          command: cmd.evidence.command,
          summary: cmd.evidence.summary,
          recorded_at: now(),
        };

        // pass → verified（正向闭环）；fail/inconclusive → failed（验证失败回退，
        // Owner 可重新 assign 让 Builder 返工；docs/30 P2-1）。
        const verificationPassed = cmd.evidence.result === 'pass';
        if (verificationPassed) {
          transitionOrThrow('submitted', 'verified', {
            task: { acceptance },
            evidence: { selfTestEvidence: [], verifierEvidence: [contractsEvidence], artifactCount: 1 },
            profile: 'verifier',
          });
        } else {
          transitionOrThrow('submitted', 'failed', {
            task: { acceptance },
            evidence: { selfTestEvidence: [], verifierEvidence: [contractsEvidence], artifactCount: 1 },
            profile: 'verifier',
          });
        }

        const nextStatus = verificationPassed ? 'verified' : 'failed';
        const updatedTask = await tx.update(schema.tasks).set({
          status: nextStatus,
          base_snapshot: cmd.baseSnapshot + 1,
        }).where(and(
          eq(schema.tasks.id, currentTask.id),
          eq(schema.tasks.status, 'submitted'),
          eq(schema.tasks.base_snapshot, cmd.baseSnapshot),
        )).returning({ id: schema.tasks.id });
        if (updatedTask.length === 0) {
          throw new DomainError('concurrent_modification', '任务已被并发修改，请刷新后重试', { task_code: currentTask.code });
        }

        await tx.update(schema.runs).set({ status: 'completed', finished_at: now() })
          .where(and(eq(schema.runs.id, currentRun.id), eq(schema.runs.status, 'active')));
        const evidenceCode = createPublicCode();
        await tx.insert(schema.evidences).values({
          code: evidenceCode,
          task_id: currentTask.id,
          run_id: currentRun.id,
          type: cmd.evidence.type,
          acceptance_refs: JSON.stringify(refs),
          result: cmd.evidence.result,
          command: cmd.evidence.command,
          summary: cmd.evidence.summary,
          recorded_at: now(),
        });
        const audit = {
          entity_type: 'task',
          entity_id: currentTask.id,
          legacy_entity_code: currentTask.legacy_code ?? undefined,
          from: 'submitted',
          to: nextStatus,
          principal_id: principal.id,
          run_id: currentRun.id,
          base_snapshot: cmd.baseSnapshot,
          action: verificationPassed ? 'task.verified' : 'task.verification_failed',
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), now()));
        return {
          task_code: currentTask.code,
          status: nextStatus as 'verified' | 'failed',
          evidence_code: evidenceCode,
          base_snapshot: cmd.baseSnapshot + 1,
        };
      });
      return { ok: true as const, data: result };
    } catch (error) {
      return fail(error);
    }
  }

  async function closeTask(cmd: { taskCode: string; principalCode: string; baseSnapshot: number }, origin?: TaskWriteOrigin) {
    try {
      const [task, principal] = await Promise.all([
        findTaskByCode(db, cmd.taskCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!task) return fail(new DomainError('task_not_found', `任务不存在：${cmd.taskCode}`));
      if (!principal) return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const [feature] = await db.select().from(schema.features).where(eq(schema.features.id, task.feature_id)).limit(1);
      if (!feature) return fail(new DomainError('feature_not_found', `Feature 不存在：${task.feature_id}`));
      const actor = await effectiveProjectMember(db, feature.project_id, principal.id);
      if (!actor || !isProjectManager(actor.role)) {
        return fail(new DomainError('close_forbidden', '只有项目负责人或管理员可以关闭任务', { principal_code: principal.code }));
      }

      const result = await db.transaction(async (tx) => {
        await lockAggregate(tx, 'project', feature.project_id, true);
        await lockProjectWriteRows(tx, feature.project_id, principal.id);
        // Serialize closes before taking a task lock. A later statement then sees the previous close.
        const [featureRow] = await tx.select({
          id: schema.features.id, status: schema.features.status, legacy_code: schema.features.legacy_code,
        }).from(schema.features).where(and(eq(schema.features.id, feature.id), eq(schema.features.project_id, feature.project_id)))
          .for('no key update');
        if (!featureRow) throw new DomainError('project_forbidden', '所选功能已不属于当前项目。');
        const [currentTask] = await tx.select().from(schema.tasks).where(eq(schema.tasks.id, task.id)).for('update').limit(1);
        if (!currentTask) throw new DomainError('task_not_found', `任务不存在：${cmd.taskCode}`);
        await assertProjectAccess(tx, feature.project_id, principal.id, 'manage');
        await authorizeTaskWrite(tx, origin, principal.id, feature.project_id, currentTask.feature_id);
        if (currentTask.feature_id !== featureRow.id) throw new DomainError('project_forbidden', '任务所属功能已变化，请刷新后重试。');
        await assertNoPendingHandover(tx, currentTask.id);
        if (currentTask.status !== 'verified') {
          throw new DomainError('close_not_verified', `任务状态 ${currentTask.status}，只有 verified 可以关闭`, { status: currentTask.status });
        }
        if (currentTask.base_snapshot !== cmd.baseSnapshot) {
          throw new DomainError('base_snapshot_mismatch', '任务基线快照已变化，请刷新后重试（乐观并发）', {
            current: currentTask.base_snapshot,
            provided: cmd.baseSnapshot,
          });
        }
        const verifierEvidenceShape = {
          evidence_code: createPublicCode(),
          task_code: currentTask.code,
          type: 'verifier_review' as const,
          acceptance_refs: ['*'],
          result: 'pass' as const,
          recorded_at: now(),
        };
        transitionOrThrow('verified', 'closed', {
          task: { acceptance: parseAcceptance(currentTask.acceptance) },
          evidence: { selfTestEvidence: [], verifierEvidence: [verifierEvidenceShape], artifactCount: 1 },
          profile: 'verifier',
        });
        const updated = await tx.update(schema.tasks).set({
          status: 'closed',
          base_snapshot: cmd.baseSnapshot + 1,
        }).where(and(
          eq(schema.tasks.id, currentTask.id),
          eq(schema.tasks.status, 'verified'),
          eq(schema.tasks.base_snapshot, cmd.baseSnapshot),
        )).returning({ id: schema.tasks.id });
        if (updated.length === 0) {
          throw new DomainError('concurrent_modification', '任务已被并发修改，请刷新后重试', { task_code: currentTask.code });
        }
        const audit = {
          entity_type: 'task',
          entity_id: currentTask.id,
          legacy_entity_code: currentTask.legacy_code ?? undefined,
          from: 'verified',
          to: 'closed',
          principal_id: principal.id,
          base_snapshot: cmd.baseSnapshot,
          action: 'task.closed',
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), now()));

        // 仅将没有未结任务的进行中功能推进到已交付，保留手工调整的其他状态。
        if (featureRow.status === 'active') {
          const [unfinished] = await tx.select({ id: schema.tasks.id }).from(schema.tasks)
            .where(and(eq(schema.tasks.feature_id, featureRow.id), notInArray(schema.tasks.status, ['closed', 'cancelled']))).limit(1);
          if (!unfinished) {
            await tx.update(schema.features).set({
              status: 'delivered',
            }).where(eq(schema.features.id, featureRow.id));
            const featureAudit = {
              entity_type: 'feature',
              entity_id: featureRow.id,
              legacy_entity_code: featureRow.legacy_code ?? undefined,
              principal_id: principal.id,
              base_snapshot: 0,
              action: 'feature.delivered',
              from: featureRow.status,
              to: 'delivered',
              payload: { derived_from_task: currentTask.code },
            };
            assertAuditedChange(featureAudit);
            await insertAudit(tx, toAuditEvent(featureAudit, createPublicCode(), now()));
          }
        }
        return { task_code: currentTask.code, status: 'closed' as const, base_snapshot: cmd.baseSnapshot + 1 };
      });
      return { ok: true as const, data: result };
    } catch (error) {
      return fail(error);
    }
  }

  async function taskHistory(taskCode: string, principalCode?: string) {
    const task = await findTaskByCode(db, taskCode);
    if (!task) return [];
    const principal = principalCode ? await findUserByCode(db, principalCode) : undefined;
    const [feature] = await db.select().from(schema.features).where(eq(schema.features.id, task.feature_id)).limit(1);
    if (!principal || !feature || !await resolveProjectAccess(db, feature.project_id, principal.id)) return [];
    const rows = await db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.entity_type, 'task'),
      eq(schema.auditEvents.entity_id, task.id),
    )).orderBy(desc(schema.auditEvents.timestamp));
    const principalIds = [...new Set(rows.map((row) => row.principal_id))];
    const runIds = [...new Set(rows.map((row) => row.run_id).filter((value): value is bigint => value !== null))];
    const [users, runs] = await Promise.all([
      usersByIds(db, principalIds),
      runIds.length ? db.select().from(schema.runs).where(inArray(schema.runs.id, runIds)) : Promise.resolve([]),
    ]);
    const runMap = new Map(runs.map((row) => [row.id, row]));
    return rows.map((row) => ({
      timestamp: row.timestamp,
      action: row.action,
      principal_code: users.get(row.principal_id)?.code ?? '',
      run_code: row.run_id ? (runMap.get(row.run_id)?.code ?? null) : null,
      from: row.from_state,
      to: row.to_state,
      base_snapshot: row.base_snapshot,
    }));
  }

  return { verifyTask, closeTask, taskHistory };
}
