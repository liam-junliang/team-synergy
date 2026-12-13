import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { isPublicCode, MemoryReadTurnInput, MemoryReadTurnOptions, type ExperienceView,
  type MemoryEvidenceNeed, type MemoryReadTurnActionType, type MemoryReadTurnInputType } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { assertProjectAccess } from './project-access.js';

export type { MemoryReadTurnActionType } from '@team-synergy/contracts';

const turns = schema.memoryReadTurns;
const maxCalls = 8;
const maxWrites = 2;
const maxChars = 8000;
const lifetimeMs = 10 * 60 * 1000;
const noMatchGap = '本步未找到当前有权读取的匹配来源。';
const deferredGap = '有匹配来源超出本步预算，可按编码另行展开。';
const duplicateLimit = 2;

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Row = typeof turns.$inferSelect;
type Turn = Pick<Row, 'goal' | 'status' | 'remaining_calls' | 'remaining_chars' | 'metadata' | 'expires_at'>;
type ReadAction = Exclude<MemoryReadTurnActionType, { kind: 'finish' }>;
type WriteAction = { kind: 'propose' | 'outcome'; scope: 'personal' | 'project' };
type Identity = { principalCode: string; projectCode: string; binding: string; allowPersonal: boolean };
type Options = Omit<MemoryReadTurnInputType, 'action'>;
type Command = Identity & { input: MemoryReadTurnInputType };
type EvidenceKind = 'preference' | 'discussed' | 'confirmed' | 'documented' | 'navigation' | 'observed' | 'deferred' | 'clue' | 'verified' | 'needs_review' | 'write_receipt';
type Evidence =
  | { kind: Exclude<EvidenceKind, 'deferred'>; source: string; data: Record<string, unknown> }
  | { kind: 'deferred'; source: string; data: { reason: 'character_budget'; lookup: ReturnType<typeof lookup> } };
type Status = Turn['status'] | 'duplicate';

const eligibility: Record<Exclude<EvidenceKind, 'deferred'>, string> = {
  write_receipt: '写入已记录。本项目已暂停 Agent 经验推荐。',
  preference: '用于本人的适用偏好。',
  discussed: '用于追溯讨论和备选方案。',
  confirmed: '用于确认采纳过的决定。',
  documented: '用于引用原始资料的记载。',
  navigation: '这是目录卡或摘要。需核对具体做法时，请读取引用指向的原件。',
  observed: '用于查看来源记录中的观察。',
  clue: '待验证经验，只用于选择下一步排查。',
  verified: '可在相同适用条件下复用为建议。正式规则需查已采纳决定。',
  needs_review: '存在反例或需要复审，暂停自动建议。',
};

function invalidTurn(): never {
  throw new DomainError('memory_read_turn_invalid', '记忆读取轮次不可用，请重新开始。');
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function newTurn(goal: Turn['goal'], now: Date, needs?: MemoryEvidenceNeed[]): Turn {
  return { goal, status: 'continue', remaining_calls: maxCalls, remaining_chars: maxChars,
    metadata: { queryHashes: [], evidenceHashes: [], gaps: [], expanded: [], actions: [],
      ...(needs ? { proof: Object.fromEntries(needs.map(need => [need, null])) } : {}) },
    expires_at: new Date(now.getTime() + lifetimeMs) };
}

async function databaseNow(tx: Tx): Promise<Date> {
  const now = (await tx.execute(sql`select clock_timestamp() as now`)).rows[0]?.now;
  if (now instanceof Date) return now;
  if (typeof now === 'string') return new Date(now);
  throw new Error('Database clock is unavailable');
}

async function authorize(tx: Tx, cmd: Identity, writing: boolean) {
  const [project] = await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.code, cmd.projectCode));
  if (!project) invalidTurn();
  await lockAggregate(tx, 'project', project.id, !writing);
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

function queryHash(action: ReadAction | WriteAction | { kind: 'finish' }): string | undefined {
  const normal = (wording: string) => wording.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  if (action.kind === 'experiences') return fingerprint(['experiences', action.scope, normal(action.conditions.system),
    normal(action.conditions.version), normal(action.conditions.symptom), normal(action.query ?? '')]);
  if (action.kind === 'wiki_graph') return fingerprint(['wiki_graph', action.path ?? null, action.sourceCitation ?? null,
    action.nodeKey ?? null, action.query ? normal(action.query) : null, action.hops, action.direction,
    action.includeHierarchy, action.relationTypes ? [...action.relationTypes].sort() : null, action.limit]);
  if (action.kind !== 'search') return undefined;
  const query = normal(action.query);
  const alternates = [...new Set(action.alternates?.map(normal))].filter(wording => wording !== query).sort();
  const date = (value: string | undefined) => value === undefined ? null : Date.parse(value);
  // A larger step budget can reveal an item previously returned only as a locator.
  const budget = Math.min(action.budgetChars ?? maxChars, maxChars);
  return fingerprint([action.scope, query, isPublicCode(action.query), alternates, date(action.dateFrom), date(action.dateTo), budget]);
}

