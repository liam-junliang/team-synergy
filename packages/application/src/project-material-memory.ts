import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { schema } from '@team-synergy/persistence';
import {
  memoryCandidateDateFilter, memoryLexicalCandidateLanes,
  type MemoryCandidateDates, type MemoryCandidateLane,
} from './memory-candidate-search.js';
import type { AccessDb } from './project-access.js';
import { listCurrentProjectMaterialCandidates, type ProjectMaterialCandidate } from './project-material-catalog.js';
import { lexicalVariantScore, tokenizeBilingualSearch, uniqueQueryTokens } from './memory-tokenizer.js';

const versions = schema.projectMaterialIndexVersions, jobs = schema.memoryProjectionJobs;
/** Index matches are discovery hints. Current original PG revision and project ACL (caller) remain authoritative. */
export async function projectMaterialMemoryEvidence(tx: AccessDb, projectId: bigint, input: MemoryCandidateDates & {
  query?: string; alternates?: readonly string[]; engineRefs?: readonly string[]; sources?: readonly string[]; limit?: number;
} = {}) {
  if (input.sources && !input.sources.length) return [];
  const refs = input.engineRefs ?? [];
  const variants = input.query ? [input.query, ...(input.alternates ?? [])] : [];
  const queryTokenSets = variants.map(item => uniqueQueryTokens(item)).filter(tokens => tokens.length > 0);
  const dateFilter = memoryCandidateDateFilter(versions.created_at, input);
  const literal = input.query
    ? sql<boolean>`strpos(lower(${versions.path} || ' ' || ${versions.title} || ' ' || ${versions.summary} || ' ' || ${versions.object_code} || ' ' || ${versions.source_citation}), lower(${input.query})) > 0`
    : sql<boolean>`false`;
  const engineMatch = refs.length ? and(eq(jobs.status, 'synced'), eq(jobs.operation, 'upsert'),
    or(inArray(jobs.external_ref, [...refs]), inArray(versions.code, [...refs]))) : undefined;
  const lanes: MemoryCandidateLane[] = input.query && !input.sources ? [
    { match: literal, order: desc(sql`(${versions.object_code} = ${input.query} or ${versions.source_citation} = ${input.query})`) },
    ...memoryLexicalCandidateLanes(versions.search_tsv, variants),
    ...(engineMatch ? [{ match: engineMatch }] : []),
  ] : [];
  const limit = input.limit ?? 30;
  if (limit <= 0) return [];
  const readPage = (lane: MemoryCandidateLane | undefined, offset: number) => tx.select({
    index: versions, externalRef: jobs.external_ref, projectionStatus: jobs.status, operation: jobs.operation, literal,
  })
    .from(versions).leftJoin(jobs, eq(jobs.material_index_id, versions.id))
    .where(and(eq(versions.project_id, projectId), eq(versions.active, true), dateFilter,
      input.sources ? inArray(versions.source_citation, [...input.sources]) : lane?.match))
    .orderBy(...(lane?.order ? [lane.order] : []), desc(versions.created_at), desc(versions.id))
    .limit(limit).offset(offset);
  type IndexRow = Awaited<ReturnType<typeof readPage>>[number];
  const verified = new Map<string, ProjectMaterialCandidate | undefined>();
  const accepted = new Map<string, { row: IndexRow; current: ProjectMaterialCandidate }>();
  let pending = (lanes.length ? lanes : [undefined]).map(lane => ({ lane, offset: 0, remaining: limit }));
  // A stale index must not consume a lane's quota. Read the next page only for
  // lanes that still need matches, and verify the combined page by revision.
  while (pending.length) {
    const pages: { page: (typeof pending)[number]; rows: IndexRow[] }[] = [];
    const unchecked = new Set<string>();
    for (const page of pending) {
      const rows = await readPage(page.lane, page.offset);
      for (const row of rows) {
        if (!verified.has(row.index.revision_code)) unchecked.add(row.index.revision_code);
      }
      pages.push({ page, rows });
    }
    if (unchecked.size) {
      const current = await listCurrentProjectMaterialCandidates(tx, { projectId, revisionCodes: [...unchecked] });
      for (const code of unchecked) verified.set(code, undefined);
      for (const row of current) verified.set(row.revisionCode, row);
    }
    pending = [];
    for (const { page, rows } of pages) {
      for (const row of rows) {
        const current = verified.get(row.index.revision_code);
        if (!current || current.sourceCitation !== row.index.source_citation || current.metadataHash !== row.index.metadata_hash) continue;
        accepted.set(current.sourceCitation, { row, current });
        if (--page.remaining === 0) break;
      }
      if (page.remaining && rows.length === limit) pending.push({ ...page, offset: page.offset + limit });
    }
  }
  const output = [];
  for (const { row, current } of accepted.values()) {
    const semantic = row.projectionStatus === 'synced' && row.operation === 'upsert' &&
      (refs.includes(row.externalRef ?? '') || refs.includes(row.index.code));
    let lexicalHit = false;
    if (input.query && !row.literal && queryTokenSets.length) {
      const titleSet = new Set(tokenizeBilingualSearch(`${row.index.path} ${row.index.title} ${row.index.object_code} ${row.index.source_citation}`));
      const docSet = new Set([...titleSet, ...tokenizeBilingualSearch(row.index.summary)]);
      lexicalHit = queryTokenSets.some(tokens => lexicalVariantScore(docSet, titleSet, tokens) !== null);
    }
    if (input.query && !row.literal && !lexicalHit && !semantic) continue;
    output.push({
      literal: row.literal,
      externalRef: semantic && !refs.includes(row.externalRef ?? '') ? row.index.code : row.externalRef,
      createdAt: row.index.created_at,
      title: `${current.path} ${current.title} ${current.objectCode}`,
      data: {
        source: current.sourceCitation, sourceKind: 'project_material' as const, materialSourceKind: current.sourceKind,
        scope: 'project' as const, state: 'documented' as const, documentCode: current.objectCode, objectCode: current.objectCode,
        sourceRevision: current.revision, title: current.title, titleTruncated: current.titleTruncated, text: `${current.title}\n${current.summary}`,
        path: current.path, summaryOrigin: current.summaryOrigin, textSearchable: current.textSearchable,
        locator: { sourceCitation: current.sourceCitation }, metadataHash: current.metadataHash,
        evidenceStatus: '这是当前资料的索引卡。记载不代表方案已确认或实际落实；正文请按locator调用read_project_material。',
      },
    });
  }
  return output;
}
