import { z } from 'zod';
import { PublicCodeSchema, RequiredTaskAcceptanceRefsSchema, TaskAcceptanceRefsSchema, type TaskStatus } from './schemas.js';

const deliveryResponsibility = z.enum(['execution', 'review', 'coordination']);
export type DeliveryResponsibility = z.infer<typeof deliveryResponsibility>;

export const ProjectDeliveryBriefQuerySchema = z.strictObject({
  responsibility: deliveryResponsibility.optional().describe('筛选执行、验收或管理待办，不改变项目和个人总数。'),
  limit: z.int().min(1).max(50).optional().describe('每页待办数，默认 5 项。'),
  offset: z.int().min(0).max(2_147_483_647).optional().describe('从上一页的 next_offset 继续，保持相同筛选条件。'),
});
export type ProjectDeliveryBriefQuery = z.infer<typeof ProjectDeliveryBriefQuerySchema>;

/** Project counts include cancelled tasks. The work list is capped, the counts are not. */
export interface ProjectDeliveryBrief {
  project_code: string;
  total: number;
  closed: number;
  cancelled: number;
  blocked: number;
  failed: number;
  submitted: number;
  my_execution_count: number;
  my_review_count: number;
  my_coordination_count: number;
  next_offset?: number;
  items: Array<{
    task_code: string;
    title: string;
    status: TaskStatus;
    responsibility: DeliveryResponsibility;
    needs_evidence?: true;
    assignee_unavailable?: true;
    reviewer_unavailable?: true;
  }>;
}

const snapshot = z.number().int().min(0).max(2_147_483_646);
const reason = z.string().trim().min(1).max(2_000);
const summary = z.string().trim().min(1).max(8_000);
const httpsLink = z.string().trim().max(2_048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}, '需要可访问的 HTTPS 链接');

const shared = { base_snapshot: snapshot };
const idempotencyKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u).optional();
const recoverExecution = z.strictObject({
  ...shared,
  action: z.literal('recover_execution'),
  assignee_principal_code: PublicCodeSchema.optional(),
  reason,
  confirm_active: z.boolean().optional(),
  idempotency_key: idempotencyKey,
});
const releaseAssignment = z.strictObject({
  ...shared, action: z.literal('release_assignment'), reason,
  idempotency_key: idempotencyKey,
});
export const TaskCancelExecutionCommandSchema = z.strictObject({
  ...shared, action: z.literal('cancel_execution'), reason,
  confirm_active: z.boolean().optional(), idempotency_key: idempotencyKey,
});

const deliveryEvidence = { summary, acceptance_refs: RequiredTaskAcceptanceRefsSchema };
const recordDelivery = z.strictObject({
  ...shared,
  ...deliveryEvidence,
  action: z.literal('record_delivery'),
  artifact_uri: httpsLink,
  content_hash: z.string().trim().toLowerCase().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
  author_principal_code: PublicCodeSchema.optional(),
});
export const TaskSupplementEvidenceCommandSchema = z.strictObject({
  ...shared,
  ...deliveryEvidence,
  action: z.literal('supplement_evidence'),
  submission_code: PublicCodeSchema,
});
export const TaskAssignReviewCommandSchema = z.strictObject({
  ...shared,
  action: z.literal('assign_review'),
  reviewer_principal_code: PublicCodeSchema,
  reason: reason.optional(),
  confirm_active: z.boolean().optional(),
});
export const TaskStartReviewCommandSchema = z.strictObject({ ...shared, action: z.literal('start_review') });
export const TaskFinishReviewCommandSchema = z.strictObject({
  ...shared,
  action: z.literal('finish_review'),
  submission_code: PublicCodeSchema,
  result: z.enum(['pass', 'return', 'request_evidence']),
  acceptance_refs: TaskAcceptanceRefsSchema,
  summary,
  report_uri: httpsLink.optional(),
});

export const TaskWebWorkflowCommandSchema = z.discriminatedUnion('action', [
  recoverExecution, releaseAssignment, TaskCancelExecutionCommandSchema, recordDelivery, TaskSupplementEvidenceCommandSchema,
  TaskAssignReviewCommandSchema, TaskStartReviewCommandSchema, TaskFinishReviewCommandSchema,
]);

export type TaskWebWorkflowCommand = z.infer<typeof TaskWebWorkflowCommandSchema>;
export type TaskWebExecutionCommand = Extract<TaskWebWorkflowCommand, { action: 'recover_execution' | 'release_assignment' | 'cancel_execution' }>;
export type TaskWebDeliveryCommand = Exclude<TaskWebWorkflowCommand, TaskWebExecutionCommand>;
