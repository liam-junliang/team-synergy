import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { isPublicCode, MemoryReadTurnInput, type MemoryReadTurnActionType, type MemoryReadTurnInputType } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { assertProjectAccess } from './project-access.js';

export type { MemoryReadTurnActionType } from '@team-synergy/contracts';

const turns = schema.memoryReadTurns;
const maxCalls = 8;
const maxChars = 8000;
const lifetimeMs = 10 * 60 * 1000;
const noMatchGap = '本步未找到当前有权读取的匹配来源。';
const deferredGap = '有匹配来源超出本步预算，可按编码另行展开。';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Row = typeof turns.$inferSelect;
type Turn = Pick<Row, 'goal' | 'status' | 'remaining_calls' | 'remaining_chars' | 'metadata' | 'expires_at'>;
type ReadAction = Exclude<MemoryReadTurnActionType, { kind: 'finish' }>;
type Command = { principalCode: string; projectCode: string; binding: string; allowPersonal: boolean; input: MemoryReadTurnInputType };
type EvidenceKind = 'preference' | 'discussed' | 'confirmed' | 'documented' | 'navigation' | 'observed' | 'deferred';
type Evidence = { kind: EvidenceKind; source: string; data: Record<string, unknown> };
type Status = Turn['status'] | 'duplicate';

const eligibility: Record<Exclude<EvidenceKind, 'deferred'>, string> = {
  preference: '用于本人的适用偏好。',
  discussed: '用于追溯讨论和备选方案。',
  confirmed: '用于确认采纳过的决定。',
  documented: '用于引用原始资料的记载。',
  navigation: '用于了解背景并定位原始来源。',
  observed: '用于查看来源记录中的观察。',
};

function invalidTurn(): never {
  throw new DomainError('memory_read_turn_invalid', '记忆读取轮次不可用，请重新开始。');
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function newTurn(goal: Turn['goal'], now: Date): Turn {
  return { goal, status: 'continue', remaining_calls: maxCalls, remaining_chars: maxChars,
    metadata: { queryHashes: [], evidenceHashes: [], gaps: [], expanded: [], actions: [] },
    expires_at: new Date(now.getTime() + lifetimeMs) };
}

async function databaseNow(tx: Tx): Promise<Date> {
  const now = (await tx.execute(sql`select clock_timestamp() as now`)).rows[0]?.now;
  if (now instanceof Date) return now;
  if (typeof now === 'string') return new Date(now);
  throw new Error('Database clock is unavailable');
}

async function authorize(tx: Tx, cmd: Command) {
  const [project] = await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.code, cmd.projectCode));
  if (!project) invalidTurn();
  await lockAggregate(tx, 'project', project.id, true);
  const [user] = await tx.select({ id: schema.users.id }).from(schema.users)
    .where(and(eq(schema.users.code, cmd.principalCode), eq(schema.users.status, 'active'),
      eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at))).for('share');
  if (!user) invalidTurn();
  try {
    await assertProjectAccess(tx, project.id, user.id, 'read');
  } catch (error) {
    if (error instanceof DomainError && error.code === 'project_forbidden') invalidTurn();
    throw error;
  }
  return { project_id: project.id, principal_id: user.id };
}

function queryHash(action: MemoryReadTurnActionType): string | undefined {
  if (action.kind !== 'search') return undefined;
  const normal = (wording: string) => wording.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const query = normal(action.query);
  const alternates = [...new Set(action.alternates?.map(normal))].filter(wording => wording !== query).sort();
  const date = (value: string | undefined) => value === undefined ? null : Date.parse(value);
  return fingerprint([action.scope, query, isPublicCode(action.query), alternates, date(action.dateFrom), date(action.dateTo)]);
}

function appendGap(metadata: Turn['metadata'], gap: string) {
  if (!metadata.gaps.includes(gap)) metadata.gaps = [...metadata.gaps, gap].slice(-8);
}

