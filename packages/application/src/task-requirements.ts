import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema } from '@team-synergy/persistence';
import { DomainError } from '@team-synergy/domain';
import type { loadRequirementBaseline } from './baseline-use-cases.js';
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
  source_document_revision_id: bigint | null;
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

function assertRequirementProject(
  row: { featureProject: bigint | null; moduleProject: bigint | null; documentProject: bigint | null },
  projectId: bigint,
) {
  const projects = [row.featureProject, row.moduleProject, row.documentProject].filter(id => id !== null);
  if (!projects.length || projects.some(id => id !== projectId)) {
    throw new DomainError('requirement_cross_project', '关联的需求必须属于当前项目');
  }
}

export async function resolveTaskRequirementsForProject(
  db: AccessDb,
  projectId: bigint,
  codes: string[],
): Promise<ResolvedTaskRequirement[]> {
  if (codes.length === 0) return [];
  const { requirements, features, projectModules, requirementDocuments, requirementRevisions, requirementDocumentRevisions } = schema;
  const rows = await db.select({
    requirement: requirements,
    featureProject: features.project_id,
    moduleProject: projectModules.project_id,
    documentProject: requirementDocuments.project_id,
    sourceRequirementRevisionId: requirementRevisions.id,
    sourceDocumentRevisionId: requirementDocumentRevisions.id,
  }).from(requirements)
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
    .leftJoin(requirementRevisions, and(
      eq(requirementRevisions.requirement_id, requirements.id),
      eq(requirementRevisions.revision, requirements.current_revision),
    ))
    .leftJoin(requirementDocumentRevisions, and(
      eq(requirementDocumentRevisions.document_id, requirementDocuments.id),
      eq(requirementDocumentRevisions.revision, requirementDocuments.current_revision),
    ))
    .where(inArray(requirements.code, codes));

  // The first requested code is the primary requirement. Preserve both that order and the first validation error.
  const byCode = new Map(rows.map(row => [row.requirement.code, row]));
  return codes.map(code => {
    const row = byCode.get(code);
    if (!row) throw new DomainError('requirement_not_found', `需求不存在：${code}`);
    assertRequirementProject(row, projectId);
    const { requirement, sourceRequirementRevisionId, sourceDocumentRevisionId } = row;
    return { requirement, sourceRequirementRevisionId, sourceDocumentRevisionId };
  });
}

export async function resolveFrozenTaskRequirements(
  tx: AccessDb,
  loaded: NonNullable<Awaited<ReturnType<typeof loadRequirementBaseline>>>,
  ids: bigint[],
) {
  if (ids.length === 0) return [];
  const { requirements, features, projectModules, requirementDocuments, requirementRevisions, requirementBaselineItems } = schema;
  // Acquire shared locks in the same order for every caller. Read scope again after any lock wait.
  await tx.select({ id: requirements.id }).from(requirements).where(inArray(requirements.id, ids))
    .orderBy(asc(requirements.id)).for('share');
  const rows = await tx.select({
    requirement: requirements,
    featureProject: features.project_id,
    moduleProject: projectModules.project_id,
    documentProject: requirementDocuments.project_id,
    revisionId: requirementRevisions.id,
    revisionCode: requirementRevisions.code,
    revision: requirementRevisions.revision,
  }).from(requirements)
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
    .leftJoin(requirementBaselineItems, and(
      eq(requirementBaselineItems.baseline_id, loaded.row.id),
      eq(requirementBaselineItems.requirement_id, requirements.id),
    ))
    .leftJoin(requirementRevisions, and(
      eq(requirementRevisions.requirement_id, requirements.id),
      eq(requirementRevisions.id, requirementBaselineItems.requirement_revision_id),
    ))
    .where(inArray(requirements.id, ids));
  const byId = new Map(rows.map(row => [row.requirement.id, row]));
  const snapshots = new Map(loaded.baseline.requirements.map(entry => [entry.requirement_code, entry]));
  return ids.map(id => {
    const row = byId.get(id);
    const snapshot = row && snapshots.get(row.requirement.code);
    if (!row || !snapshot) throw new DomainError('baseline_requirement_missing', '基线未包含此任务关联的需求');
    assertRequirementProject(row, loaded.row.project_id);
    if (row.revisionId === null || row.revisionCode !== snapshot.revision_code || row.revision !== snapshot.revision) {
      throw new DomainError('baseline_revision_mismatch', '需求基线引用的修订与快照不一致');
    }
    // Baselines freeze requirement revisions, without pinning the current document head.
    return { requirement: row.requirement, sourceRequirementRevisionId: row.revisionId, sourceDocumentRevisionId: null };
  });
}

