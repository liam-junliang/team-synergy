import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNull, lte, lt, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  ExperienceListInput, ExperienceManageInput, ExperienceOutcomeInput, ExperienceProposeInput, ExperienceReadInput, ExperienceSearchInput,
  isPublicCode, type ExperienceConditions, type ExperienceEvidence, type ExperienceView,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { memoryProjectScope } from './memory-read-snapshot.js';
import { matchesRecordedText, resolveExperienceEvidence, type ResolvedExperienceEvidence } from './memory-experience-evidence.js';
import { MEMORY_REVIEW_WINDOW_MS as reviewWindow, quotedInSource } from './memory-tokenizer.js';
import { assertProjectAccess, isProjectManager, type AccessDb } from './project-access.js';

const { memoryExperiences: experiences, memoryExperienceRevisions: revisions, memoryExperienceEvidence: references,
  memoryExperienceEvents: events, projects, users } = schema;
type Root = typeof experiences.$inferSelect;
type Revision = typeof revisions.$inferSelect;
type Scope = Root['scope'];
type Command<T> = T & { principalCode: string; projectCode: string };
type Actor = { principalCode: string; projectCode: string; principalId: bigint; projectId: bigint; canManage: boolean; active: boolean };
type Evidence = ExperienceEvidence & { outcome: 'support' | 'contradict'; source_version: string };
type LiveEvidence = Evidence & { resolved: ResolvedExperienceEvidence; requiresReview: boolean };
type Content = Pick<Revision, 'conditions' | 'recommendation' | 'observation' | 'review_at' | 'managed'>;
type Head = { root: Root; revision: Revision };
type Live = { evidence: LiveEvidence[]; state: Revision['state']; count: number; lost: boolean; observation: string; counterexamplePending: boolean };

const checkInterval = 60_000;
const evidenceLimit = 32;
const pageSize = 25;
const listLimit = 100;
const unavailable = () => new DomainError('memory_experience_unavailable', '经验不可用');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const conditionKey = (c: ExperienceConditions) => digest([normalized(c.system), normalized(c.version), normalized(c.symptom)]);
const fingerprint = (c: ExperienceConditions, recommendation: string) => digest([conditionKey(c), normalized(recommendation)]);
const referenceKey = (value: Pick<Evidence, 'kind' | 'source' | 'outcome'>) => `${value.kind}:${value.source}:${value.outcome}`;
const activeUser = and(eq(users.status, 'active'), eq(users.pending_deletion, false), isNull(users.deleted_at));

function scoped(actor: Actor, scope: Scope) {
  return and(eq(experiences.project_id, actor.projectId), eq(experiences.scope, scope),
    scope === 'personal' ? eq(experiences.owner_id, actor.principalId) : undefined);
}

function currentHead(tx: AccessDb, filter: SQL | undefined) {
  return tx.select({ root: experiences, revision: revisions }).from(experiences)
    .innerJoin(revisions, and(eq(revisions.experience_id, experiences.id), eq(revisions.revision, sql<number>`(
      select max(mr.revision) from memory_experience_revisions mr where mr.experience_id = ${experiences.id}
    )`))).where(filter);
}

// Earlier versions replaced the observation on automatic updates. Only the originating
// proposal or a deliberate governance revision can establish the claim to verify.
async function establishedObservations(tx: AccessDb, rows: Revision[]) {
  const observations = new Map<bigint, string>();
  const previous: bigint[] = [];
  for (const row of rows) {
    if (row.cause === 'propose' || row.cause === 'correct' || row.cause === 'restore') observations.set(row.id, row.observation);
    else previous.push(row.id);
  }
  if (previous.length) {
    const prior = alias(revisions, 'prior');
    const basis = await tx.selectDistinctOn([revisions.id], { id: revisions.id, observation: prior.observation }).from(revisions)
      .innerJoin(prior, and(eq(prior.experience_id, revisions.experience_id), lt(prior.revision, revisions.revision),
        inArray(prior.cause, ['propose', 'correct', 'restore'])))
      .where(inArray(revisions.id, previous)).orderBy(revisions.id, desc(prior.revision));
    for (const row of basis) observations.set(row.id, row.observation);
  }
  return observations;
}

async function establishedObservation(tx: AccessDb, revision: Revision) {
  return (await establishedObservations(tx, [revision])).get(revision.id) ?? '';
}

