import { z } from 'zod';
import { PublicCodeSchema } from './schemas.js';

const hostKey = z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/);
export const MemoryBindingQuery = z.object({
  topicCode: PublicCodeSchema,
  requirementCode: PublicCodeSchema,
}).strict();

/** The device provides a source turn and its previously observed binding.
 * The server derives actor, destinations, state and publication eligibility. */
export const MemoryCaptureInput = z.object({
  topicCode: PublicCodeSchema.optional(),
  requirementCode: PublicCodeSchema.optional(),
  sessionId: hostKey,
  eventId: hostKey,
  expectedRevision: z.number().int().positive().safe().optional(),
  expectedHead: PublicCodeSchema.nullable().optional(),
  sourceText: z.string().min(1).max(4000),
  referenceText: z.string().min(1).max(1000).optional(),
}).strict().refine(value => {
  const count = [value.topicCode, value.requirementCode, value.expectedRevision, value.expectedHead].filter(item => item !== undefined).length;
  return count === 0 || count === 4;
}, '议题、需求及其版本必须完整提供或全部省略');
export type MemoryCaptureInput = z.infer<typeof MemoryCaptureInput>;
export const PersonalMemoryListQuery = z.object({ projectCode: PublicCodeSchema.optional(),
  status: z.enum(['active', 'withdrawn', 'all']).optional() }).strict();
const memoryReason = z.string().trim().min(1).max(1000).optional();
export const PersonalMemoryEditInput = z.object({ expectedRevision: z.number().int().positive().safe(),
  text: z.string().trim().min(1).max(4000), reason: memoryReason }).strict();
export const PersonalMemoryWithdrawInput = z.object({ expectedRevision: z.number().int().positive().safe(), reason: memoryReason }).strict();
export const PersonalMemoryRenewInput = z.object({ expectedRevision: z.number().int().positive().safe() }).strict();
export interface PersonalMemoryRevisionView {
  source: string; revision: number; text: string; status: 'active' | 'withdrawn'; reason?: string; createdAt: string;
}
export interface PersonalMemoryView {
  /** Stable management identity; citations must use revisionSource. */
  source: string;
  revisionSource: string;
  revision: number;
  text: string;
  status: 'active' | 'withdrawn';
  applicability: 'account' | 'project';
  projectCode: string;
  projectName?: string;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt?: string;
  reviewNeeded?: boolean;
  provenance: { receiptCode: string; sessionId: string; eventId: string };
  projection: { status: 'not_queued' | 'pending' | 'processing' | 'synced' | 'needs_reconcile';
    operation: 'upsert' | 'delete'; generation: number; cleanupPending: boolean; lastError?: string };
  history: PersonalMemoryRevisionView[];
}
export interface PersonalMemoryListView { items: PersonalMemoryView[]; truncated: boolean }
const MemoryScope = z.enum(['project', 'personal']);
export const MemoryBriefInput = z.object({ scope: MemoryScope }).strict();
export const MemorySourcesInput = z.object({
  sources: z.array(PublicCodeSchema).min(1).max(40),
  scope: MemoryScope.optional(),
}).strict();
export const MemoryDocumentReadInput = z.object({
  source: PublicCodeSchema,
  offset: z.number().int().nonnegative().safe().optional(),
  limit: z.number().int().min(2).max(8000).optional(),
  query: z.string().trim().min(1).max(256).optional(),
  occurrence: z.enum(['first', 'last']).optional(),
}).strict().refine(value => value.offset === undefined || value.query === undefined, '请选择分页位置或文档内查找之一')
  .refine(value => value.occurrence === undefined || value.query !== undefined, '匹配位置需要与query一起使用');
export const MemorySearchQuery = z.object({
  query: z.string().trim().min(1).max(256),
  alternates: z.array(z.string().trim().min(1).max(128)).max(4).optional(),
  scope: MemoryScope.optional(),
  dateFrom: z.string().datetime({ offset: true }).optional(),
  dateTo: z.string().datetime({ offset: true }).optional(),
  budgetChars: z.number().int().min(800).max(24000).optional(),
}).strict().refine(value => {
  if (!value.dateFrom || !value.dateTo) return true;
  return Date.parse(value.dateFrom) <= Date.parse(value.dateTo);
}, '起始时间不能晚于结束时间');
export type MemorySearchQueryInput = z.infer<typeof MemorySearchQuery>;

export const MemoryReadTurnOptions = z.object({
  goal: z.enum(['diagnosis', 'release', 'format', 'context', 'general']),
  receipt: z.string().min(16).max(160).optional(),
  gap: z.string().trim().min(1).max(256).refine(text => !text.includes('\0')).optional(),
}).strict();