function appendGap(metadata: Turn['metadata'], gap: string) {
  if (!metadata.gaps.includes(gap)) metadata.gaps = [...metadata.gaps, gap].slice(-8);
}

function evidenceKind(row: Record<string, unknown>, action: ReadAction | WriteAction): Exclude<EvidenceKind, 'deferred'> {
  if (row.recallPaused && (action.kind === 'propose' || action.kind === 'outcome')) return 'write_receipt';
  if (row.experience && (row.state === 'clue' || row.state === 'verified' || row.state === 'needs_review')) return row.state;
  if (row.scope === 'personal' || row.state === 'preference') return 'preference';
  if (row.sourceKind === 'project_material' && action.kind !== 'material' && !row.range) return 'navigation';
  if (row.sourceKind === 'project_digest' || row.sourceKind === 'wiki_structure') return 'navigation';
  if (row.state === 'discussed' || row.state === 'confirmed') return row.state;
  return row.state === 'documented' || typeof row.sourceCitation === 'string' ? 'documented' : 'observed';
}

function lookup(row: Record<string, unknown>, action: ReadAction | WriteAction, source: string) {
  if (typeof row.experience === 'string') return { kind: 'source', scope: row.scope, source };
  if (action.kind === 'material' || row.sourceKind === 'project_material' || typeof row.sourceCitation === 'string') {
    const offset = action.kind === 'material' ? action.offset : undefined;
    const limit = action.kind === 'material' ? Math.min(action.limit ?? 1024, 1024) : 1024;
    return { kind: 'material', source, limit, ...(offset !== undefined ? { offset } : {}) };
  }
  return { kind: 'source', scope: 'scope' in action ? action.scope : 'project', source };
}