// Connected components prevent task/defect overlaps (including transitive overlaps) from counting twice.
function supportGroups(evidence: LiveEvidence[]) {
  const groups: { anchors: Set<string>; at: number }[] = [];
  for (const row of evidence) {
    const { anchor, anchors, polarity, observedAt } = row.resolved;
    if (row.requiresReview || row.outcome !== 'support' || polarity !== 'support' || !anchor || !observedAt) continue;
    const group = { anchors: new Set([anchor, ...(anchors ?? [])]), at: observedAt.getTime() };
    for (const [i, existing] of [...groups.entries()].reverse()) {
      if (![...existing.anchors].some(key => group.anchors.has(key))) continue;
      for (const key of existing.anchors) group.anchors.add(key);
      group.at = Math.max(group.at, existing.at);
      groups.splice(i, 1);
    }
    groups.push(group);
  }
  return groups;
}

const hasReadableLead = (evidence: LiveEvidence[]) => evidence.some(row => row.outcome === 'support' && !row.requiresReview);
const hasCounterexample = (evidence: LiveEvidence[]) => evidence.some(row =>
  row.requiresReview || (row.outcome === 'contradict' && row.resolved.polarity !== null));

function evaluate(evidence: LiveEvidence[], reviewAt: Date, now: Date, counterexamplePending: boolean) {
  const groups = supportGroups(evidence);
  const count = groups.length;
  const state: Revision['state'] = counterexamplePending || (evidence.length > 0 && reviewAt <= now) ? 'needs_review' : count >= 2 ? 'verified' : 'clue';
  return { count, state };
}

function initialReview(evidence: LiveEvidence[], now: Date) {
  const times = supportGroups(evidence).map(group => group.at).sort((a, b) => b - a);
  return new Date((times[1] ?? times[0] ?? now.getTime()) + reviewWindow);
}

function classify(content: Content, item: ExperienceEvidence, outcome: Evidence['outcome'],
  resolved?: ResolvedExperienceEvidence): LiveEvidence | null {
  if (!resolved || (resolved.polarity === 'contradict' && outcome === 'support')) return null;
  const differentResult = resolved.actualResult !== null && !matchesRecordedText(resolved.actualResult, content.observation);
  if (resolved.polarity === 'support' && outcome === 'contradict' && !differentResult) return null;
  return { kind: item.kind, source: item.source, quote: item.quote, outcome, source_version: resolved.version,
    requiresReview: resolved.polarity === 'support' && outcome === 'support' && differentResult, resolved };
}

function hasObservation(rows: LiveEvidence[], observation: string) {
  return !observation || rows.some(item => item.resolved.actualResult !== null
    ? matchesRecordedText(item.resolved.actualResult, observation)
    : quotedInSource(item.quote, observation) || item.resolved.observations?.includes(observation));
}

async function inputs(tx: AccessDb, actor: Actor, scope: Scope, content: Content,
  items: ExperienceEvidence[], outcome: Evidence['outcome'], observation?: string) {
  const observations = [...new Set([content.observation, observation ?? ''])];
  const resolved = await resolveExperienceEvidence(tx as Db, actor, scope,
    items.map(evidence => ({ evidence, conditions: content.conditions, recommendation: content.recommendation, observations })));
  const rows = items.map(item => {
    const row = classify(content, item, outcome, resolved.get(item));
    if (!row) throw new DomainError('memory_experience_evidence_invalid', '证据不可用，或与当前经验的条件、建议或结果不符');
    return row;
  });
  const evidence = mergeEvidence([], rows);
  if (observation && !hasObservation(evidence, observation)) {
    throw new DomainError('memory_experience_evidence_invalid', '观察内容需有对应的原始证据');
  }
  return evidence;
}

type Stored = typeof references.$inferSelect;
async function storedEvidence(tx: AccessDb, ids: bigint[]) {
  return ids.length ? tx.select().from(references).where(inArray(references.revision_id, ids)).orderBy(references.id) : [];
}

async function verifyStored(tx: AccessDb, actor: Actor, scope: Scope, contentByRevision: Map<bigint, Content>, stored: Stored[]) {
  const results = new Map<bigint, { evidence: LiveEvidence[]; lost: boolean }>();
  const checks = stored.flatMap(evidence => {
    const content = contentByRevision.get(evidence.revision_id);
    return content ? [{ evidence, conditions: content.conditions, recommendation: content.recommendation,
      observations: [content.observation] }] : [];
  });
  const resolved = await resolveExperienceEvidence(tx as Db, actor, scope, checks);
  for (const { evidence: item } of checks) {
    const content = contentByRevision.get(item.revision_id);
    if (!content) continue;
    const result = results.get(item.revision_id) ?? { evidence: [], lost: false };
    const row = classify(content, item, item.outcome, resolved.get(item));
    if (row?.source_version === item.source_version) result.evidence.push(row);
    else result.lost = true;
    results.set(item.revision_id, result);
  }
  return results;
}

