import { and, eq, isNull } from 'drizzle-orm';
import {
  assertProjectAccess, listCurrentProjectMaterialCandidates, readCurrentProjectMaterialCandidate, type AccessDb,
} from '@team-synergy/application';
import type { CollabCitation } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';

/** A reference published to a project must resolve in that project's shared material catalog. */
export async function assertCollabCitations(db: AccessDb, projectCode: string, principalCode: string, citations: CollabCitation[]) {
  if (!citations.length) return;
  const [actor] = await db.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.code, principalCode),
    eq(schema.users.status, 'active'), eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at)));
  const [project] = await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.code, projectCode));
  if (!actor || !project) throw new DomainError('project_forbidden', '无权引用此项目的资料');
  await assertProjectAccess(db, project.id, actor.id, 'read');
  const sources = await listCurrentProjectMaterialCandidates(db, { projectId: project.id, revisionCodes: citations.map(item => item.source_citation) });
  for (const citation of citations) {
    const source = sources.find(item => item.sourceCitation === citation.source_citation);
    if (!source) throw new DomainError('project_forbidden', '引用不属于目标项目的可用资料');
    const excerpt = citation.excerpt;
    if (excerpt) {
      const original = await readCurrentProjectMaterialCandidate(db, source.bodyLocator);
      if (![original.metadata.title, original.metadata.summary, original.body].some(text => text?.includes(excerpt))) {
        throw new DomainError('validation_failed', '引用摘录与资料原文不一致');
      }
    }
  }
}
