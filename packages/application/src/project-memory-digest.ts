import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { ProjectMemoryDigestView } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate } from './aggregate-lock.js';
import { memoryCandidateDateFilter, type MemoryCandidateDates } from './memory-candidate-search.js';
import { lexicalVariantScore, tokenizeBilingualSearch, toOrTsQuery, uniqueQueryTokens, weightedSearchTsvectorSql, writtenLikeSource } from './memory-tokenizer.js';
import { assertProjectAccess } from './project-access.js';
import { listCurrentProjectMaterialCandidates } from './project-material-catalog.js';
import { codeCondition, createPublicCode } from './public-code.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Actor = { projectCode: string; principalCode: string };

export interface DigestCandidateItem {
  source: string;
  kind: 'confirmed_decision' | 'project_material';
  title?: string;
  text: string;
  createdAt: Date;
}

const CITATION_PATTERN = /\[source:\s*([0-9A-HJKMNP-TV-Z]{20})\]/gu;
const digests = schema.projectMemoryDigests;

function parseCitedSources(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every(item => typeof item === 'string' && /^[0-9A-HJKMNP-TV-Z]{20}$/u.test(item))
      ? parsed as string[]
      : [];
  } catch {
    return [];
  }
}

/**
 * Enforces strict citation conservation (adapted from Linger's citation guard):
 * - Every non-empty bullet/line must cite at least one `[source: <20-char-code>]`
 * - Every cited code must belong to the authoritative current project candidate set
 * - Summary language must not silently drift away from source script
 */
export function verifyProjectDigestText(summaryText: string, candidates: readonly DigestCandidateItem[]): string[] {
  const trimmed = summaryText.trim();
  if (!trimmed || trimmed.length > 4000) {
    throw new DomainError('memory_digest_invalid', '演进摘要长度超出限制或为空。');
  }
  const allowed = new Set(candidates.map(item => item.source));
  const lines = trimmed.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (!lines.length) {
    throw new DomainError('memory_digest_invalid', '演进摘要至少需要包含一条有出处的结论。');
  }
  const cited = new Set<string>();
  for (const line of lines) {
    const lineCitations = [...line.matchAll(CITATION_PATTERN)].flatMap(match => (match[1] ? [match[1]] : []));
    if (!lineCitations.length) {
      throw new DomainError('memory_digest_citation_missing', '演进摘要每条要点都必须附带有效 [source: 编码] 引用。');
    }
    for (const code of lineCitations) {
      if (!allowed.has(code)) {
        throw new DomainError('memory_digest_citation_invalid', '演进摘要引用了不存在或不属于当前有效版本的来源。');
      }
      cited.add(code);
    }
  }
  const sample = candidates.slice(0, 12).map(item => `${item.title ?? ''} ${item.text}`).join('\n');
  if (sample && !writtenLikeSource(sample, trimmed)) {
    throw new DomainError('memory_digest_language_drift', '演进摘要语言与原始项目材料不一致。');
  }
  return [...cited];
}

export function buildDeterministicProjectDigest(candidates: readonly DigestCandidateItem[], budgetChars = 3200): string {
  const lines: string[] = [];
  let used = 0;
  for (const item of candidates) {
    const snippet = item.text.replace(/\s+/gu, ' ').trim().slice(0, 180);
    const label = item.kind === 'confirmed_decision' ? '已确认方案' : `资料·${item.title ?? '项目资料'}`;
    const line = `- 【${label}】${snippet} [source: ${item.source}]`;
    if (lines.length > 0 && used + line.length + 1 > budgetChars) break;
    lines.push(line);
    used += line.length + 1;
    if (lines.length >= 16) break;
  }
  return lines.join('\n');
}

