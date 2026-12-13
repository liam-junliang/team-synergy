import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isPublicCode, PersonalMemoryApplicableInput, PersonalMemorySearchInput, type PersonalMemoryApplicablePage,
  type PersonalMemoryListView, type PersonalMemorySummary, type PersonalMemorySummaryListView, type PersonalMemoryView } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { applicableRows, effectiveApplicability } from './memory-preference-scope.js';
import { memoryReadSnapshot } from './memory-read-snapshot.js';
import { isMemoryReviewNeeded, memoryRevocationHash, weightedSearchTsvectorSql } from './memory-tokenizer.js';
import { visibleProjectIds } from './project-access.js';
import { codeCondition, createPublicCode } from './public-code.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Identity = { principalCode: string };
type Target = Identity & { source: string };
type Change = Target & { expectedRevision: number; reason?: string };
const { memoryFragments: fragments, memoryCaptureReceipts: receipts, memoryProjectionJobs: jobs, memoryRevocations: revocations } = schema;
function fail(code: string, message: string): never { throw new DomainError(code, message); }
const iso = (value: Date) => value.toISOString();
const pageSize = 100;
const applicablePageSize = 20;
type List = Identity & { projectCode?: string; status?: 'active' | 'withdrawn' | 'all'; cursor?: string; query?: string; view?: 'summary' };

async function owner(tx: Tx, cmd: Identity, mode: 'lock' | 'snapshot' = 'lock') {
  if (typeof cmd.principalCode !== 'string' || !cmd.principalCode.trim()) fail('memory_forbidden', '缺少账号身份');
  const account = tx.select({ id: schema.users.id }).from(schema.users).where(and(
    codeCondition(schema.users, cmd.principalCode), eq(schema.users.status, 'active'),
    eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at))).limit(1);
  const [user] = await (mode === 'snapshot' ? account : account.for('share'));
  if (!user) fail('memory_forbidden', '无权管理个人记忆');
  return user.id;
}

export function personalProjectDisplay(visible: ReadonlySet<bigint>, projectId: bigint, name: string) {
  return visible.has(projectId) ? { projectName: name } : { projectName: '历史项目', historicalProject: true };
}

async function rootFor(tx: Tx, principalId: bigint, source: string) {
  if (!isPublicCode(source)) fail('memory_invalid', '来源编码无效');
  const [fragment] = await tx.select({ id: fragments.id, rootId: fragments.root_id }).from(fragments)
    .innerJoin(receipts, eq(receipts.id, fragments.receipt_id)).where(and(eq(fragments.code, source),
      isNull(fragments.root_id), eq(fragments.state, 'preference'), eq(receipts.principal_id, principalId))).limit(1);
  if (!fragment) fail('memory_not_found', '找不到个人记忆');
  return fragment.rootId ?? fragment.id;
}

const origin = alias(fragments, 'preference_origin');
const originJoin = and(eq(origin.id, sql`coalesce(${fragments.root_id}, ${fragments.id})`),
  eq(origin.receipt_id, fragments.receipt_id), isNull(origin.root_id), eq(origin.state, 'preference'));
const jobFields = { operation: jobs.operation, generation: jobs.generation, status: jobs.status, last_error: jobs.last_error };
const latestRevision = sql`not exists (select 1 from memory_fragments newer where newer.supersedes_id = ${fragments.id})`;
type Selection = { id: bigint; applicability?: PersonalMemorySummary['applicability'] };
type ReadTarget = { history: bigint[] } | { current: bigint[] } | { source: string };

async function memoryRows(tx: Tx, principalId: bigint, target: ReadTarget) {
  const filter = 'history' in target ? or(inArray(fragments.id, target.history), inArray(fragments.root_id, target.history))
    : 'current' in target ? inArray(fragments.id, target.current)
      : and(eq(origin.code, target.source), latestRevision);
  return tx.select({
    root: { id: origin.id, code: origin.code, applicability: origin.applicability, created_at: origin.created_at },
    fragment: { id: fragments.id, code: fragments.code, revision: fragments.revision, text: fragments.text,
      created_at: fragments.created_at, last_verified_at: fragments.last_verified_at, withdrawn_at: fragments.withdrawn_at,
      change_reason: 'history' in target ? fragments.change_reason : sql<null>`null` },
    receipt: { project_id: receipts.project_id, code: receipts.code, session_key: receipts.session_key, event_key: receipts.event_key },
    projectCode: schema.projects.code, projectName: schema.projects.name, job: jobFields,
  }).from(fragments)
    .innerJoin(origin, originJoin)
    .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
    .innerJoin(schema.projects, eq(schema.projects.id, receipts.project_id))
    .leftJoin(jobs, eq(jobs.fragment_id, fragments.id))
    .where(and(eq(receipts.principal_id, principalId), eq(fragments.state, 'preference'), filter))
    .orderBy(asc(fragments.revision));
}