function evidenceKind(row: Record<string, unknown>): Exclude<EvidenceKind, 'deferred'> {
  if (row.scope === 'personal' || row.state === 'preference') return 'preference';
  if (row.sourceKind === 'project_digest') return 'navigation';
  if (row.state === 'discussed' || row.state === 'confirmed') return row.state;
  return row.state === 'documented' || typeof row.sourceCitation === 'string' ? 'documented' : 'observed';
}

function lookup(row: Record<string, unknown>, action: ReadAction, source: string) {
  if (action.kind === 'material' || row.sourceKind === 'project_material' || typeof row.sourceCitation === 'string') {
    const offset = action.kind === 'material' ? action.offset : undefined;
    const limit = action.kind === 'material' ? Math.min(action.limit ?? 1024, 1024) : 1024;
    return { kind: 'material', source, limit, ...(offset !== undefined ? { offset } : {}) };
  }
  return { kind: 'source', scope: 'scope' in action ? action.scope : 'project', source };
}

function collectEvidence(rows: unknown[], action: ReadAction, turn: Turn, allowPersonal: boolean) {
  const known = new Set(turn.metadata.evidenceHashes);
  const expanded = new Set(turn.metadata.expanded);
  const evidence: Evidence[] = [];
  const cap = action.kind === 'search' ? Math.min(turn.remaining_chars, action.budgetChars ?? maxChars) : turn.remaining_chars;
  let remaining = cap;
  let found = false, deferred = false, fresh = false;
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const row = candidate as Record<string, unknown>;
    const source = row.source ?? row.sourceCitation;
    if (typeof source !== 'string' || !isPublicCode(source)) continue;
    const kind = evidenceKind(row);
    if (kind === 'preference' && (!allowPersonal || !('scope' in action) || action.scope !== 'personal')) continue;
    if (kind !== 'preference' && 'scope' in action && action.scope === 'personal') continue;
    if ((action.kind === 'source' || action.kind === 'material') && source !== action.source) continue;
    found = true;
    const usage = turn.goal === 'release' ? `${eligibility[kind]} 发布状态需核对实际发布记录。` : eligibility[kind];
    const full: Evidence = { kind, source, data: { ...row, usage } };
    const hash = fingerprint([action.kind, action.kind === 'material' ? action.offset ?? 0 : null, full]);
    if (known.has(hash)) continue;
    fresh = true;
    const cost = JSON.stringify(full).length;
    if (cost <= remaining) {
      evidence.push(full);
      known.add(hash);
      remaining -= cost;
      if ((action.kind === 'material' && (typeof row.body === 'string' || typeof row.text === 'string')) ||
          (action.kind === 'source' && typeof row.text === 'string' && row.sourceKind !== 'project_material')) expanded.add(source);
      continue;
    }
    deferred = true;
    const card: Evidence = { kind: 'deferred', source, data: { reason: 'character_budget', lookup: lookup(row, action, source) } };
    const cardCost = JSON.stringify(card).length;
    if (cardCost > remaining) continue;
    evidence.push(card);
    remaining -= cardCost;
  }
  turn.metadata.evidenceHashes = [...known].slice(-128);
  if (!found && (action.kind === 'source' || action.kind === 'material')) expanded.delete(action.source);
  turn.metadata.expanded = [...expanded].slice(-40);
  turn.remaining_chars -= cap - remaining;
  if (!found) appendGap(turn.metadata, noMatchGap);
  if (deferred) appendGap(turn.metadata, deferredGap);
  return { evidence, duplicate: found && !fresh };
}

function result(receipt: string, turn: Turn, status: Status, evidence: Evidence[] = []) {
  return { receipt, status, evidence,
    remaining: { calls: turn.remaining_calls, chars: turn.remaining_chars, expiresAt: turn.expires_at.toISOString() },
    gaps: turn.metadata.gaps, expanded: turn.metadata.expanded, actions: turn.metadata.actions };
}

