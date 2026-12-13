import { eq, sql, type SQL } from 'drizzle-orm';
import type { DeliveryResponsibility, ProjectDeliveryBrief, ProjectDeliveryBriefQuery } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { assertProjectAccess, projectCapabilities, type AccessDb } from './project-access.js';
import { accessibleProjects } from './project-membership.js';
import { findProjectByCode, findUserByCode } from './public-code.js';

type BoardWorkflowRow = {
  task_code: string;
  my_responsibility: DeliveryResponsibility | null;
  execution_health: 'active' | 'expired' | 'unknown' | 'none';
  last_heartbeat_at: string | null;
  submitted_at: string | null;
  review_updated_at: string | null;
  reviewer_code: string | null;
  assignee_unavailable: boolean;
  reviewer_unavailable: boolean;
  review_status: 'waiting' | 'in_progress' | 'needs_evidence' | 'passed' | 'returned' | null;
};

// The board and the brief must agree on native verifier runs and the review of the latest submission.
const currentRun = sql`
    LEFT JOIN LATERAL (
      SELECT id, status, profile, principal_id, execution_epoch, started_at FROM runs
      WHERE task_id = t.id
        AND ((t.status = 'submitted' AND profile = 'verifier')
          OR t.status IN ('assigned', 'running', 'self_tested', 'blocked', 'failed'))
        AND status IN ('active', 'suspended', 'preparing')
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, started_at DESC, id DESC LIMIT 1
    ) r ON true`;

function currentReview(db: AccessDb, projectId: bigint) {
  // Retain the historical reviewer even after revocation. Only a current writer can take review work.
  const writer = accessibleProjects(db, eq(schema.users.id, sql`reviewer.id`), 'write');
  // A queued Web review pins the artifact. A live verifier must still have the same delivery and self-test.
  const validArtifact = sql`a.task_id = t.id AND a.project_id = ${projectId} AND a.published AND EXISTS (
    SELECT 1 FROM evidences e WHERE e.task_id = t.id AND e.type = 'self_test' AND e.result = 'pass'
      AND CASE WHEN submission.id IS NOT NULL AND submission.run_id IS NULL THEN EXISTS (
        SELECT 1 FROM task_web_submissions w
        WHERE w.task_id = t.id AND w.submission_snapshot = submission.base_snapshot + 1
          AND w.artifact_id = a.id AND w.evidence_id = e.id
      ) ELSE e.run_id = a.run_id AND EXISTS (
        SELECT 1 FROM runs producer WHERE producer.id = a.run_id AND producer.task_id = t.id AND producer.status = 'completed'
          AND ((submission.id IS NULL AND producer.profile = 'builder')
            OR (producer.id = submission.run_id AND (a.published_at IS NULL OR a.published_at <= submission.submitted_at)))
      ) END
  )`;
  return sql`
    LEFT JOIN LATERAL (
      SELECT id, run_id, base_snapshot, to_char(timestamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS submitted_at FROM audit_events
      WHERE entity_type = 'task' AND entity_id = t.id AND action = 'task.submitted'
      ORDER BY id DESC LIMIT 1
    ) submission ON t.status = 'submitted'
    LEFT JOIN LATERAL (
      SELECT w.reviewer_principal_id, w.status, w.updated_at FROM task_web_reviews w
      JOIN artifacts a ON a.id = w.artifact_id AND ${validArtifact}
      WHERE w.task_id = t.id AND w.status IN ('assigned', 'in_progress', 'needs_evidence')
        AND w.submission_event_id IS NOT DISTINCT FROM submission.id
      ORDER BY w.id DESC LIMIT 1
    ) review ON t.status = 'submitted'
    LEFT JOIN users reviewer ON reviewer.id = COALESCE(review.reviewer_principal_id,
      CASE WHEN t.status = 'submitted' AND r.profile = 'verifier' AND EXISTS (
        SELECT 1 FROM artifacts a WHERE ${validArtifact}
      ) THEN r.principal_id END)
    LEFT JOIN LATERAL (
      SELECT ${writer.actorId} AS id FROM ${writer} WHERE ${writer.projectId} = ${projectId}
    ) eligible_reviewer ON true`;
}

// Re-evaluate current membership without changing the historical assignee or the submitted work.
function missingAssignee(db: AccessDb, projectId: bigint, reviewStatus: SQL) {
  const writer = accessibleProjects(db, eq(schema.users.id, sql`t.assignee_principal_id`), 'write');
  return sql`
    LEFT JOIN LATERAL (
      SELECT true AS unavailable
      WHERE (t.status IN ('assigned','running','self_tested')
        OR (t.status = 'submitted' AND ${reviewStatus} = 'needs_evidence'))
        AND NOT EXISTS (SELECT 1 FROM ${writer} WHERE ${writer.projectId} = ${projectId})
    ) missing_assignee ON true`;
}