type Row = Awaited<ReturnType<typeof memoryRows>>[number];
type Job = NonNullable<Row['job']>;

function describeCurrent(latest: Row, pending: Job[], visible: Set<bigint>): PersonalMemorySummary {
  const { root, receipt } = latest;
  const cleanupPending = pending.some(job => job.operation === 'delete');
  const priority = ['needs_reconcile', 'processing', 'pending'] as const;
  const status = priority.find(status => pending.some(job => job.status === status)) ?? (latest.job?.status ?? 'not_queued');
  const lastError = pending.find(job => job.last_error)?.last_error;
  const active = latest.fragment.withdrawn_at === null;
  return { source: root.code, revisionSource: latest.fragment.code, revision: latest.fragment.revision,
    text: latest.fragment.text, status: active ? 'active' : 'withdrawn',
    applicability: root.applicability, projectCode: latest.projectCode,
    ...personalProjectDisplay(visible, receipt.project_id, latest.projectName),
    createdAt: iso(root.created_at), updatedAt: iso(latest.fragment.created_at),
    lastVerifiedAt: iso(latest.fragment.last_verified_at),
    reviewNeeded: active && isMemoryReviewNeeded(latest.fragment.last_verified_at),
    provenance: { receiptCode: receipt.code, sessionId: receipt.session_key, eventId: receipt.event_key },
    projection: { status, operation: latest.job?.operation ?? (latest.fragment.withdrawn_at ? 'delete' : 'upsert'),
      generation: latest.job?.generation ?? 0, cleanupPending, ...(lastError ? { lastError } : {}) } };
}

function describe(rows: Row[], visible: Set<bigint>): PersonalMemoryView {
  const latest = rows.at(-1);
  if (!latest || rows[0]?.fragment.id !== latest.root.id) fail('memory_not_found', '找不到个人记忆');
  const pending = rows.flatMap(row => row.job && row.job.status !== 'synced' ? [row.job] : []);
  return { ...describeCurrent(latest, pending, visible),
    history: rows.map(row => ({ source: row.fragment.code, revision: row.fragment.revision, text: row.fragment.text,
      status: row.fragment.withdrawn_at === null ? 'active' : 'withdrawn',
      ...(row.fragment.change_reason ? { reason: row.fragment.change_reason } : {}), createdAt: iso(row.fragment.created_at) })) };
}

// Only the current revision contributes text. Outstanding jobs from older versions still affect the aggregate projection.
async function summaries(tx: Tx, principalId: bigint, target: Selection[] | string) {
  if (Array.isArray(target) && !target.length) return [];
  const rows = await memoryRows(tx, principalId, typeof target === 'string'
    ? { source: target } : { current: target.map(row => row.id) });
  if (rows.length !== (typeof target === 'string' ? 1 : target.length)) fail('memory_not_found', '找不到个人记忆');
  const roots = rows.filter(row => row.fragment.revision > 1).map(row => row.root.id);
  const pending = new Map<bigint, Job[]>(roots.map(id => [id, []]));
  if (roots.length) {
    const queued = await tx.select({ id: fragments.id, rootId: fragments.root_id, job: jobFields }).from(fragments)
      .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
      .innerJoin(jobs, eq(jobs.fragment_id, fragments.id))
      .where(and(eq(receipts.principal_id, principalId), eq(fragments.state, 'preference'),
        or(inArray(fragments.id, roots), inArray(fragments.root_id, roots)), ne(jobs.status, 'synced'))).orderBy(asc(fragments.revision));
    for (const row of queued) pending.get(row.rootId ?? row.id)?.push(row.job);
  }
  const visible = new Set(await visibleProjectIds(tx, principalId));
  const latest = new Map(rows.map(row => {
    const jobs = pending.get(row.root.id) ?? (row.job && row.job.status !== 'synced' ? [row.job] : []);
    return [row.fragment.id, describeCurrent(row, jobs, visible)];
  }));
  if (typeof target === 'string') return [...latest.values()];
  return target.map(item => {
    const current = latest.get(item.id);
    if (!current) fail('memory_not_found', '找不到个人记忆');
    if (item.applicability) current.applicability = item.applicability;
    return current;
  });
}

