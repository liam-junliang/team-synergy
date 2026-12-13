import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { TaskFinishReviewCommandSchema, type Evidence, type TaskWebDeliveryCommand } from '@team-synergy/contracts';
import { assertAuditedChange, assertEvidenceForStatus, DomainError, toAuditEvent, transitionOrThrow } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockTaskProject } from './aggregate-lock.js';
import { assertNoPendingHandover } from './execution-guard.js';
import { assertProjectAccess, isProjectManager } from './project-access.js';
import { accessibleProjects } from './project-membership.js';
import { codeCondition, createPublicCode, findUserByCode } from './public-code.js';
import { checkedTaskAcceptance, insertAudit, parseStringArray, taskDependencyIssue } from './task-service.js';
import { loadTaskInspection, type TaskInspection } from './task-web-execution.js';
import { currentSubmission, pinnedEvent, type Submission } from './task-web-review-guard.js';
import { authorizeTaskWrite, type TaskWriteOrigin } from './task-write-authorization.js';

const { artifacts, evidences, features, projects, runs, tasks, taskWebReviews, taskWebSubmissions, users } = schema;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Task = typeof tasks.$inferSelect;
type Actor = Pick<typeof users.$inferSelect, 'id' | 'code'>;
type DeliveryCommand = Extract<TaskWebDeliveryCommand, { action: 'record_delivery' | 'supplement_evidence' }>;
type ReviewAction = Exclude<TaskWebDeliveryCommand, DeliveryCommand>;
type ActionSource = 'web' | 'mcp' | 'cli';
const liveStatuses = ['active', 'suspended', 'preparing'] as const;
const manualDeliveryStates: ReadonlySet<Task['status']> = new Set(['assigned', 'running', 'self_tested']);

async function lockDeliveryScope(db: Tx, taskCode: string, principalCode: string, reviewerCode?: string) {
  const identity = codeCondition(users, principalCode);
  // Lock both accounts in the same order as execution changes, before checking membership.
  const people = identity ? await db.select({ id: users.id, code: users.code, acting: sql<boolean>`${identity}` }).from(users)
    .where(or(identity, reviewerCode ? eq(users.code, reviewerCode) : undefined))
    .orderBy(asc(users.id)).for('share') : [];
  const actor = people.find(person => person.acting);
  if (!actor) throw new DomainError('user_not_found', '当前用户不存在');
  const reviewer = people.find(person => person.code === reviewerCode);
  // Pin the project before waiting for the task, in the same order as other task writes.
  const [link] = await db.select({ taskId: tasks.id, featureId: features.id, projectId: projects.id }).from(tasks)
    .innerJoin(features, eq(features.id, tasks.feature_id)).innerJoin(projects, eq(projects.id, features.project_id))
    .where(eq(tasks.code, taskCode)).limit(1).for('share', { of: projects });
  if (!link) throw new DomainError('task_not_found', '任务不存在');
  const [feature] = await db.select({ id: features.id }).from(features)
    .where(and(eq(features.id, link.featureId), eq(features.project_id, link.projectId))).for('share');
  if (!feature) throw new DomainError('project_forbidden', '所选功能已不属于当前项目。');
  const [task] = await db.select().from(tasks).where(eq(tasks.id, link.taskId)).limit(1).for('update');
  if (!task || task.feature_id !== link.featureId) throw new DomainError('task_not_found', '任务不存在或所属功能已变化');
  const access = await assertProjectAccess(db, link.projectId, actor.id, 'write');
  return { actor, reviewer, task, projectId: link.projectId, role: access.role };
}