async function liveEvidence(tx: AccessDb, actor: Actor, scope: Scope, revision: Revision, content: Content = revision) {
  const results = await verifyStored(tx, actor, scope, new Map([[revision.id, content]]), await storedEvidence(tx, [revision.id]));
  return results.get(revision.id) ?? { evidence: [], lost: false };
}

async function inspectHeads(tx: AccessDb, actor: Actor, scope: Scope, rows: Revision[], now: Date, audit = false, stored?: Stored[]) {
  const observations = await establishedObservations(tx, rows);
  const content = new Map<bigint, Content>();
  for (const revision of rows) {
    if (revision.state !== 'withdrawn' || audit) content.set(revision.id, { ...revision, observation: observations.get(revision.id) ?? '' });
  }
  const verified = await verifyStored(tx, actor, scope, content, stored ?? await storedEvidence(tx, [...content.keys()]));
  return rows.map((revision): Live => {
    const live = verified.get(revision.id) ?? { evidence: [], lost: false };
    const observation = observations.get(revision.id) ?? '';
    const counterexamplePending = revision.counterexample_pending || hasCounterexample(live.evidence);
    const state = revision.state === 'withdrawn' ? { state: 'withdrawn' as const, count: 0 }
      : evaluate(live.evidence, revision.review_at, now, counterexamplePending);
    return { ...live, ...state, observation: hasObservation(live.evidence, observation) ? observation : '', counterexamplePending };
  });
}

async function inspect(tx: AccessDb, actor: Actor, head: Head, now: Date, audit = false): Promise<Live> {
  const [live] = await inspectHeads(tx, actor, head.root.scope, [head.revision], now, audit);
  if (!live) throw unavailable();
  return live;
}

function needsReconciliation(revision: Revision, live: Live) {
  return live.lost || live.observation !== revision.observation || live.state !== revision.state || live.count !== revision.independent_count ||
    live.counterexamplePending !== revision.counterexample_pending;
}

function describeEvidence({ kind, source, quote, outcome, resolved, requiresReview }: LiveEvidence, linkExecution = false): ExperienceView['evidence'][number] {
  return { kind, source, quote, outcome: resolved.polarity === null ? 'context' : outcome,
    ...(linkExecution && kind === 'test_result' && resolved.executionCode ? { executionCode: resolved.executionCode } : {}),
    ...(requiresReview ? { requiresReview: true } : {}) };
}

function describe(head: Head, actor: Actor, live: Live, mode: 'recall' | 'detail' | 'audit'): ExperienceView {
  const { root, revision } = head;
  const audit = mode === 'audit';
  const linkExecution = mode !== 'recall' && root.scope === 'project';
  const showContent = audit ? live.evidence.length > 0 : live.state !== 'withdrawn' && hasReadableLead(live.evidence);
  return { experience: root.code, source: revision.code, revision: revision.revision, scope: root.scope,
    state: live.state, conditions: showContent ? revision.conditions : { system: '', version: '', symptom: '' },
    recommendation: showContent ? revision.recommendation : '',
    observation: showContent && !live.lost ? live.observation : '',
    evidence: showContent ? live.evidence.map(row => describeEvidence(row, linkExecution)) : [],
    independentCount: live.count, reviewAt: revision.review_at.toISOString(), createdAt: revision.created_at.toISOString(),
    canManage: actor.active && (root.scope === 'personal' || actor.canManage),
    ...(audit && showContent && revision.reason && (!live.lost || revision.cause === 'reconcile') ? { reason: revision.reason } : {}),
  };
}

async function append(tx: AccessDb, root: Root, head: Revision | undefined, content: Content, evidence: LiveEvidence[],
  change: { at: Date; by: bigint | null; cause: Revision['cause']; reason?: string; counterexampleExplained?: boolean }) {
  if (evidence.length > evidenceLimit) throw new DomainError('memory_experience_evidence_limit', '经验已达到证据上限，请缩小条件或整理现有证据');
  const counterexamplePending = hasCounterexample(evidence) || (head?.counterexample_pending === true && !change.counterexampleExplained);
  const assessed = evaluate(evidence, content.review_at, change.at, counterexamplePending);
  const state = change.cause === 'withdraw' ? 'withdrawn' : assessed.state;
  const [revision] = await tx.insert(revisions).values({ ...content, experience_id: root.id,
    revision: (head?.revision ?? 0) + 1, created_by: change.by, created_at: change.at, state,
    condition_key: conditionKey(content.conditions), fingerprint: fingerprint(content.conditions, content.recommendation),
    independent_count: state === 'withdrawn' ? 0 : assessed.count, cause: change.cause, reason: change.reason,
    counterexample_pending: counterexamplePending,
  }).returning();
  if (!revision) throw new Error('Memory experience revision was not inserted');
  if (evidence.length) await tx.insert(references).values(evidence.map(({ kind, source, quote, outcome, source_version }) =>
    ({ revision_id: revision.id, kind, source, quote, outcome, source_version })));
  await tx.update(experiences).set({ reconcile_after: nextCheck(revision, change.at, evidence.length) }).where(eq(experiences.id, root.id));
  return { root, revision };
}