export const MemoryReadTurnAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('search'), ...MemorySearchQuery.shape, scope: MemoryScope }).strict(),
  z.object({ kind: z.literal('brief'), scope: MemoryScope }).strict(),
  z.object({ kind: z.literal('source'), scope: MemoryScope, source: PublicCodeSchema }).strict(),
  z.object({ kind: z.literal('material'), source: PublicCodeSchema,
    offset: z.number().int().nonnegative().max(100000000).optional(),
    limit: z.number().int().min(2).max(16000).optional() }).strict(),
  z.object({ kind: z.literal('finish'), reason: z.enum(['sufficient', 'clarify']) }).strict(),
]);
export const MemoryReadTurnInput = MemoryReadTurnOptions.extend({ action: MemoryReadTurnAction })
  .refine(({ action }) => action.kind !== 'search' || !action.dateFrom || !action.dateTo ||
    Date.parse(action.dateFrom) <= Date.parse(action.dateTo), '起始时间不能晚于结束时间')
  .refine(({ receipt, action }) => action.kind !== 'finish' || Boolean(receipt), '结束轮次需要上一轮回执');
export type MemoryReadTurnInputType = z.infer<typeof MemoryReadTurnInput>;
export type MemoryReadTurnActionType = z.infer<typeof MemoryReadTurnAction>;

export interface ProjectMemoryDigestView {
  source: string;
  projectCode: string;
  periodStart: string;
  periodEnd: string;
  text: string;
  citedSources: string[];
  createdAt: string;
}

export type ProjectMemoryBindingState = 'not_enabled' | 'provisioning' | 'ready' | 'failed';
export type ProjectMemoryProjectionStatus = 'not_queued' | 'pending' | 'processing' | 'synced' | 'needs_reconcile';
export interface ProjectMemoryManagementView {
  projectCode: string;
  serviceConfigured: boolean;
  enabled: boolean;
  bindingState: ProjectMemoryBindingState;
  canManage: boolean;
  storage: 'native_pg';
  retrievalEnabled: boolean;
  counts: { total: number; pending: number; processing: number; synced: number; needsReconcile: number; notQueued: number };
  documents: Array<{
    documentCode: string;
    sourceKind?: 'project' | 'requirement' | 'architecture' | 'testing';
    path?: string;
    title: string;
    currentRevision: number;
    source: string;
    projectionStatus: ProjectMemoryProjectionStatus;
    lastError?: string;
  }>;
  documentsTruncated: boolean;
  updatedAt?: string;
  lastError?: string;
  legacyCleanupPending?: number;
}

export const MemoryCenterQuery = z.object({ projectCode: PublicCodeSchema.optional() }).strict();
export const memoryCaptureStates = ['pending', 'processing', 'completed', 'skipped', 'needs_clarification', 'failed'] as const;
export type MemoryCaptureState = typeof memoryCaptureStates[number];
export interface MemoryCenterCapture {
  code: string; projectCode: string; projectName: string; sessionId: string; eventId: string;
  status: MemoryCaptureState; attempts: number; receivedAt: string; updatedAt: string;
  receiptCode?: string; errorCode?: string;
}
export interface MemoryModelObservation {
  scope: 'service_process'; startedAt: string; attempts: number; successes: number; errors: number;
  lastAttemptAt?: string; lastSuccessAt?: string; lastErrorAt?: string;
}
export interface MemoryModelStatus {
  provider: string; model: string; providerSource: 'explicit' | 'default'; modelSource: 'explicit' | 'default';
  observationScope: 'system_admin_only'; observation?: MemoryModelObservation;
}
export interface MemoryCenterView {
  ownerCode: string;
  projects: Array<{ code: string; name: string; status: string; indexes: number; syncedIndexes: number }>;
  personal: { active: number; withdrawn: number; total: number };
  captures: { counts: Record<MemoryCaptureState, number>; total: number; lastReceivedAt?: string; lastProcessedAt?: string;
    recent: MemoryCenterCapture[]; truncated: boolean; installation: 'unknown'; localQueue: 'unknown' };
  selectedProject?: { materials: ProjectMemoryManagementView; shared: Array<{
    source: string; state: 'discussed' | 'confirmed'; text: string; topicCode?: string; requirementCode?: string;
    sourceRevision?: number;
  }>; sharedTruncated: boolean };
  model: MemoryModelStatus;
  serviceEnabled: boolean;
  observedAt: string;
}