export async function insertTaskRequirementLinks(tx: AccessDb, taskId: bigint, entries: ResolvedTaskRequirement[], createdAt: string) {
  if (!entries.length) return;
  await tx.insert(schema.taskRequirements).values(entries.map((entry, index) => ({
    task_id: taskId,
    requirement_id: entry.requirement.id,
    source_requirement_revision_id: entry.sourceRequirementRevisionId,
    source_document_revision_id: entry.sourceDocumentRevisionId,
    sort_order: index,
    created_at: createdAt,
  })));
}

export async function listTaskRequirementLinks(
  db: AccessDb,
  task: Pick<typeof schema.tasks.$inferSelect, 'id' | 'requirement_id' | 'source_requirement_revision_id' | 'source_document_revision_id' | 'requirement_baseline_id'>,
): Promise<TaskRequirementLinkRow[]> {
  const rows = await db.select({
    id: schema.taskRequirements.id,
    requirement_id: schema.taskRequirements.requirement_id,
    source_requirement_revision_id: schema.taskRequirements.source_requirement_revision_id,
    source_document_revision_id: schema.taskRequirements.source_document_revision_id,
    sort_order: schema.taskRequirements.sort_order,
  }).from(schema.taskRequirements)
    .where(eq(schema.taskRequirements.task_id, task.id))
    .orderBy(asc(schema.taskRequirements.sort_order), asc(schema.taskRequirements.id));

  // 0078 and earlier stored a document revision only on the primary task. Keep that fact,
  // but never infer another link's historical version from the document's current head.
  const primary = task.requirement_id;
  const links: TaskRequirementLinkRow[] = rows;
  if (primary !== null && !links.some(row => row.requirement_id === primary)) {
    links.unshift({ id: null, requirement_id: primary, source_requirement_revision_id: task.source_requirement_revision_id,
      source_document_revision_id: null, sort_order: links.length ? -1 : 0 });
  }
  return links.map(row => ({
    ...row,
    source_document_revision_id: task.requirement_baseline_id !== null ? null
      : row.source_document_revision_id ?? (row.requirement_id === primary ? task.source_document_revision_id : null),
  }));
}

/** Read the task's actual sources. A pinned document stays with its historical revision even
 * if the requirement is later attached to another document in the same project. */
export async function loadTaskRequirementSources(
  db: AccessDb, projectId: bigint, links: TaskRequirementLinkRow[], unpinned: 'latest' | 'current' = 'latest',
) {
  const { requirements, features, projectModules, requirementDocuments: documents,
    requirementDocumentRevisions: documentRevisions, requirementRevisions } = schema;
  const documentFields = { id: documents.id, code: documents.code, state: documents.state, current_revision: documents.current_revision };
  const rows = links.length ? await db.select({
    requirement: requirements, featureProject: features.project_id, moduleProject: projectModules.project_id,
    documentProject: documents.project_id, document: documentFields,
  }).from(requirements)
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(documents, eq(documents.id, requirements.document_id))
    .where(inArray(requirements.id, links.map(link => link.requirement_id))) : [];
  for (const row of rows) assertRequirementProject(row, projectId);
  const heads = new Map(rows.map(row => [row.requirement.id, row]));

  const pinnedIds = links.flatMap(link => link.source_requirement_revision_id === null ? [] : [link.source_requirement_revision_id]);
  const latestIds = links.filter(link => link.source_requirement_revision_id === null).map(link => link.requirement_id);
  const pinned = pinnedIds.length ? await db.select().from(requirementRevisions)
    .where(inArray(requirementRevisions.id, pinnedIds)) : [];
  // Legacy task details display the newest revision. A handover must match the declared head.
  const revisions = new Map(pinned.map(row => [row.requirement_id, row]));
  if (latestIds.length) {
    const match = inArray(requirementRevisions.requirement_id, latestIds);
    const fallback = unpinned === 'current'
      ? (await db.select({ revision: requirementRevisions }).from(requirementRevisions).innerJoin(requirements,
          and(eq(requirements.id, requirementRevisions.requirement_id), eq(requirements.current_revision, requirementRevisions.revision)))
          .where(match)).map(row => row.revision)
      : await db.selectDistinctOn([requirementRevisions.requirement_id]).from(requirementRevisions)
          .where(match).orderBy(requirementRevisions.requirement_id, desc(requirementRevisions.revision));
    for (const row of fallback) revisions.set(row.requirement_id, row);
  }

  const documentIds = [...new Set(links.flatMap(link => link.source_document_revision_id === null ? [] : [link.source_document_revision_id]))];
  const pins = documentIds.length ? await db.select({
    document: documentFields, documentRevision: { id: documentRevisions.id, document_id: documentRevisions.document_id, revision: documentRevisions.revision },
  }).from(documentRevisions).innerJoin(documents, eq(documents.id, documentRevisions.document_id))
    .where(and(eq(documents.project_id, projectId), inArray(documentRevisions.id, documentIds))) : [];
  const documentsByRevision = new Map(pins.map(pin => [pin.documentRevision.id, pin]));
  return links.map(link => {
    const head = heads.get(link.requirement_id);
    if (!head) throw new DomainError('context_source_missing', '任务关联的需求已不可用');
    const revision = revisions.get(link.requirement_id) ?? null;
    if (link.source_requirement_revision_id !== null && revision?.id !== link.source_requirement_revision_id) {
      throw new DomainError('context_source_missing', '任务固定的需求版本不存在或归属已变化');
    }
    const pin = link.source_document_revision_id !== null ? documentsByRevision.get(link.source_document_revision_id) : undefined;
    if (link.source_document_revision_id !== null && !pin) {
      throw new DomainError('context_source_missing', '任务固定的文档版本不存在或已移出当前项目');
    }
    return { link, requirement: head.requirement, revision,
      document: pin?.document ?? head.document, documentRevision: pin?.documentRevision ?? null };
  });
}