async function currentReview(db: Tx | Db, taskId: bigint, submission: Submission | undefined) {
  if (!submission) return;
  // A reassignment keeps the original request. A later supplement ends it even on the same artifact.
  const [row] = await db.select({
    review: taskWebReviews,
    request: { code: evidences.code, refs: evidences.acceptance_refs, report: evidences.report_uri, summary: evidences.summary },
  }).from(taskWebReviews).leftJoin(evidences, and(
    eq(taskWebReviews.status, 'needs_evidence'), eq(evidences.id, taskWebReviews.evidence_id),
    eq(evidences.task_id, taskWebReviews.task_id), eq(evidences.type, 'verifier_review'), eq(evidences.result, 'inconclusive'),
  )).where(and(eq(taskWebReviews.task_id, taskId), eq(taskWebReviews.artifact_id, submission.artifact.id),
    pinnedEvent(submission.eventId))).orderBy(desc(taskWebReviews.id)).limit(1);
  return row && { ...row.review, request: row.request };
}

function outstandingRuns(db: Tx | Db, taskId: bigint) {
  return db.select({ id: runs.id, code: runs.code, profile: runs.profile, principalId: runs.principal_id }).from(runs)
    .where(and(eq(runs.task_id, taskId), inArray(runs.status, liveStatuses)));
}

async function authorForDelivery(tx: Tx, projectId: bigint, task: Task, actor: Actor, manager: boolean, requestedCode?: string) {
  if (!manager && requestedCode && requestedCode !== actor.code) {
    throw new DomainError('task_delivery_author_forbidden', '只有项目管理者可以登记他人的交付');
  }
  const [author] = requestedCode
    ? [await findUserByCode(tx, requestedCode)]
    : task.assignee_principal_id
      ? await tx.select().from(users).where(eq(users.id, task.assignee_principal_id)).limit(1)
      : [actor];
  if (!author) throw new DomainError('task_delivery_author_missing', '请选择可确认的成果作者');
  if (!manager || task.assignee_principal_id !== author.id) {
    const [pastRun] = manager
      ? await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.task_id, task.id), eq(runs.principal_id, author.id), eq(runs.profile, 'builder'))).limit(1)
      : [];
    if (!pastRun) await assertProjectAccess(tx, projectId, author.id, 'write');
  }
  return author;
}

async function appendEvidence(tx: Tx, task: Task, evidence: Evidence) {
  const [row] = await tx.insert(evidences).values({
    code: evidence.evidence_code, task_id: task.id, run_id: null,
    type: evidence.type, result: evidence.result, acceptance_refs: JSON.stringify(evidence.acceptance_refs),
    summary: evidence.summary, report_uri: evidence.report_uri, recorded_at: evidence.recorded_at,
  }).returning({ id: evidences.id });
  if (!row) throw new DomainError('internal_error', '未能保存任务证据');
  return row.id;
}

async function recordChange(tx: Tx, task: Task, actor: Actor, action: string, status: Task['status'], payload: Record<string, unknown>, advanceEpoch = false) {
  const nextSnapshot = task.base_snapshot + 1;
  await tx.update(tasks).set({ status, base_snapshot: nextSnapshot, execution_epoch: task.execution_epoch + (advanceEpoch ? 1 : 0) })
    .where(eq(tasks.id, task.id));
  const audit = { entity_type: 'task', entity_id: task.id, legacy_entity_code: task.legacy_code ?? undefined,
    principal_id: actor.id, from: task.status, to: status, base_snapshot: task.base_snapshot, action,
    payload };
  assertAuditedChange(audit);
  await insertAudit(tx, toAuditEvent(audit, createPublicCode(), new Date().toISOString()));
  return { task_code: task.code, status, base_snapshot: nextSnapshot };
}

function requireIndependence(submission: Submission, reviewerId: bigint) {
  if (submission.authorId === reviewerId) {
    throw new DomainError('task_review_self', '交付成果需要其他项目成员独立验收');
  }
}

function requireSubmission(submission: Submission, code: string) {
  if (code !== submission.artifact.code) {
    throw new DomainError('task_review_submission_changed', '交付版本已变化，请重新核对产物和验收证据');
  }
}

