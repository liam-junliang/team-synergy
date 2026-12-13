import { lockTaskProject } from './aggregate-lock.js';
import { and, eq } from 'drizzle-orm';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError, toAuditEvent } from '@team-synergy/domain';
import { loadRequirementBaseline } from './baseline-use-cases.js';
import { assertNoPendingHandover } from './execution-guard.js';
import { createPublicCode } from './public-code.js';
import { fail, insertAudit, now } from './task-service.js';
import { assertProjectAccess, effectiveProjectMember, isProjectManager } from './project-access.js';
import { listTaskRequirementLinks, resolveFrozenTaskRequirements } from './task-requirements.js';

/** A baseline is an execution contract, so it can only be selected before any Run. */
export function createTaskBaselineUseCases(db: Db) {
  return {
    async bind(command: { taskCode: string; baselineCode: string; principalCode: string; baseSnapshot: number }) {
      try {
        const data = await db.transaction(async tx => {
          await lockTaskProject(tx, command.taskCode);
          const [task] = await tx.select().from(schema.tasks).where(eq(schema.tasks.code, command.taskCode)).for('update').limit(1);
          if (!task) throw new DomainError('task_not_found', '任务不存在');
          const [feature] = await tx.select().from(schema.features).where(eq(schema.features.id, task.feature_id)).limit(1);
          const [principal] = await tx.select().from(schema.users).where(eq(schema.users.code, command.principalCode)).for('share').limit(1);
          const [project] = feature ? await tx.select().from(schema.projects).where(eq(schema.projects.id, feature.project_id)).limit(1) : [];
          const member = project && principal ? await effectiveProjectMember(tx, project.id, principal.id) : undefined;
          if (!project || project.status !== 'active' || principal?.status !== 'active' || !isProjectManager(member?.role)) {
            throw new DomainError('baseline_forbidden', '只有项目负责人或管理员可以绑定需求基线');
          }
          await assertProjectAccess(tx, project.id, principal.id, 'manage');
          if (task.base_snapshot !== command.baseSnapshot) throw new DomainError('base_snapshot_mismatch', '任务已变化，请刷新后重试');
          await assertNoPendingHandover(tx, task.id);
          const [run] = await tx.select({ id: schema.runs.id }).from(schema.runs).where(eq(schema.runs.task_id, task.id)).limit(1);
          if (!['draft', 'ready', 'assigned'].includes(task.status) || run) {
            throw new DomainError('baseline_task_started', '任务开始执行后不能更换需求基线，请创建后续任务');
          }
          const loaded = await loadRequirementBaseline(tx, project.id, command.baselineCode);
          if (!loaded) throw new DomainError('baseline_not_found', '需求基线不存在或不属于此项目');
          const links = await listTaskRequirementLinks(tx, task);
          const frozen = await resolveFrozenTaskRequirements(tx, loaded, links.map(link => link.requirement_id));
          const revisions = new Map(frozen.map(item => [item.requirement.id, item.sourceRequirementRevisionId]));
          const revisionId = task.requirement_id === null ? task.source_requirement_revision_id : revisions.get(task.requirement_id);
          if ((task.source_requirement_revision_id !== null && task.source_requirement_revision_id !== revisionId)
              || links.some(link => link.source_requirement_revision_id !== null && link.source_requirement_revision_id !== revisions.get(link.requirement_id))) {
            throw new DomainError('baseline_revision_mismatch', '基线需求版本与任务固定的修订不一致，请选择匹配基线或创建后续任务');
          }
          if (task.requirement_baseline_id === loaded.row.id) return {
            task_code: task.code, requirement_baseline_code: loaded.baseline.baseline_code, base_snapshot: task.base_snapshot,
          };
          await tx.update(schema.tasks).set({
            requirement_baseline_id: loaded.row.id, source_requirement_revision_id: revisionId,
            source_document_revision_id: null, base_snapshot: task.base_snapshot + 1,
          }).where(eq(schema.tasks.id, task.id));
          if (links.some(link => link.id !== null)) {
            const { taskRequirements, requirementBaselineItems } = schema;
            await tx.update(taskRequirements).set({ source_requirement_revision_id: requirementBaselineItems.requirement_revision_id, source_document_revision_id: null })
              .from(requirementBaselineItems).where(and(
                eq(taskRequirements.task_id, task.id),
                eq(requirementBaselineItems.baseline_id, loaded.row.id),
                eq(requirementBaselineItems.requirement_id, taskRequirements.requirement_id),
              ));
          }
          await insertAudit(tx, toAuditEvent({ principal_id: principal.id,
            entity_type: 'task', entity_id: task.id, base_snapshot: task.base_snapshot, action: 'task.baseline_bound',
            payload: { requirement_baseline_code: loaded.baseline.baseline_code, previous_baseline_id: task.requirement_baseline_id?.toString() ?? null,
              content_hash: loaded.baseline.content_hash } }, createPublicCode(), now()));
          return { task_code: task.code, requirement_baseline_code: loaded.baseline.baseline_code, base_snapshot: task.base_snapshot + 1 };
        });
        return { ok: true as const, data };
      } catch (error) { return fail(error); }
    },
  };
}