function nextCheck(revision: Revision, now: Date, referenceCount: number) {
  if (revision.state === 'withdrawn' || !referenceCount) return null;
  const deadline = revision.state === 'verified' || revision.state === 'clue' ? revision.review_at.getTime() : Infinity;
  return new Date(Math.min(now.getTime() + checkInterval, deadline));
}

function mergeEvidence(old: LiveEvidence[], added: LiveEvidence[]) {
  const merged = new Map(old.map(row => [referenceKey(row), row]));
  for (const row of added) {
    const key = referenceKey(row);
    const previous = merged.get(key);
    if (!previous || (previous.resolved.polarity === null && row.resolved.polarity !== null)) merged.set(key, row);
  }
  return [...merged.values()];
}

function nextReview(head: Revision, surviving: LiveEvidence[], merged: LiveEvidence[], now: Date) {
  const existing = supportGroups(surviving);
  if (head.state === 'clue' && existing.length < 2 && head.review_at > now) return initialReview(merged, now);
  const groups = supportGroups(merged);
  const oldAnchors = new Set(existing.flatMap(group => [...group.anchors]));
  const newDates = groups.filter(group => ![...group.anchors].some(anchor => oldAnchors.has(anchor))).map(group => group.at);
  const verified = Math.max(...newDates);
  if (verified > head.review_at.getTime() - reviewWindow && (head.review_at > now || verified > head.review_at.getTime())) {
    return new Date(verified + reviewWindow);
  }
  return head.review_at;
}

async function actorFor(tx: AccessDb, principalCode: string, projectCode: string, scope: Scope,
  intent: 'read' | 'write' | 'manage' | 'audit'): Promise<Actor & { recallEnabled: boolean }> {
  const project = await memoryProjectScope(tx, eq(projects.code, projectCode), intent === 'read' || intent === 'audit');
  if (!project) throw unavailable();
  const account = tx.select({ id: users.id }).from(users).where(and(eq(users.code, principalCode), activeUser)).limit(1);
  const [user] = await (project.snapshot ? account : account.for('share'));
  if (!user) throw unavailable();
  const role = await assertProjectAccess(tx, project.id, user.id, intent === 'audit' || intent === 'read' || scope === 'personal' ? 'read' : intent);
  if (scope === 'project' && intent === 'audit' && !isProjectManager(role.role)) {
    throw new DomainError('project_forbidden', '当前项目权限不足');
  }
  const [current] = await tx.select({ status: projects.status, recallEnabled: projects.experience_recall_enabled })
    .from(projects).where(eq(projects.id, project.id));
  const active = current?.status === 'active';
  if (scope === 'personal' && intent !== 'read' && intent !== 'audit' && !active) {
    throw new DomainError('project_archived', '项目已归档，不能修改内容');
  }
  return { principalCode, projectCode, projectId: project.id, principalId: user.id, canManage: isProjectManager(role.role), active,
    recallEnabled: active && current?.recallEnabled === true };
}

type GraphHead = Head & { projectCode: string; projectName: string; projectStatus: string };
type GraphEvidence = ExperienceView['evidence'][number] & { target?: ResolvedExperienceEvidence['target'] };

/** Same personal owner query and read snapshot as the graph. Return a placeholder
 * for each unusable reference, never its old quote, classification or target. */