async function recordDelivery(tx: Tx, task: Task, actor: Actor, projectId: bigint, manager: boolean, command: DeliveryCommand, source: ActionSource) {
  if (!manager && task.assignee_principal_id !== actor.id) throw new DomainError('task_delivery_forbidden', '只有当前执行人或项目管理者可以登记交付');
  const { refs } = checkedTaskAcceptance(task.acceptance, command.acceptance_refs, true);
  if (task.status === 'assigned') {
    const issue = await taskDependencyIssue(tx, task.id, projectId);
    if (issue) throw issue;
  }
  const evidence: Evidence = { evidence_code: createPublicCode(), task_code: task.code, type: 'self_test', result: 'pass',
    acceptance_refs: refs, summary: command.summary, recorded_at: new Date().toISOString() };

  if (task.status === 'submitted') {
    const submission = await currentSubmission(tx, task.id, projectId);
    const review = await currentReview(tx, task.id, submission);
    if (!submission || review?.status !== 'needs_evidence') {
      throw new DomainError('task_delivery_state_invalid', '只可为验收人请求补证的交付补录自测证据');
    }
    // Older Web clients echo the original HTTPS artifact. Native submissions use the pinned code only.
    if (command.action === 'supplement_evidence') requireSubmission(submission, command.submission_code);
    else if (submission.artifact.uri !== command.artifact_uri || submission.artifact.content_hash.toLowerCase() !== command.content_hash
      || (command.author_principal_code && (await findUserByCode(tx, command.author_principal_code))?.id !== submission.authorId)) {
      throw new DomainError('task_delivery_version_changed', '补证需沿用原成果链接、内容校验值和作者');
    }
    await appendEvidence(tx, task, evidence);
    await tx.update(taskWebReviews).set({ status: 'assigned', started_at: null, reason: null, updated_at: evidence.recorded_at })
      .where(eq(taskWebReviews.id, review.id));
    return recordChange(tx, task, actor, 'task.web_evidence_supplemented', 'submitted',
      { source, artifact_code: submission.artifact.code, evidence_code: evidence.evidence_code });
  }

  if (command.action !== 'record_delivery' || !manualDeliveryStates.has(task.status)) {
    throw new DomainError('task_delivery_state_invalid', '任务当前阶段不能登记交付');
  }
  const author = await authorForDelivery(tx, projectId, task, actor, manager, command.author_principal_code);
  const evidenceContext = { selfTestEvidence: [evidence], verifierEvidence: [], artifactCount: 1 };
  assertEvidenceForStatus(evidenceContext, 'self_tested', 'builder');
  assertEvidenceForStatus(evidenceContext, 'submitted', 'builder');
  const [artifact] = await tx.insert(artifacts).values({
    code: createPublicCode(), project_id: projectId, task_id: task.id, run_id: null,
    kind: command.content_hash.length === 40 ? 'commit' : 'other',
    uri: command.artifact_uri, content_hash: command.content_hash, published: true, published_at: evidence.recorded_at,
  }).returning({ id: artifacts.id, code: artifacts.code });
  if (!artifact) throw new DomainError('internal_error', '未能保存交付成果');
  const evidenceId = await appendEvidence(tx, task, evidence);
  await tx.insert(taskWebSubmissions).values({ task_id: task.id, artifact_id: artifact.id, evidence_id: evidenceId,
    author_principal_id: author.id, registrar_principal_id: actor.id, submission_snapshot: task.base_snapshot + 1 });
  return recordChange(tx, task, actor, 'task.submitted', 'submitted',
    { source, artifact_code: artifact.code, evidence_code: evidence.evidence_code, author_code: author.code, registrar_code: actor.code });
}

