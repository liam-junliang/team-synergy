import { z } from 'zod';
import { PublicCodeSchema } from './schemas.js';
import { ExperienceSearchInput } from './memory-experiences.js';
import { ProjectWikiGraphQueryBase } from './wiki-graph.js';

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
  status: z.enum(['active', 'withdrawn', 'all']).optional(), cursor: PublicCodeSchema.optional(),
  view: z.literal('summary').optional() }).strict();
// Keep search text in a request body, never in the list URL.
export const PersonalMemorySearchInput = PersonalMemoryListQuery.extend({
  query: z.string().trim().min(1).max(120).refine(value => !value.includes('\0')),
});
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
  /** The owner retained private history but can no longer see the live project name. */
  historicalProject?: boolean;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt?: string;
  reviewNeeded?: boolean;
  provenance: { receiptCode: string; sessionId: string; eventId: string };
  projection: { status: 'not_queued' | 'pending' | 'processing' | 'synced' | 'needs_reconcile';
    operation: 'upsert' | 'delete'; generation: number; cleanupPending: boolean; lastError?: string };
  history: PersonalMemoryRevisionView[];
}
export type PersonalMemorySummary = Omit<PersonalMemoryView, 'history'>;
export interface PersonalMemorySummaryListView { items: PersonalMemorySummary[]; truncated: boolean; nextCursor?: string }
export interface PersonalMemoryListView extends PersonalMemorySummaryListView { items: PersonalMemoryView[] }

// An applicable page is scoped to a reader and project, unlike an origin-filtered management page.
export const PersonalMemoryApplicableCursor = z.string().regex(/^pm1\.[0-9A-HJKMNP-TV-Z]{20}\.[a-f0-9]{24}$/);
export const PersonalMemoryApplicableInput = z.object({
  projectCode: PublicCodeSchema.optional(), source: PublicCodeSchema.optional(), cursor: PersonalMemoryApplicableCursor.optional(),
}).strict().refine(input => !input.source || !input.cursor);
export type PersonalMemoryApplicableInput = z.infer<typeof PersonalMemoryApplicableInput>;
export interface PersonalMemoryApplicablePage extends PersonalMemorySummaryListView {
  projectCode: string | null;
  currentSourcesVerified: true;
  projectSourceReadEnabled?: boolean;
}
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

/** Guidance in both native MCP handshakes. Selection of the next source stays with the host Agent. */
export const memoryTurnGuidance = '算术和常识直接答。问本人格式或习惯可用 read_memory_brief，传 scope: "personal"；查项目记忆传 scope: "project"。需要多步取证时，第一次调用记忆工具传顶层 goal（diagnosis 排障、release 发布、format 本人格式、context 项目背景、general 其他）。根据 evidence 和 gaps 自选下一步，原样传回顶层 goal 和最新 receipt。结束时调用 finish_memory_read，传顶层 goal、receipt、reason。';

export const strictMemoryTurnGuidance = '本连接对记忆取证启用了必填轮次。普通问题可以直接作答。第一次需要记忆时，在所选工具的顶层传 goal。查本人格式使用 scope="personal" 的简报或搜索。每次继续时原样复制上一份结果中的 receipt 并沿用 goal。由你根据证据决定下一步；依据足够或确需向用户澄清时调用 finish_memory_read，传 goal、receipt 和 reason。';

export const MemoryEvidenceNeeds = z.array(z.enum(['project_original', 'personal_preference'])).min(1).max(2)
  .refine(items => new Set(items).size === items.length, '证据要求不能重复');
export type MemoryEvidenceNeed = z.infer<typeof MemoryEvidenceNeeds>[number];

const answerReceipt = z.object({
  status: z.enum(['finished', 'clarify', 'budget_exhausted']),
  proof: z.object({ citations: z.object({ project_original: PublicCodeSchema.optional(), personal_preference: PublicCodeSchema.optional() }),
    missing: z.array(MemoryEvidenceNeeds.element) }),
});
const answerEvidence = z.object({ source: PublicCodeSchema, kind: z.enum(['documented', 'preference']),
  data: z.object({ scope: MemoryScope, text: z.string().min(1) }) });

/** Build a final-answer context from tool responses of one task. Only the closing
 * receipt authorizes citations; old cards and withdrawn revisions are discarded. */