export async function personalGraphEvidence(tx: AccessDb, principalCode: string, visibleIds: Set<bigint>, heads: GraphHead[]) {
  const stored = await storedEvidence(tx, heads.map(head => head.revision.id));
  const byRevision = new Map<bigint, Stored[]>();
  for (const item of stored) {
    const group = byRevision.get(item.revision_id) ?? [];
    group.push(item);
    byRevision.set(item.revision_id, group);
  }
  const byProject = new Map<string, GraphHead[]>();
  for (const head of heads) {
    if (!visibleIds.has(head.root.project_id) || head.projectStatus !== 'active') continue;
    const group = byProject.get(head.projectCode) ?? [];
    group.push(head);
    byProject.set(head.projectCode, group);
  }
  const liveByRevision = new Map<bigint, Live>();
  const now = new Date();
  for (const [projectCode, group] of byProject) {
    const actor = await actorFor(tx, principalCode, projectCode, 'personal', 'read');
    if (!actor.active) continue;
    const rows = group.filter(({ root }) => root.scope === 'personal' && root.owner_id === actor.principalId &&
      root.project_id === actor.projectId).map(head => head.revision);
    const verified = await inspectHeads(tx, actor, 'personal', rows, now, false, rows.flatMap(row => byRevision.get(row.id) ?? []));
    for (const [index, row] of rows.entries()) {
      const live = verified[index];
      if (live && hasReadableLead(live.evidence)) liveByRevision.set(row.id, live);
    }
  }
  return heads.map(head => {
    const live = liveByRevision.get(head.revision.id);
    const checked = new Map(live?.evidence.map(item => [referenceKey(item), item]));
    const evidence = (byRevision.get(head.revision.id) ?? []).map((item): GraphEvidence => {
      const row = checked.get(referenceKey(item));
      if (!row?.resolved.target) return { kind: item.kind, source: item.source, outcome: 'context', quote: '', requiresReview: true };
      return { ...describeEvidence(row), target: row.resolved.target };
    });
    return { ...head, state: live?.state ?? 'needs_review' as const,
      observation: live && !live.lost && evidence.every(item => item.target) ? live.observation : '', evidence };
  });
}

async function recordEvent(tx: AccessDb, actor: Actor, eventId: string, hash: string, head: Head) {
  await tx.insert(events).values({ project_id: actor.projectId, principal_id: actor.principalId,
    event_key: eventId, payload_hash: hash, revision_id: head.revision.id });
}

async function replay(tx: AccessDb, actor: Actor, scope: Scope, eventId: string, hash: string) {
  const [receipt] = await tx.select({ hash: events.payload_hash, id: revisions.experience_id }).from(events)
    .innerJoin(revisions, eq(revisions.id, events.revision_id))
    .where(and(eq(events.project_id, actor.projectId), eq(events.principal_id, actor.principalId), eq(events.event_key, eventId))).limit(1);
  if (!receipt) return undefined;
  if (receipt.hash !== hash) throw new DomainError('memory_experience_event_conflict', '事件编号已用于其他操作');
  const [head] = await currentHead(tx, and(scoped(actor, scope), eq(experiences.id, receipt.id))).limit(1);
  if (!head) throw unavailable();
  return head;
}

async function fingerprintHead(tx: AccessDb, actor: Actor, scope: Scope, content: Content) {
  const [head] = await currentHead(tx, and(scoped(actor, scope), inArray(experiences.id,
    tx.select({ id: revisions.experience_id }).from(revisions).where(eq(revisions.fingerprint, fingerprint(content.conditions, content.recommendation))),
  ))).orderBy(experiences.id).limit(1);
  return head;
}

async function browse(tx: AccessDb, command: Pick<Actor, 'principalCode' | 'projectCode'>,
  input: ExperienceListInput | ExperienceSearchInput, forGraph = false) {
  const actor = await actorFor(tx, command.principalCode, command.projectCode, input.scope, 'read');
  const now = new Date();
  const result: ExperienceView[] = [];
  const search = 'conditions' in input ? input : null;
  if (search && !actor.recallEnabled) return [];
  const query = search?.query ? normalized(search.query) : undefined;
  const audit = !search && (input.scope === 'personal' || actor.canManage);
  let cursor: bigint | undefined;
  if ('cursor' in input && input.cursor) {
    const [anchor] = await currentHead(tx, and(scoped(actor, input.scope), eq(experiences.code, input.cursor))).limit(1);
    if (!anchor || (!audit && !hasReadableLead((await inspect(tx, actor, anchor, now)).evidence))) throw unavailable();
    cursor = anchor.root.id;
  }
  while (result.length < listLimit) {
    const rows = await currentHead(tx, and(scoped(actor, input.scope), cursor === undefined ? undefined : lt(experiences.id, cursor),
      search ? eq(revisions.condition_key, conditionKey(search.conditions)) : undefined))
      .orderBy(desc(experiences.id)).limit(pageSize);
    const verified = await inspectHeads(tx, actor, input.scope, rows.map(head => head.revision), now, audit);
    for (const [index, head] of rows.entries()) {
      const live = verified[index];
      if (!live) throw unavailable();
      if (!audit && !hasReadableLead(live.evidence)) continue;
      const view = describe(head, actor, live, forGraph || search ? 'recall' : audit ? 'audit' : 'detail');
      if (query && !normalized(`${view.recommendation}\n${view.observation}`).includes(query)) continue;
      result.push(view);
      if (result.length === listLimit) break;
    }
    if (rows.length < pageSize) break;
    cursor = rows.at(-1)?.root.id;
  }
  return result;
}

