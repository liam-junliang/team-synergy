import { and, desc, eq, gt, inArray, isNull, min, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import type { DefectEvidence, DefectEvidenceInput } from '@team-synergy/contracts';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import { normalizeDefectReport } from './defect-report.js';
import { assertProjectAccess, isProjectManager, resolveProjectAccess, type AccessDb } from './project-access.js';
import { accessibleProjects } from './project-membership.js';
import { lockAggregate } from './aggregate-lock.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { assertRequirementInProject, latestDefectRound } from './project-use-cases.js';
import {
  codeCondition,
  createPublicCode,
  findDefectByCode,
  findFeatureByCode,
  findUserByCode,
} from './public-code.js';

export type DefectSeverity = 'critical' | 'high' | 'medium' | 'low';
export type DefectStatus = 'reported' | 'triaged' | 'fixing' | 'retest' | 'closed' | 'rejected';

const SEVERITIES: DefectSeverity[] = ['critical', 'high', 'medium', 'low'];
const FLOW: Record<DefectStatus, DefectStatus[]> = {
  reported: ['triaged', 'rejected'],
  triaged: ['fixing', 'rejected'],
  fixing: ['retest', 'rejected'],
  retest: ['closed', 'triaged', 'rejected'],
  closed: [],
  rejected: [],
};

function creationAuditId(db: Pick<Db, 'select'>, required: boolean) {
  if (!required) return sql<null>`null`;
  const { auditEvents, tasks } = schema;
  const created = db.select({ id: auditEvents.id }).from(auditEvents)
    .where(and(eq(auditEvents.entity_type, 'task'), eq(auditEvents.entity_id, tasks.id),
      eq(auditEvents.action, 'task.created'))).orderBy(auditEvents.id).limit(1);
  return sql<bigint | null>`(${created})`.mapWith(BigInt);
}

function currentRound(roundId: bigint | null | undefined, creationId: bigint | null) {
  return roundId == null || (creationId !== null && creationId > roundId);
}

/** Check the locked reporting target only. Existing defects remain available for historical links. */
export function assertReportableFeature(feature: Pick<typeof schema.features.$inferSelect, 'status'>) {
  if (feature.status === 'archived') throw new DomainError('defect_feature_archived', '所选功能已归档，请刷新后选择未归档的功能。');
}

export function createDefectUseCases(db: Db) {
  async function reportDefect(cmd: {
    featureCode: string;
    title: string;
    severity: DefectSeverity;
    description?: string;
    actionSteps: string;
    expectedResult: string;
    actualResult: string;
    evidence: DefectEvidenceInput[];
    foundIn?: string;
    relatedRequirementCode?: string;
    principalCode: string;
  }) {
    try {
      const [feature, principal] = await Promise.all([
        findFeatureByCode(db, cmd.featureCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!feature) return fail(new DomainError('feature_not_found', `Feature 不存在：${cmd.featureCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const access = await resolveProjectAccess(db, feature.project_id, principal.id);
      if (!access) return fail(new DomainError('defect_forbidden', '只有当前项目成员可以报告缺陷'));
      if (access.role === 'viewer') return fail(new DomainError('project_forbidden', '当前项目权限不足'));
      const projectId = feature.project_id;
      const target = cmd.relatedRequirementCode ? codeCondition(schema.requirements, cmd.relatedRequirementCode) : undefined;
      const readSource = async (reader: AccessDb) => target
        ? (await reader.select().from(schema.requirements).where(target).limit(1))[0] : undefined;
      const validate = async (reader: AccessDb, requirement: Awaited<ReturnType<typeof readSource>>) => {
        await assertProjectAccess(reader, projectId, principal.id, 'write');
        if (!SEVERITIES.includes(cmd.severity)) {
          throw new DomainError('invalid_severity', `非法严重度：${cmd.severity}`, { valid: SEVERITIES });
        }
        if (cmd.relatedRequirementCode && !requirement) throw new DomainError('requirement_not_found', `需求不存在：${cmd.relatedRequirementCode}`);
        if (requirement) await assertRequirementInProject(reader, requirement, projectId);
      };
      // Decode and hash before taking locks. Even on malformed input the existing
      // project and link errors take precedence, without beginning a write transaction.
      let report;
      try {
        report = normalizeDefectReport(cmd);
      } catch (error) {
        await validate(db, await readSource(db));
        throw error;
      }
      const { facts, files } = report;
      const defectCode = createPublicCode();
      await db.transaction(async tx => {
        const { features, projectModules } = schema;
        await lockAggregate(tx, 'project', projectId, true);
        await lockProjectWriteRows(tx, projectId, principal.id);

        // The project fence covers requirement and document changes. Lock feature and
        // module rows separately, in a stable order, before rechecking the links.
        const requirement = await readSource(tx);
        const featureIds = requirement?.feature_id == null ? [feature.id] : [feature.id, requirement.feature_id];
        const sources = await tx.select({ id: features.id, status: features.status }).from(features)
          .where(and(inArray(features.id, featureIds), eq(features.project_id, projectId)))
          .orderBy(features.id).for('share');
        const current = sources.find(row => row.id === feature.id);
        if (!current) throw new DomainError('project_forbidden', '所选功能已不属于当前项目。');
        if (requirement?.module_id != null) {
          await tx.select({ id: projectModules.id }).from(projectModules)
            .where(and(eq(projectModules.id, requirement.module_id), eq(projectModules.project_id, projectId))).for('share');
        }
        await validate(tx, requirement);
        assertReportableFeature(current);
        const [defect] = await tx.insert(schema.defects).values({
          ...facts, code: defectCode, feature_id: feature.id, severity: cmd.severity, reported_by: principal.id,
          found_in: cmd.foundIn?.trim() || null, status: 'reported', related_requirement: requirement?.id ?? null,
        }).returning({ id: schema.defects.id });
        if (!defect) throw new DomainError('internal_error', '缺陷创建失败');
        if (files.length) await tx.insert(schema.defectEvidenceFiles).values(files.map(file => ({ ...file, defect_id: defect.id })));
        const audit = {
          entity_type: 'defect', entity_id: defect.id, principal_id: principal.id, base_snapshot: 0, action: 'defect.reported',
          payload: { severity: cmd.severity, feature_code: feature.code, related_requirement_code: requirement?.code ?? null },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), now()));
      });
      return {
        ok: true as const,
        data: { defect_code: defectCode, status: 'reported' as const },
      };
    } catch (error) {
      return fail(error);
    }
  }

  type DefectFilter = {
    status?: DefectStatus; featureCode?: string; projectCode?: string; principalCode?: string;
    defectCode?: string; limit?: number; offset?: number;
  };
  const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
  const repairFeature = alias(schema.features, 'repair_feature');
  const sameProject = and(eq(repairFeature.id, schema.tasks.feature_id), eq(repairFeature.project_id, schema.features.project_id));

  function visibleDefectIds(tx: AccessDb, filter: DefectFilter) {
    const { projects, users, features, defects } = schema;
    const identity = filter.principalCode ? codeCondition(users, filter.principalCode) : undefined;
    const project = filter.projectCode ? codeCondition(projects, filter.projectCode) : undefined;
    const feature = filter.featureCode ? codeCondition(features, filter.featureCode) : undefined;
    const selected = filter.defectCode !== undefined ? codeCondition(defects, filter.defectCode) : undefined;
    if (!identity || (filter.projectCode && !project) || (filter.featureCode && !feature)
      || (filter.defectCode !== undefined && !selected)) return;
    const visible = accessibleProjects(tx, identity);
    const selection = tx.select({ id: defects.id }).from(defects)
      .innerJoin(features, eq(features.id, defects.feature_id))
      .innerJoin(projects, eq(projects.id, features.project_id))
      .innerJoin(visible, eq(visible.projectId, projects.id))
      .where(and(project, feature, selected, !project && !feature ? eq(projects.status, 'active') : undefined,
        filter.status ? eq(defects.status, filter.status) : undefined))
      .orderBy(desc(defects.id)).offset(filter.offset ?? 0);
    return filter.limit === undefined ? selection : selection.limit(filter.limit);
  }

  async function fullDefects(tx: AccessDb, condition: SQL) {
    const { users, features, defects, tasks, requirements, projectModules, requirementDocuments, auditEvents } = schema;
    const requirementFeature = alias(features, 'requirement_feature');
    const round = latestDefectRound(tx, defects.id).as('repair_round');
    const rows = await tx.select({
      defect: defects, featureCode: features.code, projectId: features.project_id, reporter: users.code,
      roundId: round.id, roundCode: round.code,
      requirementCode: requirements.code, featureProject: requirementFeature.project_id,
      moduleProject: projectModules.project_id, documentProject: requirementDocuments.project_id,
    }).from(defects)
      .innerJoin(features, eq(features.id, defects.feature_id))
      .leftJoinLateral(round, sql`true`)
      .leftJoin(users, eq(users.id, defects.reported_by))
      .leftJoin(requirements, eq(requirements.id, defects.related_requirement))
      .leftJoin(requirementFeature, eq(requirementFeature.id, requirements.feature_id))
      .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
      .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
      .where(condition).orderBy(desc(defects.id));
    if (!rows.length) return [];

    const defectIds = rows.map(row => row.defect.id);
    const reports = await tx.select({ id: auditEvents.entity_id, at: min(auditEvents.timestamp) }).from(auditEvents)
      .where(and(eq(auditEvents.entity_type, 'defect'), eq(auditEvents.action, 'defect.reported'),
        inArray(auditEvents.entity_id, defectIds))).groupBy(auditEvents.entity_id);
    const reportedAt = new Map(reports.map(row => [row.id, row.at]));
    const repairs = await tx.select({
      defectId: tasks.defect_id, task_code: tasks.code, title: tasks.title,
      creationId: creationAuditId(tx, rows.some(row => row.roundId !== null)),
      status: tasks.status, assignee_principal_code: users.code, created_at: tasks.created_at,
    }).from(tasks)
      .innerJoin(defects, eq(defects.id, tasks.defect_id))
      .innerJoin(features, eq(features.id, defects.feature_id))
      .innerJoin(repairFeature, sameProject)
      .leftJoin(users, eq(users.id, tasks.assignee_principal_id))
      .where(inArray(tasks.defect_id, defectIds)).orderBy(desc(tasks.id));
    const byDefect = new Map<bigint, typeof repairs>();
    for (const task of repairs) {
      if (task.defectId === null) continue;
      const group = byDefect.get(task.defectId);
      if (group) group.push(task);
      else byDefect.set(task.defectId, [task]);
    }

    return rows.map(({ defect, featureCode, projectId, reporter, requirementCode, featureProject, moduleProject, documentProject, roundId, roundCode }) => {
      const anchors = [featureProject, moduleProject, documentProject].filter(id => id !== null);
      return {
        defect_code: defect.code, feature_code: featureCode, title: defect.title, severity: defect.severity,
        status: defect.status, reported_by_user_code: reporter ?? '', description: defect.description,
        action_steps: defect.action_steps, expected_result: defect.expected_result, actual_result: defect.actual_result,
        evidence: JSON.parse(defect.evidence_json) as DefectEvidence[], found_in: defect.found_in,
        related_requirement_code: anchors.length && anchors.every(id => id === projectId) ? requirementCode : null,
        reported_at: reportedAt.get(defect.id) ?? null,
        round_code: roundCode,
        fix_tasks: (byDefect.get(defect.id) ?? []).map(task => ({
          task_code: task.task_code, title: task.title, status: task.status,
          current_round: currentRound(roundId, task.creationId),
          assignee_principal_code: task.assignee_principal_code, created_at: task.created_at,
        })),
      };
    });
  }

  async function listDefects(filter: DefectFilter = {}) {
    return db.transaction(async tx => {
      const visible = visibleDefectIds(tx, filter);
      return visible ? fullDefects(tx, inArray(schema.defects.id, visible)) : [];
    }, snapshot);
  }

  async function listDefectPage(filter: DefectFilter & { limit: number }, maxBytes: number) {
    const last = { has_more: false, next_offset: null };
    if (filter.defectCode) return { ...last, data: await listDefects(filter) };
    return db.transaction(async tx => {
      const { defects, tasks, features } = schema;
      const visible = visibleDefectIds(tx, { ...filter, limit: filter.limit + 1 });
      if (!visible) return { ...last, data: [] };

      // Only measure the authorized page. octet_length reads the uncompressed size
      // without sending evidence or repair titles to Node. Each repair also has
      // over 100 bytes of mandatory JSON keys and values, even with an empty title.
      const stats = tx.select({
        count: sql<number>`count(*)`.mapWith(Number).as('repair_count'),
        bytes: sql<number>`coalesce(sum(100 + octet_length(${tasks.title})), 0)`.as('repair_bytes'),
      }).from(tasks).innerJoin(repairFeature, sameProject)
        .where(eq(tasks.defect_id, defects.id)).as('repair_stats');
      const rows = await tx.select({
        id: defects.id, defect_code: defects.code, feature_code: features.code,
        title: sql<string>`left(${defects.title}, 100)`, severity: defects.severity, status: defects.status,
        fix_task_count: stats.count,
        bytes: sql<number>`${stats.bytes} + octet_length(${defects.title}) + octet_length(${defects.evidence_json})
          + octet_length(${defects.description}) + coalesce(octet_length(${defects.found_in}), 0)
          + coalesce(octet_length(${defects.action_steps}), 0) + coalesce(octet_length(${defects.expected_result}), 0)
          + coalesce(octet_length(${defects.actual_result}), 0)`.mapWith(Number),
      }).from(defects).innerJoin(features, eq(features.id, defects.feature_id))
        .innerJoinLateral(stats, sql`true`).where(inArray(defects.id, visible)).orderBy(desc(defects.id));
      const has_more = rows.length > filter.limit;
      if (has_more) rows.pop();
      const page = { has_more, next_offset: has_more ? (filter.offset ?? 0) + filter.limit : null };
      if (!rows.length) return { ...page, data: [] };
      const condition = inArray(defects.id, rows.map(row => row.id));
      // The transport checks the exact JSON size, including escaping, for borderline pages.
      if (rows.reduce((sum, row) => sum + row.bytes, 0) <= maxBytes) {
        return { ...page, data: await fullDefects(tx, condition) };
      }

      const round = latestDefectRound(tx, defects.id).as('repair_round');
      const recent = tx.select({ id: tasks.id, code: tasks.code, status: tasks.status })
        .from(tasks).innerJoin(repairFeature, sameProject)
        .where(and(eq(tasks.defect_id, defects.id), or(isNull(round.id), gt(creationAuditId(tx, true), round.id))))
        .orderBy(desc(tasks.id)).limit(3).as('recent');
      const repairs = await tx.select({ defectId: defects.id, round_code: round.code,
        task_code: recent.code, status: recent.status,
      }).from(defects).innerJoin(features, eq(features.id, defects.feature_id))
        .leftJoinLateral(round, sql`true`).leftJoinLateral(recent, sql`true`)
        .where(condition).orderBy(desc(recent.id));
      const data = rows.map(({ id, bytes: _bytes, ...row }) => {
        const linked = repairs.filter(repair => repair.defectId === id);
        const fix_tasks = linked.flatMap(({ task_code, status }) =>
          task_code && status ? [{ task_code, status, current_round: true }] : []);
        return { ...row, round_code: linked[0]?.round_code ?? null, fix_tasks };
      });
      return { ...page, data, summary_only: true as const };
    }, snapshot);
  }

  async function getEvidenceFile(code: string, index: number, principalCode: string): Promise<TaskResult<{ file_name: string; bytes: Buffer }>> {
    try {
      const principal = await findUserByCode(db, principalCode);
      const defect = await findDefectByCode(db, code);
      if (!defect) throw new DomainError('defect_not_found', '缺陷不存在');
      const [feature] = await db.select({ project_id: schema.features.project_id }).from(schema.features).where(eq(schema.features.id, defect.feature_id));
      if (!principal || !feature) throw new DomainError('defect_forbidden', '无权读取此缺陷');
      await assertProjectAccess(db, feature.project_id, principal.id);
      const evidence = (JSON.parse(defect.evidence_json) as DefectEvidence[])[index];
      if (!Number.isSafeInteger(index) || index < 0 || evidence?.kind !== 'file') throw new DomainError('defect_file_not_found', '证据文件不存在');
      const [file] = await db.select({ content: schema.defectEvidenceFiles.content_base64 }).from(schema.defectEvidenceFiles)
        .where(and(eq(schema.defectEvidenceFiles.defect_id, defect.id), eq(schema.defectEvidenceFiles.evidence_index, index)));
      if (!file) throw new DomainError('defect_file_not_found', '证据文件不存在');
      return { ok: true, data: { file_name: evidence.file_name, bytes: Buffer.from(file.content, 'base64') } };
    } catch (error) { return fail(error); }
  }

  async function transitionDefect(cmd: {
    defectCode: string;
    to: DefectStatus;
    principalCode: string;
    fixTaskCode?: string;
    expectedRoundCode?: string | null;
  }) {
    try {
      const { defects, features, tasks } = schema;
      const condition = codeCondition(defects, cmd.defectCode);
      const observedRound = latestDefectRound(db, defects.id).as('repair_round');
      const [initial] = condition ? await db.select({
        id: defects.id, status: defects.status, featureId: defects.feature_id, projectId: features.project_id,
        roundCode: observedRound.code,
      }).from(defects).leftJoin(features, eq(features.id, defects.feature_id))
        .leftJoinLateral(observedRound, sql`true`).where(condition).limit(1) : [];
      if (!initial) throw new DomainError('defect_not_found', `缺陷不存在：${cmd.defectCode}`);
      const principal = await findUserByCode(db, cmd.principalCode);
      if (!principal || principal.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`);
      const { projectId } = initial;
      if (projectId === null) throw new DomainError('feature_not_found', `功能不存在：${initial.featureId}`);

      return await db.transaction(async tx => {
        await lockAggregate(tx, 'project', projectId, true);
        await lockProjectWriteRows(tx, projectId, principal.id);
        const [defect] = await tx.select({
          id: defects.id, code: defects.code, legacy_code: defects.legacy_code, status: defects.status, feature_id: defects.feature_id,
        }).from(defects).where(eq(defects.id, initial.id)).for('update');
        if (!defect) throw new DomainError('defect_not_found', `缺陷不存在：${cmd.defectCode}`);
        const [feature] = await tx.select({ projectId: features.project_id }).from(features)
          .where(eq(features.id, defect.feature_id)).for('share');
        if (feature?.projectId !== projectId || defect.feature_id !== initial.featureId) {
          throw new DomainError('project_forbidden', '缺陷所属功能已变化，请刷新后重试。');
        }
        const member = await assertProjectAccess(tx, projectId, principal.id, 'write');
        const allowed = FLOW[defect.status] ?? [];
        // Read again after the row lock. A waiting writer can observe the same status
        // after a full retest cycle, even when its client did not send a round code.
        const [round] = await latestDefectRound(tx, defect.id);
        const roundCode = round?.code ?? null;
        if (defect.status !== initial.status || initial.roundCode !== roundCode ||
            (cmd.expectedRoundCode !== undefined && cmd.expectedRoundCode !== roundCode)) {
          throw new DomainError('defect_transition_invalid', '缺陷状态已变化，请刷新后重试。', { allowed });
        }
        if (!allowed.includes(cmd.to)) {
          throw new DomainError('defect_transition_invalid', `非法流转：${defect.status} → ${cmd.to}`, { allowed });
        }
        if (['triaged', 'closed', 'rejected'].includes(cmd.to) && !isProjectManager(member.role)) {
          throw new DomainError('defect_forbidden', `只有项目负责人或管理员可以执行 ${cmd.to}`, { principal_code: principal.code });
        }

        let fixTaskCode: string | undefined;
        if (cmd.to === 'fixing') {
          if (!cmd.fixTaskCode) throw new DomainError('fix_task_required', '开始修复前，请关联修复任务。');
          const target = codeCondition(tasks, cmd.fixTaskCode);
          const [task] = target ? await tx.select({
            code: tasks.code, source: tasks.source, defect_id: tasks.defect_id, feature_id: tasks.feature_id, status: tasks.status,
            creationId: creationAuditId(tx, Boolean(round)),
          }).from(tasks).where(target).for('share').limit(1) : [];
          if (!task) throw new DomainError('task_not_found', `修复任务不存在：${cmd.fixTaskCode}`);
          if (task.source !== 'defect-fix') {
            throw new DomainError('fix_task_source_mismatch', '修复任务的来源必须是 defect-fix', { source: task.source });
          }
          if (task.defect_id !== defect.id) {
            throw new DomainError('fix_task_defect_mismatch', '修复任务没有绑定到当前缺陷', {
              task_code: task.code, defect_code: defect.code,
            });
          }
          if (task.feature_id !== defect.feature_id) {
            const [taskFeature] = await tx.select({ projectId: features.project_id }).from(features)
              .where(eq(features.id, task.feature_id)).for('share');
            if (taskFeature?.projectId !== projectId) {
              throw new DomainError('fix_task_project_mismatch', '修复任务必须属于同一项目');
            }
          }
          if (task.status === 'cancelled') {
            throw new DomainError('fix_task_required', '所选修复任务已取消。请重新创建或选择可用的修复任务。', {
              task_code: task.code, status: task.status,
            });
          }
          if (!currentRound(round?.id, task.creationId)) {
            throw new DomainError('fix_task_required', '上轮修复未通过回归，请创建或选择本轮修复任务。');
          }
          fixTaskCode = task.code;
        }

        if (cmd.to === 'retest') {
          const linkedTasks = await tx.select({
            code: tasks.code, status: tasks.status, creationId: creationAuditId(tx, Boolean(round)),
          }).from(tasks)
            .innerJoin(features, eq(features.id, tasks.feature_id))
            .where(and(eq(tasks.defect_id, defect.id), eq(tasks.source, 'defect-fix'), eq(features.project_id, projectId)))
            .orderBy(tasks.id).for('share');
          const eligible = linkedTasks.filter(task => currentRound(round?.id, task.creationId));
          if (!eligible.some(task => task.status === 'verified' || task.status === 'closed')) {
            throw new DomainError('fix_task_not_completed', '至少一个本轮修复任务通过验收后，缺陷才能进入回归。', {
              defect_code: defect.code, task_statuses: eligible.map(task => `${task.code}:${task.status}`),
            });
          }
        }

        await tx.update(defects).set({ status: cmd.to }).where(eq(defects.id, defect.id));
        const audit = {
          entity_type: 'defect', entity_id: defect.id, legacy_entity_code: defect.legacy_code ?? undefined,
          from: defect.status, to: cmd.to, principal_id: principal.id, base_snapshot: 0,
          action: `defect.${cmd.to}`, payload: fixTaskCode ? { fix_task_code: fixTaskCode } : undefined,
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), now()));
        return { ok: true as const, data: { defect_code: defect.code, status: cmd.to } };
      });
    } catch (error) {
      return fail(error);
    }
  }

  return { reportDefect, listDefects, listDefectPage, getEvidenceFile, transitionDefect };
}

export type DefectUseCases = ReturnType<typeof createDefectUseCases>;