async function applyReview(tx: Tx, task: Task, actor: Actor, manager: boolean, projectId: bigint, command: ReviewAction, source: ActionSource, reviewer?: Actor) {
  if (task.status !== 'submitted') throw new DomainError('task_review_state_invalid', '只有已提交的任务可以发起验收');
  const submission = await currentSubmission(tx, task.id, projectId);
  if (!submission) throw new DomainError('task_review_submission_missing', '当前提交缺少可核验的产物和自测记录');
  const review = await currentReview(tx, task.id, submission);
  const outstanding = await outstandingRuns(tx, task.id);
  const audit = { source, artifact_code: submission.artifact.code };

  if (command.action === 'assign_review') {
    if (!manager) throw new DomainError('task_review_manage_forbidden', '只有项目管理者可以指派验收人');
    if (!reviewer) throw new DomainError('task_review_reviewer_missing', '所选验收人不存在');
    await assertProjectAccess(tx, projectId, reviewer.id, 'write');
    requireIndependence(submission, reviewer.id);
    if (review?.reviewer_principal_id === reviewer.id) throw new DomainError('task_review_assigned', '当前提交已指派给该验收人');
    if (outstanding.some(run => run.profile !== 'verifier')) throw new DomainError('task_run_active', '当前还有执行 Run，请先处理执行');
    const replacing = Boolean(review) || outstanding.length > 0;
    if ((replacing && !command.reason) ||
      ((review?.status === 'in_progress' || outstanding.length > 0) && !command.confirm_active)) {
      throw new DomainError('task_review_replacement_confirmation_required', '更换验收人需填写原因，进行中的验收还需确认结束');
    }
    const now = new Date().toISOString();
    if (review) {
      await tx.update(taskWebReviews).set({ status: 'replaced', updated_at: now }).where(eq(taskWebReviews.id, review.id));
    }
    if (outstanding.length > 0) {
      const ids = outstanding.map(run => run.id);
      await tx.update(runs).set({ status: 'cancelled', finished_at: now }).where(inArray(runs.id, ids));
      await tx.update(schema.runLeases).set({ revoked_at: now }).where(and(inArray(schema.runLeases.run_id, ids), isNull(schema.runLeases.revoked_at)));
      await tx.update(schema.agentSessions).set({ status: 'cancelled', finished_at: now, last_error: command.reason })
        .where(and(inArray(schema.agentSessions.run_id, ids), inArray(schema.agentSessions.status, ['starting', 'running'])));
    }
    // The assignment reason is audited below. A reviewer change cannot resolve an evidence request.
    const pendingEvidence = review?.status === 'needs_evidence';
    await tx.insert(taskWebReviews).values({ task_id: task.id, artifact_id: submission.artifact.id, submission_event_id: submission.eventId,
      reviewer_principal_id: reviewer.id, status: pendingEvidence ? 'needs_evidence' : 'assigned',
      reason: pendingEvidence ? review.reason : command.reason, evidence_id: pendingEvidence ? review.evidence_id : null });
    return recordChange(tx, task, actor, 'task.web_review_assigned', 'submitted',
      { ...audit, reviewer_code: reviewer.code, reason: command.reason, cancelled_run_codes: outstanding.map(run => run.code) }, outstanding.length > 0);
  }

  requireIndependence(submission, actor.id);
  if (outstanding.length > 0) throw new DomainError('task_run_active', '当前还有 Run，请先由项目管理者处理');
  if (review && review.reviewer_principal_id !== actor.id) throw new DomainError('task_review_assigned', '本次验收已交给其他项目成员');

  if (command.action === 'start_review') {
    if (review && review.status !== 'assigned') throw new DomainError('task_review_state_invalid', '当前验收已开始，或仍在等待补充证据');
    const now = new Date().toISOString();
    if (review) await tx.update(taskWebReviews).set({ status: 'in_progress', started_at: now, updated_at: now }).where(eq(taskWebReviews.id, review.id));
    else await tx.insert(taskWebReviews).values({ task_id: task.id, artifact_id: submission.artifact.id, submission_event_id: submission.eventId,
      reviewer_principal_id: actor.id, status: 'in_progress', started_at: now, updated_at: now });
    return recordChange(tx, task, actor, 'task.web_review_started', 'submitted', { ...audit, reviewer_code: actor.code });
  }

  requireSubmission(submission, command.submission_code);
  if (review?.status !== 'in_progress' && !(review?.status === 'needs_evidence' && command.result === 'return')) {
    throw new DomainError('task_review_state_invalid', review?.status === 'needs_evidence'
      ? '等待补证时只能退回修改，补证后再开始验收' : '请先开始验收');
  }
  const { acceptance, refs } = checkedTaskAcceptance(task.acceptance, command.acceptance_refs, command.result !== 'request_evidence', command.result === 'pass');
  const evidence: Evidence = { evidence_code: createPublicCode(), task_code: task.code,
    type: 'verifier_review', result: command.result === 'pass' ? 'pass' : command.result === 'return' ? 'fail' : 'inconclusive',
    acceptance_refs: refs, summary: command.summary, report_uri: command.report_uri, recorded_at: new Date().toISOString() };
  const next = command.result === 'pass' ? 'verified' : command.result === 'return' ? 'failed' : 'submitted';
  if (next !== 'submitted') transitionOrThrow('submitted', next, {
    task: { acceptance }, evidence: { selfTestEvidence: [], verifierEvidence: [evidence], artifactCount: 1 }, profile: 'verifier',
  });
  const evidenceId = await appendEvidence(tx, task, evidence);
  await tx.update(taskWebReviews).set({ status: command.result === 'pass' ? 'passed' : command.result === 'return' ? 'returned' : 'needs_evidence',
    evidence_id: evidenceId, reason: command.summary, updated_at: evidence.recorded_at }).where(eq(taskWebReviews.id, review.id));
  const action = next === 'verified' ? 'task.verified' : next === 'failed' ? 'task.verification_failed' : 'task.web_evidence_requested';
  return recordChange(tx, task, actor, action, next,
    { ...audit, evidence_code: evidence.evidence_code, reviewer_code: actor.code, reason: command.summary });
}

