import { and, desc, eq, exists, inArray, isNull, lte, or } from 'drizzle-orm';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';

type ReviewDb = Pick<Db, 'select'>;
const { artifacts, auditEvents, evidences, runs, taskWebReviews, taskWebSubmissions } = schema;
const artifactFields = { id: artifacts.id, code: artifacts.code, uri: artifacts.uri, content_hash: artifacts.content_hash };

export type Submission = {
  artifact: Pick<typeof artifacts.$inferSelect, keyof typeof artifactFields>;
  authorId: bigint;
  registrarId: bigint;
  eventId: bigint | null;
};

function latestTaskSubmissionEvent(db: ReviewDb, taskId: bigint) {
  return db.select({ id: auditEvents.id, run_id: auditEvents.run_id, base_snapshot: auditEvents.base_snapshot, timestamp: auditEvents.timestamp })
    .from(auditEvents).where(and(eq(auditEvents.entity_type, 'task'),
      eq(auditEvents.entity_id, taskId), eq(auditEvents.action, 'task.submitted')))
    .orderBy(desc(auditEvents.id)).limit(1);
}

/** Web and native reviewers must see the same submission, even after a task changes projects. */
export async function currentSubmission(db: ReviewDb, taskId: bigint, projectId: bigint) {
  const [event] = await latestTaskSubmissionEvent(db, taskId);
  return submissionForEvent(db, taskId, projectId, event);
}

async function submissionForEvent(db: ReviewDb, taskId: bigint, projectId: bigint,
  event: Awaited<ReturnType<typeof latestTaskSubmissionEvent>>[number] | undefined): Promise<Submission | undefined> {
  const published = and(eq(artifacts.task_id, taskId), eq(artifacts.project_id, projectId), eq(artifacts.published, true));
  const checked = and(eq(evidences.task_id, taskId), eq(evidences.type, 'self_test'), eq(evidences.result, 'pass'));
  if (event && event.run_id === null) {
    const [record] = await db.select({ artifact: artifactFields,
      authorId: taskWebSubmissions.author_principal_id, registrarId: taskWebSubmissions.registrar_principal_id }).from(taskWebSubmissions)
      .innerJoin(artifacts, eq(artifacts.id, taskWebSubmissions.artifact_id))
      .innerJoin(evidences, and(eq(evidences.id, taskWebSubmissions.evidence_id), checked))
      .where(and(eq(taskWebSubmissions.task_id, taskId), eq(taskWebSubmissions.submission_snapshot, event.base_snapshot + 1),
        published)).limit(1);
    if (!record) return;
    return { ...record, eventId: event.id };
  }
  const [pinned] = await db.select({ artifactId: taskWebReviews.artifact_id }).from(taskWebReviews)
    .where(and(eq(taskWebReviews.task_id, taskId), pinnedEvent(event?.id ?? null))).orderBy(desc(taskWebReviews.id)).limit(1);
  const [record] = await db.select({ artifact: artifactFields, authorId: runs.principal_id }).from(artifacts)
    .innerJoin(runs, eq(runs.id, artifacts.run_id))
    .where(and(published, eq(runs.task_id, taskId), eq(runs.status, 'completed'),
      event?.run_id != null ? eq(runs.id, event.run_id) : eq(runs.profile, 'builder'),
      pinned ? eq(artifacts.id, pinned.artifactId) : undefined,
      event ? or(isNull(artifacts.published_at), lte(artifacts.published_at, event.timestamp)) : undefined,
      exists(db.select({ id: evidences.id }).from(evidences).where(and(checked, eq(evidences.run_id, runs.id))))))
    .orderBy(desc(artifacts.id)).limit(1);
  if (record) return { ...record, registrarId: record.authorId, eventId: event?.id ?? null };
}

export function pinnedEvent(eventId: bigint | null) {
  return eventId === null ? isNull(taskWebReviews.submission_event_id) : eq(taskWebReviews.submission_event_id, eventId);
}

/** Both native verifier entry points call this while holding the task and feature locks. */
export async function assertNativeReviewAvailable(db: ReviewDb, taskId: bigint, projectId: bigint, reviewerId: bigint, action: 'claim' | 'verify') {
  const [event] = await latestTaskSubmissionEvent(db, taskId);
  if (!event && action === 'claim') {
    // Legacy submitted tasks without a recorded delivery may start a run, but cannot pass verification.
    const [record] = await db.select({ id: artifacts.id }).from(artifacts).where(eq(artifacts.task_id, taskId)).limit(1);
    if (!record) return;
  }
  const submission = await submissionForEvent(db, taskId, projectId, event);
  if (!submission) throw new DomainError('task_review_submission_missing', '当前提交缺少可核验的产物和自测记录');
  if (event?.run_id === null && submission.authorId === reviewerId) {
    throw new DomainError('task_review_self', '交付成果需要其他项目成员独立验收');
  }
  const [webReview] = await db.select({ id: taskWebReviews.id }).from(taskWebReviews)
    .where(and(eq(taskWebReviews.task_id, taskId), inArray(taskWebReviews.status, ['assigned', 'in_progress', 'needs_evidence']),
      eq(taskWebReviews.artifact_id, submission.artifact.id), pinnedEvent(submission.eventId))).limit(1);
  if (webReview) throw new DomainError('task_review_assigned', '当前提交已进入网页验收，请继续或由负责人改派');
}