// Keep the project graph's listing window, but apply the normal non-audit
// visibility rule to the already validated evidence before discarding polarity.
export function projectGraphExperiences(tx: AccessDb, actor: Pick<Actor, 'principalCode' | 'projectCode'>) {
  return browse(tx, actor, { scope: 'project' }, true);
}

export function createMemoryExperienceUseCases(db: AccessDb) {
  async function write(actorInput: Command<{ scope: Scope; eventId: string }>, input: { scope: Scope; eventId: string },
    kind: 'propose' | 'record' | 'manage', change: (tx: AccessDb, actor: Actor, now: Date) => Promise<Head>) {
    return db.transaction(async tx => {
      const actor = await actorFor(tx, actorInput.principalCode, actorInput.projectCode, input.scope, kind === 'manage' ? 'manage' : 'write');
      const hash = digest([kind, input]);
      const now = new Date();
      const previous = await replay(tx, actor, input.scope, input.eventId, hash);
      const head = previous ?? await change(tx, actor, now);
      const live = await inspect(tx, actor, head, now, kind === 'manage');
      if (kind !== 'manage' && !live.evidence.length) throw unavailable();
      if (!previous) await recordEvent(tx, actor, input.eventId, hash, head);
      const result = describe(head, actor, live, kind === 'manage' ? 'audit' : 'recall');
      return kind !== 'manage' && !actor.recallEnabled ? { ...result, recallPaused: true as const } : result;
    });
  }

  async function expectedHead(tx: AccessDb, actor: Actor, input: ExperienceReadInput & { expectedRevision: number }) {
    const [head] = await currentHead(tx, and(scoped(actor, input.scope), eq(experiences.code, input.experience))).limit(1);
    if (!head) throw unavailable();
    if (head.revision.revision !== input.expectedRevision) {
      throw new DomainError('memory_experience_revision_conflict', '经验已有较新修订，请重新读取后再试');
    }
    return head;
  }

  return {
    sameClaim(current: ExperienceView, draft: Pick<ExperienceProposeInput, 'conditions' | 'recommendation'>) {
      return fingerprint(current.conditions, current.recommendation) === fingerprint(draft.conditions, draft.recommendation);
    },
    async propose(command: Command<ExperienceProposeInput>) {
      const { principalCode: _principal, projectCode: _project, ...raw } = command;
      const input = ExperienceProposeInput.parse(raw);
      return write(command, input, 'propose', async (tx, actor, now) => {
        const content = { conditions: input.conditions, recommendation: input.recommendation, observation: input.observation,
          review_at: now, managed: false };
        const existing = await fingerprintHead(tx, actor, input.scope, content);
        if (existing?.revision.state === 'withdrawn') throw unavailable();
        const [withdrawal] = await currentHead(tx, and(scoped(actor, input.scope), eq(revisions.state, 'withdrawn'), inArray(experiences.id,
          tx.select({ id: revisions.experience_id }).from(revisions).innerJoin(references, eq(references.revision_id, revisions.id))
            .where(and(eq(revisions.condition_key, conditionKey(input.conditions)), inArray(references.source, input.evidence.map(item => item.source)))),
        ))).limit(1);
        if (withdrawal) throw unavailable();
        const evidence = await inputs(tx, actor, input.scope, content, input.evidence, 'support', input.observation);
        if (existing) return existing;
        const [root] = await tx.insert(experiences).values({ project_id: actor.projectId, owner_id: actor.principalId, scope: input.scope }).returning();
        if (!root) throw new Error('Memory experience was not inserted');
        return append(tx, root, undefined, { ...content, review_at: initialReview(evidence, now) }, evidence,
          { at: now, by: actor.principalId, cause: 'propose' });
      });
    },
    async record(command: Command<ExperienceOutcomeInput>) {
      const { principalCode: _principal, projectCode: _project, ...raw } = command;
      const input = ExperienceOutcomeInput.parse(raw);
      return write(command, input, 'record', async (tx, actor, now) => {
        const { root, revision } = await expectedHead(tx, actor, input);
        if (revision.state === 'withdrawn') throw unavailable();
        const content = { ...revision, observation: await establishedObservation(tx, revision) };
        const current = await liveEvidence(tx, actor, input.scope, revision, content);
        const added = await inputs(tx, actor, input.scope, content, input.evidence, input.outcome, input.observation);
        const merged = mergeEvidence(current.evidence, added);
        if (!current.lost && merged.every((row, i) => row === current.evidence[i])) return { root, revision };
        const keptObservation = hasObservation(merged, content.observation);
        return append(tx, root, revision, { conditions: revision.conditions, recommendation: revision.recommendation,
          observation: keptObservation ? content.observation : '',
          review_at: nextReview(revision, current.evidence, merged, now), managed: revision.managed,
        }, merged, { at: now, by: actor.principalId, cause: 'record' });
      });
    },
    async manage(command: Command<ExperienceManageInput>) {
      const { principalCode: _principal, projectCode: _project, ...raw } = command;
      const input = ExperienceManageInput.parse(raw);
      return write(command, input, 'manage', async (tx, actor, now) => {
        const { root, revision } = await expectedHead(tx, actor, input);
        if ((revision.state === 'withdrawn') !== (input.operation === 'restore')) throw unavailable();
        const basis = await establishedObservation(tx, revision);
        const content: Content = { conditions: input.conditions ?? revision.conditions, recommendation: input.recommendation ?? revision.recommendation,
          observation: input.observation ?? basis, review_at: revision.review_at, managed: true };
        const change = { at: now, by: actor.principalId, cause: input.operation, reason: input.reason };
        if (input.operation === 'withdraw') {
          const { evidence } = await liveEvidence(tx, actor, input.scope, revision, content);
          if (!hasObservation(evidence, content.observation)) content.observation = '';
          return append(tx, root, revision, content, evidence, change);
        }
        const previous = await liveEvidence(tx, actor, input.scope, revision, content);
        const evidence = input.evidence ? mergeEvidence(previous.evidence.filter(row => row.outcome === 'contradict'),
          await inputs(tx, actor, input.scope, content, input.evidence, 'support')) : previous.evidence;
        if (!evidence.length) throw new DomainError('memory_experience_evidence_invalid', '需要提供仍有效且符合条件的证据');
        const changed = fingerprint(content.conditions, content.recommendation) !== revision.fingerprint;
        if (changed) {
          const existing = await fingerprintHead(tx, actor, input.scope, content);
          if (existing && existing.root.id !== root.id) throw new DomainError('memory_experience_duplicate', '已有相同条件与建议的经验');
        }
        const changedClaim = content.observation !== basis;
        if (changed || changedClaim || input.evidence) content.review_at = initialReview(evidence, now);
        const hasVerifiedObservation = hasObservation(evidence, content.observation);
        if (input.observation && !hasVerifiedObservation) throw new DomainError('memory_experience_evidence_invalid', '观察内容需有对应的原始证据');
        if (!hasVerifiedObservation || (!input.observation && previous.lost)) content.observation = '';
        const counterexampleExplained = input.operation === 'correct' && (changed || changedClaim || Boolean(input.evidence)) &&
          evidence.some(row => row.outcome === 'support' && row.resolved.polarity === 'support') && !hasCounterexample(evidence);
        return append(tx, root, revision, content, evidence, { ...change, counterexampleExplained });
      });
    },
    async read(command: Command<ExperienceReadInput>): Promise<ExperienceView | null> {
      const { principalCode, projectCode, ...raw } = command;
      const input = ExperienceReadInput.parse(raw);
      return db.transaction(async tx => {
        const actor = await actorFor(tx, principalCode, projectCode, input.scope, 'read');
        const [head] = await currentHead(tx, and(scoped(actor, input.scope),
          or(eq(experiences.code, input.experience), eq(revisions.code, input.experience)))).limit(1);
        if (!head) return null;
        const live = await inspect(tx, actor, head, new Date());
        if (!hasReadableLead(live.evidence) || (head.revision.code === input.experience && needsReconciliation(head.revision, live))) return null;
        return describe(head, actor, live, 'detail');
      });
    },
    async readCitations(command: Command<{ scope?: Scope; sources: readonly string[] }>): Promise<ExperienceView[]> {
      if (!command.sources.length) return [];
      if (command.sources.length > 40 || !command.sources.every(isPublicCode)) {
        throw new DomainError('memory_invalid', '请提供最多四十个有效来源编码');
      }
      return db.transaction(async tx => {
        const actor = await actorFor(tx, command.principalCode, command.projectCode, command.scope ?? 'project', 'read');
        if (!actor.recallEnabled) return [];
        const allowed = command.scope ? scoped(actor, command.scope) : or(scoped(actor, 'project'), scoped(actor, 'personal'));
        const heads = await currentHead(tx, and(allowed, inArray(revisions.code, [...command.sources])));
        const results = new Map<string, ExperienceView>();
        const now = new Date();
        for (const scope of ['project', 'personal'] as const) {
          const group = heads.filter(head => head.root.scope === scope);
          if (!group.length) continue;
          const checked = await inspectHeads(tx, actor, scope, group.map(head => head.revision), now);
          for (const [index, head] of group.entries()) {
            const live = checked[index];
            if (live && hasReadableLead(live.evidence) && !needsReconciliation(head.revision, live)) {
              results.set(head.revision.code, describe(head, actor, live, 'recall'));
            }
          }
        }
        return [...new Set(command.sources)].flatMap(source => {
          const result = results.get(source);
          return result ? [result] : [];
        });
      });
    },
    async list(command: Command<ExperienceListInput>) {
      const { principalCode: _principal, projectCode: _project, ...raw } = command;
      const input = ExperienceListInput.parse(raw);
      return db.transaction(tx => browse(tx, command, input));
    },
    async search(command: Command<ExperienceSearchInput>) {
      const { principalCode: _principal, projectCode: _project, ...raw } = command;
      const input = ExperienceSearchInput.parse(raw);
      return db.transaction(tx => browse(tx, command, input));
    },
    async history(command: Command<ExperienceReadInput>) {
      const { principalCode, projectCode, ...raw } = command;
      const input = ExperienceReadInput.parse(raw);
      return db.transaction(async tx => {
        const actor = await actorFor(tx, principalCode, projectCode, input.scope, 'audit');
        const [root] = await tx.select().from(experiences).where(and(scoped(actor, input.scope), eq(experiences.code, input.experience))).limit(1);
        if (!root) return [];
        const chain = await tx.select().from(revisions).where(eq(revisions.experience_id, root.id)).orderBy(desc(revisions.revision));
        const now = new Date();
        const views: ExperienceView[] = [];
        for (let start = 0; start < chain.length; start += pageSize) {
          const batch = chain.slice(start, start + pageSize);
          const checked = await inspectHeads(tx, actor, input.scope, batch, now, true);
          for (const [index, revision] of batch.entries()) {
            const live = checked[index];
            if (!live) throw unavailable();
            views.push({ ...describe({ root, revision }, actor, { ...live, state: revision.state }, 'audit'), cause: revision.cause });
          }
        }
        return views;
      });
    },
    async reconcileNext(): Promise<{ experience: string; revision: number; changed: boolean } | null> {
      return db.transaction(async tx => {
        await lockAggregate(tx, 'memory-experience-reconcile', 'queue');
        const now = new Date();
        const [candidate] = await tx.select().from(experiences).where(lte(experiences.reconcile_after, now))
          .orderBy(experiences.reconcile_after, experiences.id).limit(1);
        if (!candidate) return null;
        await lockAggregate(tx, 'project', candidate.project_id);
        const [head] = await currentHead(tx, and(eq(experiences.id, candidate.id), lte(experiences.reconcile_after, now))).limit(1);
        if (!head) return null;
        const [project] = await tx.select().from(projects).where(eq(projects.id, head.root.project_id)).limit(1);
        const result = { experience: head.root.code, revision: head.revision.revision, changed: false };
        const retry = async () => {
          await tx.update(experiences).set({ reconcile_after: new Date(now.getTime() + checkInterval) }).where(eq(experiences.id, candidate.id));
          return result;
        };
        if (project?.status !== 'active') return retry();
        const { members } = schema;
        const owner = project.owner_principal_id;
        const authority = head.root.scope === 'personal' ? eq(users.id, head.root.owner_id) : or(
          owner === null ? undefined : eq(users.id, owner),
          inArray(users.id, tx.select({ id: members.principal_id }).from(members)
            .where(and(eq(members.project_id, project.id), inArray(members.role, ['owner', 'admin'])))),
        );
        const [user] = await tx.select({ id: users.id, code: users.code }).from(users).where(and(authority, activeUser))
          .orderBy(owner === null ? users.id : sql`${users.id} = ${owner} DESC`, users.id).limit(1).for('share');
        if (!user) return retry();
        try { await assertProjectAccess(tx, project.id, user.id, 'read'); }
        catch (error) {
          if (!(error instanceof DomainError) || error.code !== 'project_forbidden') throw error;
          return retry();
        }
        const actor = { principalCode: user.code, projectCode: project.code, principalId: user.id,
          projectId: project.id, canManage: true, active: true };
        const live = await inspect(tx, actor, head, now);
        if (!needsReconciliation(head.revision, live)) {
          await tx.update(experiences).set({ reconcile_after: nextCheck(head.revision, now, live.evidence.length) }).where(eq(experiences.id, candidate.id));
          return result;
        }
        const { conditions, recommendation, managed, review_at } = head.revision;
        const next = await append(tx, head.root, head.revision, { conditions, recommendation,
          observation: live.observation, managed, review_at }, live.evidence,
        { at: now, by: null, cause: 'reconcile', reason: live.lost ? '依赖证据失效' : '重新核验复审期限与独立证据' });
        return { ...result, revision: next.revision.revision, changed: true };
      });
    },
  };
}