export async function inspectTaskWebDelivery(db: Tx | Db, inspection: TaskInspection) {
  const { actor, task, project, role, runs: outstanding, pending: handover } = inspection;
  const projectId = project.id;
  const manager = isProjectManager(role);
  const writable = role !== 'viewer';
  const submission = ['submitted', 'verified', 'failed', 'closed'].includes(task.status)
    ? await currentSubmission(db, task.id, projectId) : undefined;
  const dependencyIssue = task.status === 'assigned' ? await taskDependencyIssue(db, task.id, projectId) : undefined;
  const review = await currentReview(db, task.id, submission);
  const isSubmitted = task.status === 'submitted';
  const verifiers = isSubmitted && submission ? outstanding.filter(run => run.profile === 'verifier') : [];
  const nativeReview = verifiers.find(run => run.status === 'active') ?? verifiers[0];
  const reviewerId = review?.reviewer_principal_id ?? nativeReview?.principalId;
  const needsAssignee = manualDeliveryStates.has(task.status) || (isSubmitted && review?.status === 'needs_evidence');
  const assigneeId = needsAssignee ? task.assignee_principal_id ?? undefined : undefined;
  const relatedIds = [...new Set([assigneeId, reviewerId, submission?.authorId, submission?.registrarId].filter((id): id is bigint => id !== undefined))];
  // Keep the original reviewer visible, even when a new assignment is needed.
  const writers = assigneeId || (isSubmitted && reviewerId) ? accessibleProjects(db, inArray(users.id, relatedIds), 'write') : null;
  const related = relatedIds.length === 0 ? [] : await db.select({
    id: users.id, code: users.code,
    canWrite: writers ? sql<boolean>`${users.id} in (
      select ${writers.actorId} from ${writers} where ${writers.projectId} = ${projectId}
    )` : sql<boolean>`false`,
  }).from(users).where(inArray(users.id, relatedIds));
  const codeOf = (id?: bigint) => related.find(user => user.id === id)?.code ?? null;
  const unlocked = project.status === 'active' && writable && !handover;
  const reviewable = unlocked && isSubmitted && Boolean(submission);
  const isIndependent = Boolean(submission && submission.authorId !== actor.id);
  const currentReviewer = reviewable && isIndependent && outstanding.length === 0 && review?.reviewer_principal_id === actor.id;
  const report = TaskFinishReviewCommandSchema.shape.report_uri.safeParse(review?.request?.report);
  let reason: string | undefined;
  if (!writable) reason = 'project_forbidden';
  else if (project.status !== 'active') reason = 'project_archived';
  else if (handover) reason = 'task_handover_pending';
  else if (isSubmitted && !submission) reason = 'task_review_submission_missing';
  else if (outstanding.length > 0) reason = 'task_run_active';
  else if (dependencyIssue) reason = dependencyIssue.code;
  else if (isSubmitted && submission?.authorId === actor.id) reason = 'task_review_self';
  else if (isSubmitted && review && review.reviewer_principal_id !== actor.id) reason = 'task_review_assigned';
  return {
    base_snapshot: task.base_snapshot,
    can_record_delivery: Boolean(unlocked && outstanding.length === 0 && !dependencyIssue && (manager || task.assignee_principal_id === actor.id)
      && (manualDeliveryStates.has(task.status) || (isSubmitted && review?.status === 'needs_evidence'))),
    can_assign_review: reviewable && manager && outstanding.every(run => run.profile === 'verifier'),
    can_start_review: reviewable && isIndependent && outstanding.length === 0
      && (!review || (review.reviewer_principal_id === actor.id && review.status === 'assigned')),
    can_finish_review: currentReviewer && review.status === 'in_progress',
    can_return_review: currentReviewer && (review.status === 'in_progress' || review.status === 'needs_evidence'),
    review_status: review?.status === 'assigned' ? 'waiting' as const : review?.status === 'replaced' ? null : review?.status
      ?? (nativeReview ? 'in_progress' as const : isSubmitted ? 'waiting' as const : null),
    reviewer_code: codeOf(reviewerId),
    assignee_unavailable: needsAssignee && !related.some(user => user.id === assigneeId && user.canWrite),
    reviewer_unavailable: Boolean(isSubmitted && reviewerId && !related.some(user => user.id === reviewerId && user.canWrite)),
    submission_code: submission?.artifact.code ?? null,
    submission_uri: submission?.artifact.uri ?? null,
    submission_content_hash: submission?.artifact.content_hash ?? null,
    submission_author_code: codeOf(submission?.authorId),
    submission_registrar_code: codeOf(submission?.registrarId),
    review_reason: review?.request?.summary ?? review?.reason ?? null,
    review_evidence_code: review?.request?.code ?? null,
    review_report_uri: report.success ? report.data ?? null : null,
    review_acceptance_refs: parseStringArray(review?.request?.refs ?? null),
    review_requires_confirmation: review?.status === 'in_progress' || Boolean(nativeReview),
    ...(reason ? { reason } : {}),
  };
}