export function memoryTaskAnswerContext(responses: readonly unknown[]) {
  const last = answerReceipt.safeParse(responses.at(-1));
  if (!last.success) return;
  const missing = new Set(last.data.proof.missing);
  const evidence = [];
  for (const [need, source] of Object.entries(last.data.proof.citations)) {
    const texts = new Set<string>();
    for (const response of responses) {
      if (!response || typeof response !== 'object' || !('evidence' in response) || !Array.isArray(response.evidence)) continue;
      for (const item of response.evidence) {
        const row = answerEvidence.safeParse(item);
        if (!row.success || row.data.source !== source) continue;
        const personal = need === 'personal_preference';
        if (row.data.kind === (personal ? 'preference' : 'documented') && row.data.data.scope === (personal ? 'personal' : 'project')) {
          texts.add(row.data.data.text);
        }
      }
    }
    if (texts.size) evidence.push({ need, source, text: [...texts].join('\n') });
    else missing.add(need as MemoryEvidenceNeed);
  }
  return { status: last.data.status, evidence, missing: [...missing] };
}

export const MemoryReadTurnOptions = z.object({
  goal: z.enum(['diagnosis', 'release', 'format', 'context', 'general']),
  receipt: z.string().min(16).max(160).optional(),
  gap: z.string().trim().min(1).max(256).refine(text => !text.includes('\0')).optional(),
  needs: MemoryEvidenceNeeds.optional().describe('本题明确要求的证据类别，仅在开启时指定，后续按 proof.missing 补齐。'),
}).strict();

export const MemoryReadTurnToolOptions = MemoryReadTurnOptions.partial().extend({
  goal: MemoryReadTurnOptions.shape.goal.optional().describe('本轮用途，首次开始轮次时填写。'),
  receipt: MemoryReadTurnOptions.shape.receipt.describe('继续或结束轮次时复制上一步的回执。'),
  gap: MemoryReadTurnOptions.shape.gap.describe('尚缺的证据。'),
  turn: MemoryReadTurnOptions.optional().describe('也可用此对象传轮次参数。每次选择顶层参数或 turn 中的一种。'),
});

/** Normalize before routing and preserve all non-turn tool arguments. */
export function normalizeMemoryReadTurnToolInput<T extends object>(input: T) {
  const { turn, goal, receipt, gap, needs, ...args } = input as T & Record<'turn' | 'goal' | 'receipt' | 'gap' | 'needs', unknown>;
  const flat = goal !== undefined || receipt !== undefined || gap !== undefined || needs !== undefined;
  if (turn !== undefined && flat) return { ok: false as const, error: '请选择顶层轮次参数或 turn，不能同时使用。' };
  if (turn === undefined && !flat) return { ok: true as const, args, turn: undefined };
  const parsed = MemoryReadTurnOptions.safeParse(turn === undefined ? { goal, receipt, gap, needs } : turn);
  return parsed.success ? { ok: true as const, args, turn: parsed.data }
    : { ok: false as const, error: '轮次需要有效的 goal，可带最新 receipt 和证据缺口 gap。' };
}

export const MemoryReadTurnAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('search'), ...MemorySearchQuery.shape, scope: MemoryScope }).strict(),
  z.object({ kind: z.literal('brief'), scope: MemoryScope }).strict(),
  ExperienceSearchInput.extend({ kind: z.literal('experiences') }),
  z.object({ kind: z.literal('source'), scope: MemoryScope, source: PublicCodeSchema }).strict(),
  z.object({ kind: z.literal('material'), source: PublicCodeSchema,
    offset: z.number().int().nonnegative().max(100000000).optional(),
    limit: z.number().int().min(2).max(16000).optional() }).strict(),
  z.object({ kind: z.literal('wiki_graph'), ...ProjectWikiGraphQueryBase.shape }).strict(),
  z.object({ kind: z.literal('finish'), reason: z.enum(['sufficient', 'clarify']) }).strict(),
]);
export const MemoryReadTurnInput = MemoryReadTurnOptions.extend({ action: MemoryReadTurnAction })
  .refine(({ action }) => action.kind !== 'search' || !action.dateFrom || !action.dateTo ||
    Date.parse(action.dateFrom) <= Date.parse(action.dateTo), '起始时间不能晚于结束时间')
  .refine(({ action }) => action.kind !== 'wiki_graph' || Boolean(action.path || action.sourceCitation || action.nodeKey || action.query),
    '请提供 path、sourceCitation、nodeKey 或 query 之一以定位图谱锚点')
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
  experienceRecallEnabled: boolean;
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
  sleepIdleMinutes?: number;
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