async function loadAuthoritativeDigestCandidates(tx: Tx, projectId: bigint, sources?: readonly string[]): Promise<DigestCandidateItem[]> {
  if (sources && !sources.length) return [];
  const { memoryFragments: fragments, memoryCaptureReceipts: receipts, requirementTopicEntries: entries } = schema;
  const decisionRows = await tx.select({
    source: entries.code,
    text: fragments.text,
    createdAt: fragments.created_at,
  }).from(fragments)
    .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
    .innerJoin(entries, eq(entries.id, fragments.entry_id))
    .innerJoin(schema.requirementTopics, eq(schema.requirementTopics.id, entries.topic_id))
    .innerJoin(schema.requirements, eq(schema.requirements.id, receipts.requirement_id))
    .where(and(
      eq(receipts.project_id, projectId),
      sources ? inArray(entries.code, [...sources]) : undefined,
      eq(fragments.state, 'confirmed'),
      isNull(fragments.withdrawn_at),
      isNull(entries.withdrawn_at),
      eq(schema.requirementTopics.status, 'decided'),
      eq(schema.requirements.current_revision, receipts.revision_after),
      sql`not exists (select 1 from memory_fragments newer where newer.supersedes_id = ${fragments.id})`,
      sql`not exists (select 1 from requirement_topic_entries next where next.supersedes_entry_id = ${entries.id})`,
      sql`not exists (select 1 from requirement_topic_entries newer where newer.topic_id = ${entries.topic_id} and newer.entry_type = 'decision' and newer.withdrawn_at is null and newer.id > ${entries.id})`,
    ))
    .orderBy(desc(fragments.id))
    .limit(sources?.length ?? 12);

  const materials = await listCurrentProjectMaterialCandidates(tx, { projectId, revisionCodes: sources });
  const materialItems: DigestCandidateItem[] = (sources ? materials : materials.slice(0, 12)).map(item => ({
    source: item.sourceCitation,
    kind: 'project_material',
    title: item.title,
    text: item.summary,
    createdAt: new Date(),
  }));

  return [
    ...decisionRows.map(row => ({
      source: row.source,
      kind: 'confirmed_decision' as const,
      text: row.text,
      createdAt: row.createdAt,
    })),
    ...materialItems,
  ];
}

export async function projectDigestMemoryEvidence(
  tx: Tx,
  projectId: bigint,
  input: MemoryCandidateDates & { query?: string; alternates?: readonly string[]; sources?: readonly string[] } = {},
) {
  if (input.sources && !input.sources.length) return [];
  const variants = input.query ? [input.query, ...(input.alternates ?? [])] : [];
  const tsQueries = variants.map(item => toOrTsQuery(item)).filter((item): item is string => Boolean(item));
  const queryTokenSets = variants.map(item => uniqueQueryTokens(item)).filter(tokens => tokens.length > 0);
  const literalSql = input.query
    ? sql<boolean>`strpos(lower(${digests.summary_text} || ' ' || ${digests.code}), lower(${input.query})) > 0`
    : undefined;
  const ftsSql = tsQueries.length
    ? or(...tsQueries.map(tsq => sql`${digests.search_tsv} @@ to_tsquery('simple', ${tsq})`))
    : undefined;
  const rows = await tx.select().from(digests).where(and(
    eq(digests.project_id, projectId),
    eq(digests.active, true),
    memoryCandidateDateFilter(digests.created_at, input),
    input.sources ? inArray(digests.code, [...input.sources]) : (input.query ? or(literalSql, ftsSql) : undefined),
  )).orderBy(desc(digests.id)).limit(4);

  const output = [];
  for (const row of rows) {
    const citedSources = parseCitedSources(row.cited_sources);
    if (!citedSources.length) continue;
    const current = await loadAuthoritativeDigestCandidates(tx, projectId, citedSources);
    const live = new Set(current.map(item => item.source));
    if (citedSources.some(code => !live.has(code))) continue;
    const literal = input.query
      ? `${row.code} ${row.summary_text}`.toLocaleLowerCase().includes(input.query.toLocaleLowerCase())
      : false;
    if (input.query && !literal && queryTokenSets.length) {
      const titleSet = new Set(tokenizeBilingualSearch(row.code));
      const docSet = new Set([...titleSet, ...tokenizeBilingualSearch(row.summary_text)]);
      if (!queryTokenSets.some(tokens => lexicalVariantScore(docSet, titleSet, tokens) !== null)) continue;
    }
    output.push({
      literal,
      externalRef: null,
      createdAt: row.created_at,
      title: '项目演进摘要',
      data: {
        source: row.code,
        sourceKind: 'project_digest' as const,
        scope: 'project' as const,
        state: 'documented' as const,
        text: row.summary_text,
        citedSources,
        periodStart: row.period_start.toISOString(),
        periodEnd: row.period_end.toISOString(),
        evidenceStatus: '这是项目演进只读摘要，仅作全局导航，不代表新增正式决定；请按 citedSources 回查原始记录。',
      },
    });
  }
  return output;
}