// Membership and tasks must come from one version even if a manager loses access mid-read.
const boardSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
type BoardScope = Awaited<ReturnType<typeof boardScope>>;

async function boardScope(db: AccessDb, projectCode: string, principalCode: string) {
  const project = await findProjectByCode(db, projectCode);
  if (!project) throw new DomainError('project_not_found', '项目不存在');
  const actor = await findUserByCode(db, principalCode);
  if (!actor) throw new DomainError('project_forbidden', '需要项目成员权限');
  const access = await assertProjectAccess(db, project.id, actor.id, 'read');
  return { project, actorId: actor.id, permissions: projectCapabilities(access.role) };
}

// Derive work queues at the same boundary for the full board and the capped brief.
// Requesting evidence keeps a submission open but passes work back to the executor.
function responsibility(scope: BoardScope, reviewStatus: SQL, reviewerId: SQL) {
  if (!scope.permissions.write || scope.project.status !== 'active') return sql`NULL::text`;
  const manager = scope.permissions.manage;
  const mine = sql`t.assignee_principal_id = ${scope.actorId}`;
  return sql`CASE
    WHEN ${manager} AND missing_assignee.unavailable THEN 'coordination'
    WHEN t.status = 'submitted' AND ${reviewStatus} = 'needs_evidence' THEN
      CASE WHEN ${mine} THEN 'execution' END
    WHEN t.status = 'submitted' AND ${reviewerId} = ${scope.actorId} THEN 'review'
    WHEN ${mine} AND t.status IN ('assigned','running','self_tested','blocked','failed') THEN 'execution'
    WHEN ${manager} AND (t.status IN ('draft','ready','blocked','failed','verified')
      OR (t.status = 'submitted' AND ${reviewerId} IS NULL)) THEN 'coordination'
    ELSE NULL END`;
}

export function listTaskWebBoard(db: Db, projectCode: string, principalCode: string): Promise<BoardWorkflowRow[]> {
  return db.transaction(async tx => {
    const scope = await boardScope(tx, projectCode, principalCode);
    const result = await tx.execute<BoardWorkflowRow>(boardQuery(tx, scope));
    return result.rows;
  }, boardSnapshot);
}

function boardQuery(db: AccessDb, scope: BoardScope) {
  return sql`
    SELECT t.code AS task_code,
      ${responsibility(scope, sql`review.status`, sql`eligible_reviewer.id`)} AS my_responsibility,
      CASE WHEN r.id IS NULL THEN 'none'
        WHEN r.execution_epoch <> t.execution_epoch THEN 'expired'
        WHEN lease.revoked_at IS NOT NULL THEN 'expired'
        WHEN lease.expires_at IS NULL OR NOT pg_input_is_valid(lease.expires_at, 'timestamptz') THEN 'unknown'
        WHEN lease.expires_at::timestamptz <= now() THEN 'expired'
        WHEN r.status = 'active' THEN 'active'
        ELSE 'unknown' END AS execution_health,
      activity.last_heartbeat_at,
      submission.submitted_at,
      COALESCE(to_char(review.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        CASE WHEN reviewer.id IS NOT NULL AND r.profile = 'verifier' THEN r.started_at END) AS review_updated_at,
      reviewer.code AS reviewer_code,
      missing_assignee.unavailable IS TRUE AS assignee_unavailable,
      reviewer.id IS NOT NULL AND eligible_reviewer.id IS NULL AS reviewer_unavailable,
      CASE
        WHEN review.status = 'assigned' THEN 'waiting'
        WHEN review.status IS NOT NULL THEN review.status
        WHEN reviewer.id IS NOT NULL AND r.profile = 'verifier' THEN 'in_progress'
        WHEN t.status = 'submitted' THEN 'waiting'
        WHEN t.status = 'verified' THEN 'passed'
        ELSE NULL END AS review_status
    FROM tasks t
    JOIN features f ON f.id = t.feature_id
    ${currentRun}
    LEFT JOIN LATERAL (
      SELECT revoked_at, expires_at
      FROM run_leases WHERE run_id = r.id AND epoch = r.execution_epoch
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) lease ON true
    LEFT JOIN LATERAL (
      SELECT to_char(max(a.timestamp) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_heartbeat_at
      FROM audit_events a JOIN agent_sessions session ON session.id = a.entity_id AND session.run_id = r.id
      WHERE a.run_id = r.id AND session.execution_epoch = r.execution_epoch
        AND a.entity_type = 'agent_session' AND a.action = 'agent_session.status' AND a.to_state = 'running'
    ) activity ON true
    ${currentReview(db, scope.project.id)}
    ${missingAssignee(db, scope.project.id, sql`review.status`)}
    WHERE f.project_id = ${scope.project.id} AND t.status IN ('draft', 'ready', 'assigned', 'running', 'self_tested', 'blocked', 'failed', 'submitted', 'verified')
    ORDER BY t.id
  `;
}

