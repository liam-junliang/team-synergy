import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import { DomainError } from '@team-synergy/domain';
import type { AccessDb } from './project-access.js';

export interface ResolvedTaskRequirement {
  requirement: typeof schema.requirements.$inferSelect;
  sourceRequirementRevisionId: bigint | null;
  sourceDocumentRevisionId: bigint | null;
}

export interface TaskRequirementLinkRow {
  id: bigint | null;
  requirement_id: bigint;
  source_requirement_revision_id: bigint | null;
  sort_order: number;
}

export const MAX_TASK_LINKED_REQUIREMENTS = 50;

export function normalizeTaskRequirementCodes(
  requirementCode?: string | null,
  requirementCodes?: string[],
): string[] | undefined {
  if (requirementCode === undefined && requirementCodes === undefined) return undefined;
  const raw = [
    ...(typeof requirementCode === 'string' && requirementCode.trim() ? [requirementCode.trim()] : []),
    ...(requirementCodes ?? []).map((code) => code.trim()).filter(Boolean),
  ];
  const deduped = [...new Set(raw)];
  if (deduped.length > MAX_TASK_LINKED_REQUIREMENTS) {
    throw new DomainError('validation_failed', `单个任务最多关联 ${MAX_TASK_LINKED_REQUIREMENTS} 条需求`);
  }
  return deduped;
}

export async function assertTaskRequirementInProject(
  db: AccessDb,
  requirement: typeof schema.requirements.$inferSelect,
  projectId: bigint,
): Promise<void> {
  const [feature, module, document] = await Promise.all([
    requirement.feature_id === null
      ? undefined
      : db.select().from(schema.features).where(eq(schema.features.id, requirement.feature_id)).limit(1).then((rows) => rows[0]),
    requirement.module_id === null
      ? undefined
      : db.select().from(schema.projectModules).where(eq(schema.projectModules.id, requirement.module_id)).limit(1).then((rows) => rows[0]),
    requirement.document_id === null
      ? undefined
      : db.select().from(schema.requirementDocuments).where(eq(schema.requirementDocuments.id, requirement.document_id)).limit(1).then((rows) => rows[0]),
  ]);
  const projectIds = [feature?.project_id, module?.project_id, document?.project_id].filter((id): id is bigint => id !== undefined);
  if (!projectIds.length || projectIds.some((id) => id !== projectId)) {
    throw new DomainError('requirement_cross_project', '关联的需求必须属于当前项目');
  }
}

export async function resolveTaskRequirementsForProject(
  db: AccessDb,
  projectId: bigint,
  codes: string[],
): Promise<ResolvedTaskRequirement[]> {
  if (codes.length === 0) return [];
  const resolved: ResolvedTaskRequirement[] = [];
  for (const code of codes) {
    const [requirement] = await db.select().from(schema.requirements).where(eq(schema.requirements.code, code)).limit(1);
    if (!requirement) {
      throw new DomainError('requirement_not_found', `需求不存在：${code}`);
    }
    await assertTaskRequirementInProject(db, requirement, projectId);
    const [sourceRequirementRevision] = await db.select().from(schema.requirementRevisions).where(and(
      eq(schema.requirementRevisions.requirement_id, requirement.id),
      eq(schema.requirementRevisions.revision, requirement.current_revision),
    )).limit(1);
    let sourceDocumentRevisionId: bigint | null = null;
    if (requirement.document_id !== null) {
      const [document] = await db.select().from(schema.requirementDocuments)
        .where(eq(schema.requirementDocuments.id, requirement.document_id)).limit(1);
      if (document) {
        const [sourceDocumentRevision] = await db.select().from(schema.requirementDocumentRevisions).where(and(
          eq(schema.requirementDocumentRevisions.document_id, document.id),
          eq(schema.requirementDocumentRevisions.revision, document.current_revision),
        )).limit(1);
        sourceDocumentRevisionId = sourceDocumentRevision?.id ?? null;
      }
    }
    resolved.push({
      requirement,
      sourceRequirementRevisionId: sourceRequirementRevision?.id ?? null,
      sourceDocumentRevisionId,
    });
  }
  return resolved;
}

export async function listTaskRequirementLinks(
  db: AccessDb,
  task: Pick<typeof schema.tasks.$inferSelect, 'id' | 'requirement_id' | 'source_requirement_revision_id'>,
): Promise<TaskRequirementLinkRow[]> {
  const rows = await db.select({
    id: schema.taskRequirements.id,
    requirement_id: schema.taskRequirements.requirement_id,
    source_requirement_revision_id: schema.taskRequirements.source_requirement_revision_id,
    sort_order: schema.taskRequirements.sort_order,
  }).from(schema.taskRequirements)
    .where(eq(schema.taskRequirements.task_id, task.id))
    .orderBy(asc(schema.taskRequirements.sort_order), asc(schema.taskRequirements.id));

  if (rows.length > 0) {
    if (task.requirement_id !== null && !rows.some((row) => row.requirement_id === task.requirement_id)) {
      return [
        {
          id: null,
          requirement_id: task.requirement_id,
          source_requirement_revision_id: task.source_requirement_revision_id,
          sort_order: -1,
        },
        ...rows,
      ];
    }
    return rows;
  }

  if (task.requirement_id !== null) {
    return [{
      id: null,
      requirement_id: task.requirement_id,
      source_requirement_revision_id: task.source_requirement_revision_id,
      sort_order: 0,
    }];
  }
  return [];
}

export async function findTasksForRequirement(db: AccessDb, requirementId: bigint) {
  const [directRows, linkRows] = await Promise.all([
    db.select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.requirement_id, requirementId)),
    db.select({ id: schema.taskRequirements.task_id }).from(schema.taskRequirements)
      .where(eq(schema.taskRequirements.requirement_id, requirementId)),
  ]);
  const taskIds = [...new Set([...directRows.map((row) => row.id), ...linkRows.map((row) => row.id)])];
  if (taskIds.length === 0) return [];
  return db.select().from(schema.tasks)
    .where(inArray(schema.tasks.id, taskIds))
    .orderBy(desc(schema.tasks.created_at), desc(schema.tasks.id));
}

export async function countTasksByRequirementIds(db: AccessDb, requirementIds: bigint[]): Promise<Map<bigint, number>> {
  const counts = new Map<bigint, number>();
  if (requirementIds.length === 0) return counts;
  const [directRows, linkRows] = await Promise.all([
    db.select({ task_id: schema.tasks.id, requirement_id: schema.tasks.requirement_id }).from(schema.tasks)
      .where(inArray(schema.tasks.requirement_id, requirementIds)),
    db.select({ task_id: schema.taskRequirements.task_id, requirement_id: schema.taskRequirements.requirement_id })
      .from(schema.taskRequirements)
      .where(inArray(schema.taskRequirements.requirement_id, requirementIds)),
  ]);
  const seen = new Map<bigint, Set<bigint>>();
  const add = (requirementId: bigint | null, taskId: bigint) => {
    if (requirementId === null) return;
    let set = seen.get(requirementId);
    if (!set) {
      set = new Set();
      seen.set(requirementId, set);
    }
    set.add(taskId);
  };
  for (const row of directRows) add(row.requirement_id, row.task_id);
  for (const row of linkRows) add(row.requirement_id, row.task_id);
  for (const [reqId, set] of seen.entries()) counts.set(reqId, set.size);
  return counts;
}