export function createProjectMemoryDigestUseCases(db: Db) {
  async function authorize(tx: Tx, cmd: Actor, manage: boolean) {
    const [project] = await tx.select({ id: schema.projects.id, code: schema.projects.code, status: schema.projects.status })
      .from(schema.projects).where(codeCondition(schema.projects, cmd.projectCode.trim())).limit(1);
    if (!project) throw new DomainError('project_forbidden', '无权访问项目');
    await lockAggregate(tx, 'project', project.id, !manage);
    if (manage && project.status !== 'active') throw new DomainError('project_archived', '归档项目不能刷新演进摘要');
    const [principal] = await tx.select({ id: schema.users.id, code: schema.users.code }).from(schema.users)
      .where(and(codeCondition(schema.users, cmd.principalCode.trim()), eq(schema.users.status, 'active'),
        eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at))).limit(1).for('share');
    if (!principal) throw new DomainError('project_forbidden', '无权访问项目');
    await assertProjectAccess(tx, project.id, principal.id, manage ? 'manage' : 'read');
    return { projectId: project.id, projectCode: project.code, principalId: principal.id };
  }

  async function readLatest(cmd: Actor): Promise<ProjectMemoryDigestView | null> {
    return db.transaction(async tx => {
      const actor = await authorize(tx, cmd, false);
      const rows = await projectDigestMemoryEvidence(tx, actor.projectId);
      const first = rows[0];
      if (!first) return null;
      return {
        source: first.data.source,
        projectCode: actor.projectCode,
        periodStart: first.data.periodStart,
        periodEnd: first.data.periodEnd,
        text: first.data.text,
        citedSources: first.data.citedSources,
        createdAt: first.createdAt.toISOString(),
      };
    });
  }

  async function refresh(
    cmd: Actor,
    summarize?: (candidates: readonly DigestCandidateItem[]) => Promise<string> | string,
  ): Promise<ProjectMemoryDigestView> {
    const snapshot = await db.transaction(async tx => {
      const actor = await authorize(tx, cmd, true);
      const candidates = await loadAuthoritativeDigestCandidates(tx, actor.projectId);
      if (!candidates.length) {
        throw new DomainError('memory_no_material', '当前项目尚无可用于生成演进摘要的已确认方案或资料。');
      }
      return candidates;
    });

    const rawSummary = summarize ? (await summarize(snapshot)).trim() : undefined;
    const selectedSources = rawSummary === undefined ? undefined : verifyProjectDigestText(rawSummary, snapshot);

    return db.transaction(async tx => {
      const actor = await authorize(tx, cmd, true);
      // A new decision in another topic may displace a still-current source from the generation shortlist.
      const currentCandidates = await loadAuthoritativeDigestCandidates(tx, actor.projectId, selectedSources);
      if (selectedSources && selectedSources.some(source => !currentCandidates.some(item => item.source === source))) {
        throw new DomainError('memory_digest_citation_invalid', '演进摘要引用了不存在或不属于当前有效版本的来源。');
      }
      if (!currentCandidates.length) {
        throw new DomainError('memory_no_material', '当前项目尚无可用于生成演进摘要的已确认方案或资料。');
      }
      const summaryText = rawSummary ?? buildDeterministicProjectDigest(currentCandidates);
      const citedSources = selectedSources ?? verifyProjectDigestText(summaryText, currentCandidates);
      const times = currentCandidates.map(item => item.createdAt.getTime());
      const nowTime = new Date();
      const periodStart = new Date(Math.min(...times, nowTime.getTime()));
      const periodEnd = new Date(Math.max(...times, nowTime.getTime()));
      const code = createPublicCode();

      await tx.update(digests).set({ active: false }).where(and(eq(digests.project_id, actor.projectId), eq(digests.active, true)));
      const [inserted] = await tx.insert(digests).values({
        code,
        project_id: actor.projectId,
        period_start: periodStart,
        period_end: periodEnd,
        summary_text: summaryText,
        cited_sources: JSON.stringify(citedSources),
        search_tsv: weightedSearchTsvectorSql({ a: `${code} 项目演进摘要`, b: summaryText, c: 'project_digest' }),
        active: true,
        created_at: nowTime,
      }).returning();
      if (!inserted) throw new Error('Project memory digest insert failed');

      return {
        source: inserted.code,
        projectCode: actor.projectCode,
        periodStart: inserted.period_start.toISOString(),
        periodEnd: inserted.period_end.toISOString(),
        text: inserted.summary_text,
        citedSources,
        createdAt: inserted.created_at.toISOString(),
      };
    });
  }

  return { readLatest, refresh };
}