/** Read the aggregate and the actor's current work in one snapshot. Never transfer briefs, artifacts or messages. */
export async function readProjectDeliveryBrief(db: Db, projectCode: string, principalCode: string, page: ProjectDeliveryBriefQuery = {}): Promise<ProjectDeliveryBrief> {
  const { responsibility: category, limit = 5, offset = 0 } = page;
  return db.transaction(async tx => {
    const scope = await boardScope(tx, projectCode, principalCode);
    const { project } = scope;
    if (project.status !== 'active') throw new DomainError('project_archived', '项目已归档');
    const { rows } = await tx.execute<Omit<ProjectDeliveryBrief, 'project_code'>>(sql`
      WITH project_tasks AS (
        SELECT t.id, t.status, t.assignee_principal_id
        FROM tasks t JOIN features f ON f.id = t.feature_id
        WHERE f.project_id = ${project.id}
      ), submitted_reviews AS (
        SELECT t.id, review.status, eligible_reviewer.id AS reviewer_id,
          reviewer.id IS NOT NULL AND eligible_reviewer.id IS NULL AS reviewer_unavailable
        FROM project_tasks t
        ${currentRun}
        ${currentReview(tx, project.id)}
        WHERE t.status = 'submitted'
      ), work AS (
        SELECT t.id, t.status, s.status = 'needs_evidence' AS needs_evidence, s.reviewer_unavailable,
          missing_assignee.unavailable AS assignee_unavailable,
          ${responsibility(scope, sql`s.status`, sql`s.reviewer_id`)} AS responsibility
        FROM project_tasks t LEFT JOIN submitted_reviews s ON s.id = t.id
        ${missingAssignee(tx, project.id, sql`s.status`)}
      ), priority AS (
        SELECT t.code AS task_code, left(t.title, 512) AS title, t.status, w.responsibility, w.needs_evidence, w.reviewer_unavailable, w.assignee_unavailable,
          CASE WHEN t.status IN ('blocked','failed') OR w.needs_evidence OR w.assignee_unavailable THEN 0
            WHEN t.status IN ('submitted','verified') THEN 1
            WHEN t.status IN ('running','self_tested') THEN 2 ELSE 3 END AS rank,
          t.created_at, t.id
        FROM work w JOIN tasks t ON t.id = w.id
        WHERE ${category ? sql`w.responsibility = ${category}` : sql`w.responsibility IS NOT NULL`}
        ORDER BY rank, t.created_at, t.id LIMIT ${limit} OFFSET ${offset}
      )
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status = 'closed')::int AS closed,
        count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
        count(*) FILTER (WHERE status = 'failed')::int AS failed,
        count(*) FILTER (WHERE status = 'submitted')::int AS submitted,
        count(*) FILTER (WHERE responsibility = 'execution')::int AS my_execution_count,
        count(*) FILTER (WHERE responsibility = 'review')::int AS my_review_count,
        count(*) FILTER (WHERE responsibility = 'coordination')::int AS my_coordination_count,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('task_code', task_code, 'title', title,
          'status', status, 'responsibility', responsibility)
          || CASE WHEN needs_evidence THEN '{"needs_evidence":true}'::jsonb ELSE '{}'::jsonb END
          || CASE WHEN assignee_unavailable THEN '{"assignee_unavailable":true}'::jsonb ELSE '{}'::jsonb END
          || CASE WHEN reviewer_unavailable THEN '{"reviewer_unavailable":true}'::jsonb ELSE '{}'::jsonb END
          ORDER BY rank, created_at, id), '[]') FROM priority) AS items
      FROM work
    `);
    const [summary] = rows;
    if (!summary) throw new DomainError('internal_error', '未能读取项目交付简报');
    const total = category ? summary[`my_${category}_count`]
      : summary.my_execution_count + summary.my_review_count + summary.my_coordination_count;
    const next = offset + summary.items.length;
    return { project_code: project.code, ...summary, ...(next < total ? { next_offset: next } : {}) };
  }, boardSnapshot);
}