export function createMemoryReadTurnUseCases(db: Db) {
  async function step(cmd: Command, execute: (tx: Tx, action: ReadAction) => Promise<unknown[]>) {
    const parsed = MemoryReadTurnInput.safeParse(cmd.input);
    if (!parsed.success || !cmd.binding.trim()) invalidTurn();
    const { receipt, goal, gap, action } = parsed.data;
    if ('scope' in action && action.scope === 'personal' && !cmd.allowPersonal) invalidTurn();
    const authorizationHash = fingerprint([cmd.binding, cmd.allowPersonal]);

    return db.transaction(async tx => {
      const owner = await authorize(tx, cmd);
      const receiptHash = receipt === undefined ? undefined : fingerprint(receipt);
      const prior = receiptHash === undefined ? undefined : (await tx.select().from(turns).where(and(
        or(eq(turns.receipt_hash, receiptHash), eq(turns.previous_receipt_hash, receiptHash)),
        eq(turns.project_id, owner.project_id), eq(turns.principal_id, owner.principal_id),
        eq(turns.authorization_hash, authorizationHash), eq(turns.goal, goal),
      )).limit(1).for('update'))[0];
      if (receipt !== undefined && !prior) invalidTurn();
      const now = await databaseNow(tx);
      const turn = prior ?? newTurn(goal, now);
      if (receipt !== undefined) {
        const expired = turn.expires_at <= now;
        if (expired || prior?.receipt_hash !== receiptHash) {
          const response = expired ? result(receipt, { ...turn, remaining_calls: 0, remaining_chars: 0 }, 'budget_exhausted')
            : result(receipt, turn, 'duplicate');
          return { ...response, expanded: [], actions: [], gaps: [expired ? '读取轮次已过期。'
            : '此回执已使用，请使用最近一次成功读取返回的回执。'] };
        }
        if (turn.status !== 'continue') return result(receipt, turn, turn.status);
      }
      const query = queryHash(action);
      if (receipt !== undefined && query && turn.metadata.queryHashes.includes(query)) return result(receipt, turn, 'duplicate');
      if (gap) appendGap(turn.metadata, gap);

      let evidence: Evidence[] = [];
      let duplicate = false;
      turn.metadata.actions.push('scope' in action ? `${action.kind}:${action.scope}` : action.kind);
      if (action.kind === 'finish') {
        turn.status = action.reason === 'clarify' ? 'clarify' : 'finished';
      } else {
        turn.remaining_calls--;
        if (query) turn.metadata.queryHashes.push(query);
        const rows = await execute(tx, action);
        if (turn.expires_at <= await databaseNow(tx)) {
          turn.remaining_calls = 0;
          turn.remaining_chars = 0;
        } else {
          ({ evidence, duplicate } = collectEvidence(rows, action, turn, cmd.allowPersonal));
        }
        if (turn.remaining_calls === 0 || turn.remaining_chars === 0) turn.status = 'budget_exhausted';
      }

      // An old receipt identifies a replay, but never grants the new token or old evidence.
      const token = randomBytes(32).toString('hex');
      const state = { goal, status: turn.status, remaining_calls: turn.remaining_calls, remaining_chars: turn.remaining_chars,
        metadata: turn.metadata, expires_at: turn.expires_at, receipt_hash: fingerprint(token), previous_receipt_hash: receiptHash ?? null };
      if (prior) {
        await tx.update(turns).set(state).where(eq(turns.id, prior.id));
      } else {
        // Keep expired tokens briefly for a structured response, then reclaim in bounded batches.
        await tx.execute(sql`delete from ${turns} where ${turns.id} in (
          select ${turns.id} from ${turns} where ${turns.expires_at} <= clock_timestamp() - interval '10 minutes'
          order by ${turns.expires_at}, ${turns.id} limit 32 for update skip locked
        )`);
        await tx.insert(turns).values({ ...owner, ...state, authorization_hash: authorizationHash });
      }
      return result(token, turn, duplicate && turn.status === 'continue' ? 'duplicate' : turn.status, evidence);
    });
  }

  return { step };
}