async function view(tx: Tx, principalId: bigint, rootId: bigint) {
  const rows = await memoryRows(tx, principalId, { history: [rootId] });
  return describe(rows, new Set(await visibleProjectIds(tx, principalId)));
}

/** Owner-managed private records survive project membership changes; retrieval
 * still applies the current project's ACL and the immutable applicability. */
export function createPersonalMemoryUseCases(db: Db) {
  function list(cmd: List & { view?: undefined }): Promise<PersonalMemoryListView>;
  function list(cmd: List): Promise<PersonalMemorySummaryListView>;
  async function list(cmd: List): Promise<PersonalMemorySummaryListView> {
    if (cmd.view !== undefined && cmd.view !== 'summary') fail('memory_invalid', '个人记忆视图无效');
    if (cmd.status !== undefined && !['active', 'withdrawn', 'all'].includes(cmd.status)) fail('memory_invalid', '个人记忆状态无效');
    if (cmd.cursor !== undefined && !isPublicCode(cmd.cursor)) fail('memory_invalid', '个人记忆分页位置无效');
    const query = cmd.query === undefined ? undefined : PersonalMemorySearchInput.shape.query.safeParse(cmd.query);
    if (query && !query.success) fail('memory_invalid', '个人记忆搜索词无效');
    return db.transaction(async tx => {
      const principalId = await owner(tx, cmd, 'snapshot');
      const scope = and(eq(receipts.principal_id, principalId), eq(fragments.state, 'preference'),
        cmd.status === 'all' ? undefined : cmd.status === 'withdrawn' ? isNotNull(fragments.withdrawn_at) : isNull(fragments.withdrawn_at),
        query ? sql`strpos(lower(${fragments.text}), lower(${query.data}::text)) > 0` : undefined,
        cmd.projectCode === undefined ? undefined : eq(schema.projects.code, cmd.projectCode));
      // Page by the immutable revision that ended the previous page. An edit or
      // withdrawal can move its root to the top without moving this boundary.
      let before: bigint | undefined;
      if (cmd.cursor !== undefined) {
        const [anchor] = await tx.select({ id: fragments.id }).from(fragments)
          .innerJoin(receipts, eq(receipts.id, fragments.receipt_id)).innerJoin(schema.projects, eq(schema.projects.id, receipts.project_id))
          .where(and(scope, eq(fragments.code, cmd.cursor))).limit(1);
        if (!anchor) fail('memory_invalid', '个人记忆分页位置无效');
        before = anchor.id;
      }
      const roots = await tx.select({ id: fragments.id, rootId: fragments.root_id, code: fragments.code }).from(fragments)
        .innerJoin(receipts, eq(receipts.id, fragments.receipt_id)).innerJoin(schema.projects, eq(schema.projects.id, receipts.project_id))
        .where(and(scope, before === undefined ? undefined : lt(fragments.id, before),
          latestRevision)).orderBy(desc(fragments.id)).limit(pageSize + 1);
      if (!roots.length) return { items: [], truncated: false };
      const page = roots.slice(0, pageSize);
      const nextCursor = roots.length > pageSize ? page.at(-1)?.code : undefined;
      const paging = { truncated: Boolean(nextCursor), ...(nextCursor ? { nextCursor } : {}) };
      if (cmd.view === 'summary') return { items: await summaries(tx, principalId, page), ...paging };
      const ids = page.map(root => root.rootId ?? root.id);
      const rows = await memoryRows(tx, principalId, { history: ids });
      const histories = new Map<bigint, Row[]>(ids.map(id => [id, []]));
      for (const row of rows) histories.get(row.root.id)?.push(row);
      const visible = new Set(await visibleProjectIds(tx, principalId));
      return { items: [...histories.values()].map(history => describe(history, visible)), ...paging };
    }, memoryReadSnapshot);
  }
  async function applicable(cmd: Identity & PersonalMemoryApplicableInput): Promise<PersonalMemoryApplicablePage> {
    const { principalCode, ...input } = cmd;
    if (!PersonalMemoryApplicableInput.safeParse(input).success) fail('memory_invalid', '个人记忆读取条件无效');
    return db.transaction(async tx => {
      const principalId = await owner(tx, { principalCode }, 'snapshot');
      const projectId = input.projectCode ? (await visibleProjectIds(tx, principalId, input.projectCode))[0] : undefined;
      if (input.projectCode && projectId === undefined) fail('project_forbidden', '当前项目权限不足');

      const candidates = (filter: SQL | undefined) => tx.select({
        id: fragments.id, code: fragments.code, originProject: receipts.project_id,
        declaration: sql<string | null>`case when ${origin.applicability} = 'account' then ${origin.text} end`,
      }).from(fragments)
        .innerJoin(origin, originJoin).innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
        .where(and(eq(receipts.principal_id, principalId), eq(fragments.state, 'preference'), isNull(fragments.withdrawn_at),
          eq(fragments.applicability, origin.applicability),
          or(eq(origin.applicability, 'account'), projectId === undefined ? undefined : eq(receipts.project_id, projectId)),
          filter)).orderBy(desc(fragments.id));
      // The scope checksum catches accidental reuse. Authorization always checks the owner's row and current project separately.
      const cursorFor = (code: string) => 'pm1.' + code + '.' + createHash('sha256')
        .update(JSON.stringify([principalCode, input.projectCode ?? null, code])).digest('hex').slice(0, 24);
      let before: bigint | undefined;
      if (input.cursor) {
        const code = input.cursor.split('.')[1];
        if (!code || cursorFor(code) !== input.cursor) fail('memory_invalid', '请在原项目中继续读取，或从第一页开始');
        const [anchor] = await candidates(eq(fragments.code, code)).limit(1);
        if (!anchor || !effectiveApplicability(anchor, projectId)) {
          fail('memory_invalid', '个人记忆分页位置无效');
        }
        before = anchor.id;
      }

      const page = await applicableRows(projectId, input.source ? 1 : applicablePageSize + 1, (offset, count) =>
        candidates(and(latestRevision, before === undefined ? undefined : lt(fragments.id, before),
          input.source ? eq(origin.code, input.source) : undefined)).limit(count).offset(offset));
      if (input.source && !page.length) fail('memory_scope_mismatch', '该偏好已不可引用，或不适用于当前项目');
      const selected = page.slice(0, applicablePageSize).map(({ row, applicability }) => ({ id: row.id, code: row.code, applicability }));
      const items = await summaries(tx, principalId, selected);
      const last = selected.at(-1);
      const nextCursor = last && page.length > selected.length ? cursorFor(last.code) : undefined;
      return { projectCode: input.projectCode ?? null, currentSourcesVerified: true, items,
        truncated: Boolean(nextCursor), ...(nextCursor ? { nextCursor } : {}) };
    }, memoryReadSnapshot);
  }
  function read(cmd: Target & { view?: undefined }): Promise<PersonalMemoryView>;
  function read(cmd: Target & { view?: 'summary' }): Promise<PersonalMemorySummary>;
  async function read(cmd: Target & { view?: 'summary' }): Promise<PersonalMemorySummary> {
    if (cmd.view === 'summary') return db.transaction(async tx => {
      const principalId = await owner(tx, cmd, 'snapshot');
      if (!isPublicCode(cmd.source)) fail('memory_invalid', '来源编码无效');
      const [current] = await summaries(tx, principalId, cmd.source);
      if (!current) fail('memory_not_found', '找不到个人记忆');
      return current;
    }, memoryReadSnapshot);
    if (cmd.view !== undefined) fail('memory_invalid', '个人记忆视图无效');
    return db.transaction(async tx => {
      const principalId = await owner(tx, cmd), rootId = await rootFor(tx, principalId, cmd.source);
      await lockAggregate(tx, 'personal_memory', rootId, true);
      return view(tx, principalId, rootId);
    });
  }
  async function change(cmd: Change & { text?: string }, withdrawal: boolean): Promise<PersonalMemoryView> {
    const text = typeof cmd.text === 'string' ? cmd.text.trim() : '';
    if (!Number.isSafeInteger(cmd.expectedRevision) || cmd.expectedRevision < 1
      || (cmd.reason !== undefined && (typeof cmd.reason !== 'string' || !cmd.reason.trim() || cmd.reason.length > 1000 || cmd.reason.includes('\0')))
      || (!withdrawal && (typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 4000 || cmd.text.includes('\0')))) {
      fail('memory_invalid', '个人记忆内容或版本无效');
    }
    return db.transaction(async tx => {
      const principalId = await owner(tx, cmd), rootId = await rootFor(tx, principalId, cmd.source);
      // Capture consults the same fence, including for account-wide preferences.
      await lockAggregate(tx, 'memory_revocations', principalId);
      await lockAggregate(tx, 'personal_memory', rootId);
      const [current] = await tx.select().from(fragments).where(or(eq(fragments.id, rootId), eq(fragments.root_id, rootId)))
        .orderBy(desc(fragments.revision)).limit(1).for('update');
      if (!current || current.revision !== cmd.expectedRevision) fail('memory_revision_conflict', '个人记忆已变化，请重新读取');
      if (withdrawal && current.withdrawn_at !== null) fail('memory_already_withdrawn', '个人记忆已撤回');
      const [origin] = await tx.select({ projectId: receipts.project_id }).from(receipts).where(eq(receipts.id, current.receipt_id)).limit(1);
      if (!origin) fail('memory_not_found', '找不到个人记忆来源');
      const previous = await tx.select({ id: fragments.id }).from(fragments).where(or(eq(fragments.id, rootId), eq(fragments.root_id, rootId)));
      // Requeue cleanup with a new fence. A worker holding the old upsert lease
      // cannot acknowledge it over this deletion intent.
      await tx.update(jobs).set({ operation: 'delete', generation: sql`${jobs.generation} + 1`, status: 'pending',
        lease_until: null, last_error: null, attempts: 0 }).where(inArray(jobs.fragment_id, previous.map(row => row.id)));
      const nextCode = createPublicCode();
      const nextText = withdrawal ? current.text : text;
      const nowTime = new Date();
      const [next] = await tx.insert(fragments).values({ code: nextCode, receipt_id: current.receipt_id,
        state: 'preference', applicability: current.applicability, text: nextText,
        root_id: rootId, supersedes_id: current.id, revision: current.revision + 1,
        withdrawn_at: withdrawal ? nowTime : null, withdrawn_by: withdrawal ? principalId : null,
        change_reason: cmd.reason?.trim() ?? null,
        search_tsv: withdrawal ? null : weightedSearchTsvectorSql({ a: nextCode, b: nextText, c: 'preference' }),
        last_verified_at: nowTime }).returning({ id: fragments.id });
      if (!next) throw new Error('Personal memory revision insert failed');
      if (withdrawal) {
        await tx.insert(revocations).values({
          project_id: origin.projectId,
          principal_id: principalId,
          scope: 'personal',
          applicability: current.applicability,
          normalized_hash: memoryRevocationHash(current.text),
        }).onConflictDoNothing();
      } else if (current.withdrawn_at !== null) {
        const hash = memoryRevocationHash(current.text);
        const projectScoped = current.applicability === 'project';
        // The marker is shared by identical text in this scope. A different
        // withdrawn root still needs it after the target has been restored.
        const withdrawn = await tx.select({ text: fragments.text }).from(fragments)
          .innerJoin(receipts, eq(receipts.id, fragments.receipt_id)).where(and(
            eq(receipts.principal_id, principalId),
            projectScoped ? eq(receipts.project_id, origin.projectId) : undefined,
            eq(fragments.state, 'preference'),
            eq(fragments.applicability, current.applicability),
            isNotNull(fragments.withdrawn_at),
            sql`not exists (select 1 from memory_fragments newer where newer.supersedes_id = ${fragments.id})`,
          ));
        if (!withdrawn.some(other => memoryRevocationHash(other.text) === hash)) {
          await tx.delete(revocations).where(and(
            eq(revocations.principal_id, principalId),
            eq(revocations.scope, 'personal'),
            eq(revocations.applicability, current.applicability),
            projectScoped ? eq(revocations.project_id, origin.projectId) : undefined,
            eq(revocations.normalized_hash, hash),
          ));
        }
      }
      await tx.insert(jobs).values({ fragment_id: next.id, engine: 'openviking', operation: withdrawal ? 'delete' : 'upsert' });
      return view(tx, principalId, rootId);
    });
  }
  async function renew(cmd: Change): Promise<PersonalMemoryView> {
    if (!Number.isSafeInteger(cmd.expectedRevision) || cmd.expectedRevision < 1) {
      fail('memory_invalid', '个人记忆版本无效');
    }
    return db.transaction(async tx => {
      const principalId = await owner(tx, cmd), rootId = await rootFor(tx, principalId, cmd.source);
      await lockAggregate(tx, 'personal_memory', rootId);
      const [current] = await tx.select().from(fragments).where(or(eq(fragments.id, rootId), eq(fragments.root_id, rootId)))
        .orderBy(desc(fragments.revision)).limit(1).for('update');
      if (!current || current.revision !== cmd.expectedRevision) fail('memory_revision_conflict', '个人记忆已变化，请重新读取');
      if (current.withdrawn_at !== null) fail('memory_already_withdrawn', '已撤回记忆需编辑后恢复');
      await tx.update(fragments).set({ last_verified_at: new Date() }).where(eq(fragments.id, current.id));
      return view(tx, principalId, rootId);
    });
  }
  const edit = (cmd: Change & { text: string }) => change(cmd, false);
  const withdraw = (cmd: Change) => change(cmd, true);
  return { list, applicable, read, edit, withdraw, renew };
}