export function createTaskWebDelivery(db: Db) {
  return {
    async inspect(taskCode: string, principalCode: string) {
      return db.transaction(async tx => inspectTaskWebDelivery(tx, await loadTaskInspection(tx, taskCode, principalCode)),
        { isolationLevel: 'repeatable read', accessMode: 'read only' });
    },
    async apply(taskCode: string, principalCode: string, command: TaskWebDeliveryCommand, origin: TaskWriteOrigin = 'web') {
      return db.transaction(async (tx) => {
        await lockTaskProject(tx, taskCode);
        const { actor, reviewer, task, projectId, role } = await lockDeliveryScope(tx, taskCode, principalCode,
          command.action === 'assign_review' ? command.reviewer_principal_code : undefined);
        const source = typeof origin === 'string' ? origin : origin.source;
        await authorizeTaskWrite(tx, origin, actor.id, projectId, task.feature_id);
        if (task.base_snapshot !== command.base_snapshot) {
          throw new DomainError('base_snapshot_mismatch', '任务已经更新，请重新核对版本');
        }
        await assertNoPendingHandover(tx, task.id);
        const manager = isProjectManager(role);
        if (command.action !== 'record_delivery' && command.action !== 'supplement_evidence') {
          return applyReview(tx, task, actor, manager, projectId, command, source, reviewer);
        }
        if ((await outstandingRuns(tx, task.id)).length > 0) {
          throw new DomainError('task_run_active', '当前还有 Run，请先处理执行或验收');
        }
        return recordDelivery(tx, task, actor, projectId, manager, command, source);
      });
    },
  };
}