// A legacy primary link can also occur in task_requirements. UNION counts each pair only once.
function tasksByRequirement(db: AccessDb, target: bigint[] | string) {
  const { tasks, taskRequirements, requirements, features, projectModules, requirementDocuments } = schema;
  const requirementIds = typeof target === 'string'
    ? db.select({ id: requirements.id }).from(requirements).where(eq(requirements.code, target))
    : target;
  const links = db.select({ taskId: tasks.id, requirementId: tasks.requirement_id }).from(tasks)
    .where(inArray(tasks.requirement_id, requirementIds))
    .union(db.select({ taskId: taskRequirements.task_id, requirementId: taskRequirements.requirement_id })
      .from(taskRequirements).where(inArray(taskRequirements.requirement_id, requirementIds)))
    .as('candidate_links');
  // A historic link may outlive its project assignment. Check every declared parent as in assertRequirementProject.
  const taskFeature = alias(features, 'task_feature');
  return db.select({ taskId: links.taskId, requirementId: links.requirementId }).from(links)
    .innerJoin(tasks, eq(tasks.id, links.taskId))
    .innerJoin(taskFeature, eq(taskFeature.id, tasks.feature_id))
    .innerJoin(requirements, eq(requirements.id, links.requirementId))
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
    .where(and(
      or(isNotNull(requirements.feature_id), isNotNull(requirements.module_id), isNotNull(requirements.document_id)),
      or(isNull(requirements.feature_id), eq(features.project_id, taskFeature.project_id)),
      or(isNull(requirements.module_id), eq(projectModules.project_id, taskFeature.project_id)),
      or(isNull(requirements.document_id), eq(requirementDocuments.project_id, taskFeature.project_id)),
    )).as('task_links');
}

export function taskIdsForRequirement(db: AccessDb, code: string) {
  const links = tasksByRequirement(db, code);
  return db.select({ id: links.taskId }).from(links);
}

export async function findTasksForRequirement(db: AccessDb, requirementId: bigint) {
  const links = tasksByRequirement(db, [requirementId]);
  const rows = await db.select({ task: schema.tasks }).from(schema.tasks)
    .innerJoin(links, eq(links.taskId, schema.tasks.id))
    .orderBy(desc(schema.tasks.created_at), desc(schema.tasks.id));
  return rows.map(row => row.task);
}

export async function countTasksByRequirementIds(db: AccessDb, requirementIds: bigint[]): Promise<Map<bigint, number>> {
  const counts = new Map<bigint, number>();
  if (requirementIds.length === 0) return counts;
  const links = tasksByRequirement(db, requirementIds);
  const rows = await db.select({ requirementId: links.requirementId, total: count() })
    .from(links).groupBy(links.requirementId);
  for (const row of rows) if (row.requirementId !== null) counts.set(row.requirementId, row.total);
  return counts;
}