function collectEvidence(rows: unknown[], action: ReadAction | WriteAction, turn: Turn, allowPersonal: boolean) {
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
    const kind = evidenceKind(row, action);
    const personal = row.scope === 'personal' || kind === 'preference';
    if (personal && (!allowPersonal || !('scope' in action) || action.scope !== 'personal')) continue;
    if (!personal && 'scope' in action && action.scope === 'personal') continue;
    if ((action.kind === 'source' || action.kind === 'material') && source !== action.source) continue;
    if ((action.kind === 'source' || action.kind === 'experiences' || action.kind === 'wiki_graph') && kind === 'clue' &&
        (turn.goal === 'release' || turn.goal === 'format')) continue;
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
      const sourceBody = typeof row.text === 'string' && (row.sourceKind !== 'project_material' || row.range);
      if ((action.kind === 'material' && (typeof row.body === 'string' || typeof row.text === 'string')) ||
          (action.kind === 'source' && (typeof row.experience === 'string' || sourceBody))) expanded.add(source);
      const proof = turn.metadata.proof;
      if (proof && typeof row.text === 'string' && row.text.trim()) {
        if (Object.hasOwn(proof, 'personal_preference') && personal && kind === 'preference' && row.state === 'preference') {
          proof.personal_preference = source;
        }
        if (Object.hasOwn(proof, 'project_original') && !personal && kind === 'documented' &&
            (action.kind === 'material' || (action.kind === 'source' && sourceBody))) proof.project_original = source;
      }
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

function proofProgress(turn: Turn, status: Status, evidence: Evidence[], allowPersonal: boolean) {
  if (!turn.metadata.proof) return;
  const entries = Object.entries(turn.metadata.proof);
  const missing = entries.filter(([, source]) => !source).map(([need]) => need);
  const citations = Object.fromEntries(entries.filter(([, source]) => source));
  const collecting = status === 'continue' || status === 'duplicate';
  const available = [];
  const guidance: string[] = [];
  if (collecting && missing.includes('project_original')) {
    const card = evidence.find(row => row.kind === 'navigation' && row.data.sourceKind === 'project_material');
    const deferred = evidence.find(row => row.kind === 'deferred' && row.data.lookup.kind === 'material');
    const target = card ? { kind: 'material', source: card.source } : deferred?.kind === 'deferred' ? deferred.data.lookup : undefined;
    available.push(target ?? { kind: 'search', scope: 'project' });
    guidance.push(target ? '用 read_project_material 按 available 中的来源和分页参数核对原文。' : '检索并核对当前项目原文。');
  }
  if (collecting && missing.includes('personal_preference')) {
    if (allowPersonal) available.push({ kind: 'brief', scope: 'personal' });
    guidance.push(allowPersonal ? '用个人范围的简报或搜索核对本人的偏好。' : '当前连接未获本人偏好读取权限。');
  }
  const next = collecting ? (missing.length ? guidance.join('') + '需要用户澄清时用 gap 指出原因。'
    : '证据已齐。作答前请调用 finish_memory_read，引用 citations 中的修订。')
    : '按 citations 引用已核实的修订，并说明 missing 中的缺口。';
  return { missing, citations, available, next };
}

function result(receipt: string, turn: Turn, status: Status, evidence: Evidence[] = [], allowPersonal = false) {
  const proof = proofProgress(turn, status, evidence, allowPersonal);
  return { receipt, status, evidence,
    remaining: { calls: turn.remaining_calls, chars: turn.remaining_chars,
      writes: (status === 'continue' || status === 'duplicate') && turn.remaining_calls > 0 ? writesLeft(turn) : 0,
      expiresAt: turn.expires_at.toISOString() },
    gaps: turn.metadata.gaps, expanded: turn.metadata.expanded, actions: turn.metadata.actions, ...(proof ? { proof } : {}) };
}

function writesLeft(turn: Turn) {
  return maxWrites - turn.metadata.actions.filter(action => action.startsWith('propose:') || action.startsWith('outcome:')).length;
}

function staleReceipt(receipt: string, turn: Turn, expired: boolean) {
  const response = expired ? result(receipt, { ...turn, remaining_calls: 0, remaining_chars: 0 }, 'budget_exhausted')
    : result(receipt, turn, 'duplicate');
  const { proof: _proof, ...safe } = response;
  return { ...safe, expanded: [], actions: [], gaps: [expired ? '读取轮次已过期。'
    : '此回执已使用，请使用最近一次成功读取返回的回执。'] };
}

export function createMemoryReadTurnUseCases(db: Db,
  verifyExpanded?: (tx: Tx, sources: string[], projectId: bigint) => Promise<string[]>) {
  async function step(cmd: Command, execute: (tx: Tx, action: ReadAction) => Promise<unknown[]>) {
    const parsed = MemoryReadTurnInput.safeParse(cmd.input);
    if (!parsed.success) invalidTurn();
    const action = parsed.data.action;
    return advance(cmd, parsed.data, action, tx => action.kind === 'finish' ? Promise.resolve([]) : execute(tx, action));
  }

  async function write(cmd: Identity & { input: Options; operation: WriteAction['kind']; scope: WriteAction['scope'] },
    execute: (tx: Tx) => Promise<ExperienceView>) {
    const parsed = MemoryReadTurnOptions.safeParse(cmd.input);
    if (!parsed.success) invalidTurn();
    return advance(cmd, parsed.data, { kind: cmd.operation, scope: cmd.scope }, async tx => {
      const { experience, source, revision, state, scope, recallPaused } = await execute(tx);
      return [{ experience, source, revision, scope, ...(recallPaused ? { recallPaused } : { state }) }];
    });
  }

  async function advance(cmd: Identity, { receipt, goal, gap, needs }: Options, action: MemoryReadTurnActionType | WriteAction,
    execute: (tx: Tx) => Promise<unknown[]>) {
    if (!cmd.binding.trim()) invalidTurn();
    const writing = action.kind === 'propose' || action.kind === 'outcome';
    if (goal === 'format' && (action.kind === 'material' || action.kind === 'wiki_graph' || ('scope' in action && action.scope === 'project'))) {
      throw new DomainError('memory_read_turn_invalid', '本人格式的读取轮次请显式使用 personal 范围。');
    }
    if ('scope' in action && action.scope === 'personal' && !cmd.allowPersonal) invalidTurn();
    const authorizationHash = fingerprint([cmd.binding, cmd.allowPersonal]);

    return db.transaction(async tx => {
      const owner = await authorize(tx, cmd, writing);
      const receiptHash = receipt === undefined ? undefined : fingerprint(receipt);
      const prior = receiptHash === undefined ? undefined : (await tx.select().from(turns).where(and(
        or(eq(turns.receipt_hash, receiptHash), eq(turns.previous_receipt_hash, receiptHash)),
        eq(turns.project_id, owner.project_id), eq(turns.principal_id, owner.principal_id),
        eq(turns.authorization_hash, authorizationHash), eq(turns.goal, goal),
      )).limit(1).for('update'))[0];
      if (receipt !== undefined && !prior) invalidTurn();
      const now = await databaseNow(tx);
      const turn = prior ?? newTurn(goal, now, needs);
      if (receipt !== undefined) {
        const expired = turn.expires_at <= now;
        if (expired || prior?.receipt_hash !== receiptHash) return staleReceipt(receipt, turn, expired);
        const proof = turn.metadata.proof;
        if (needs && (needs.length !== Object.keys(proof ?? {}).length || needs.some(need => !proof || !Object.hasOwn(proof, need)))) invalidTurn();
        const proofSources = Object.values(proof ?? {}).filter((source): source is string => typeof source === 'string');
        const toVerify = [...new Set([...turn.metadata.expanded, ...proofSources])];
        if (verifyExpanded && toVerify.length) {
          const current = await verifyExpanded(tx, toVerify, owner.project_id);
          if (turn.expires_at <= await databaseNow(tx)) return staleReceipt(receipt, turn, true);
          if (current.length < toVerify.length) {
            appendGap(turn.metadata, '先前展开的来源已有修订或不再可读，请按当前来源取证。');
            turn.metadata.queryHashes = [];
            turn.metadata.evidenceHashes = [];
            if (proof) for (const key of Object.keys(proof) as MemoryEvidenceNeed[]) {
              if (!current.includes(proof[key] ?? '')) proof[key] = null;
            }
            turn.metadata.expanded = turn.metadata.expanded.filter(source => current.includes(source));
          }
        }
        if (turn.status !== 'continue') {
          const proofLost = turn.status === 'finished' && Object.values(proof ?? {}).some(source => !source);
          return result(receipt, turn, proofLost ? 'clarify' : turn.status, [], cmd.allowPersonal);
        }
      }
      const query = queryHash(action);
      const cachedQuery = query !== undefined && turn.metadata.queryHashes.includes(query);
      if (gap) appendGap(turn.metadata, gap);

      let evidence: Evidence[] = [];
      let duplicate = cachedQuery;
      if (writing && (writesLeft(turn) <= 0 || turn.remaining_chars < 384)) {
        appendGap(turn.metadata, '本轮写入次数或回执预算已用尽。');
        turn.status = 'budget_exhausted';
      } else if (action.kind === 'finish') {
        if (Object.values(turn.metadata.proof ?? {}).some(source => !source) && (action.reason === 'sufficient' || !gap)) {
          turn.metadata.actions.push('finish:missing');
          if (--turn.remaining_calls === 0) turn.status = 'budget_exhausted';
        } else {
          turn.metadata.actions.push('finish');
          turn.status = action.reason === 'clarify' ? 'clarify' : 'finished';
        }
      } else if (!cachedQuery) {
        turn.metadata.actions.push('scope' in action ? `${action.kind}:${action.scope}` : action.kind);
        turn.remaining_calls--;
        if (query) turn.metadata.queryHashes.push(query);
        // Roll back the business write if the deadline elapses inside the transaction.
        const expiredWrite = new Error('Experience write exceeded its turn deadline');
        let timedOut = false;
        const rows = writing ? await tx.transaction(async nested => {
          const value = await execute(nested);
          if (turn.expires_at <= await databaseNow(nested)) throw expiredWrite;
          return value;
        }).catch((error: unknown) => {
          if (error !== expiredWrite) throw error;
          timedOut = true;
          return [];
        }) : await execute(tx);
        if (timedOut || (!writing && turn.expires_at <= await databaseNow(tx))) {
          turn.remaining_calls = 0;
          turn.remaining_chars = 0;
        } else {
          ({ evidence, duplicate } = collectEvidence(rows, action, turn, cmd.allowPersonal));
        }
        if (turn.remaining_calls === 0 || turn.remaining_chars === 0) turn.status = 'budget_exhausted';
      }

      // A cached query only rotates the cursor; an executed read consumes one call even when it returns old evidence.
      // Retrying a consumed cursor returns above and cannot advance this counter.
      if (duplicate && turn.status === 'continue') {
        turn.metadata.consecutiveDuplicates = (turn.metadata.consecutiveDuplicates ?? 0) + 1;
        if (turn.metadata.consecutiveDuplicates >= duplicateLimit) {
          appendGap(turn.metadata, '连续取证没有返回新的依据，本轮已结束；请说明尚缺的证据。');
          turn.status = 'clarify';
        }
      } else if (evidence.some(item => item.kind !== 'deferred')) {
        delete turn.metadata.consecutiveDuplicates;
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
      return result(token, turn, duplicate && turn.status === 'continue' ? 'duplicate' : turn.status, evidence, cmd.allowPersonal);
    });
  }

  return { step, write };
}
