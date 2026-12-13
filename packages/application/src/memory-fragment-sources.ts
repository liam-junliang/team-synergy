import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { schema, type Db } from '@team-synergy/persistence';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const { memoryFragments: fragments, memoryCaptureReceipts: receipts, requirementTopicEntries: entries } = schema;

// Native timeline withdrawal and decision replacement also invalidate an old receipt or engine hit.
export function currentEvidence() {
  return and(isNull(fragments.withdrawn_at),
    sql`not exists (select 1 from memory_fragments newer where newer.supersedes_id = ${fragments.id})`,
    or(eq(fragments.state, 'preference'),
    and(eq(fragments.state, 'discussed'), isNull(receipts.topic_id), isNull(fragments.entry_id)),
    and(isNull(entries.withdrawn_at),
    eq(entries.topic_id, receipts.topic_id),
    sql`exists (select 1 from requirement_topics t where t.id = ${entries.topic_id} and t.project_id = ${receipts.project_id})`,
    sql`not exists (select 1 from requirement_topic_entries next where next.supersedes_entry_id = ${entries.id})`)));
}

export function activeTopicRevision() {
  return or(eq(fragments.state, 'preference'), isNull(receipts.topic_id), and(
    ne(schema.requirementTopics.status, 'archived'),
    eq(schema.requirements.current_revision, receipts.revision_after),
    or(
      // A decision closes the earlier proposal, not later observations.
      and(eq(fragments.state, 'discussed'), or(ne(schema.requirementTopics.status, 'decided'),
        sql`${entries.id} > (select max(decision.id) from requirement_topic_entries decision
          where decision.topic_id = ${entries.topic_id} and decision.entry_type = 'decision' and decision.withdrawn_at is null)`)),
      and(eq(fragments.state, 'confirmed'), eq(schema.requirementTopics.status, 'decided'),
        sql`not exists (select 1 from requirement_topic_entries newer where newer.topic_id = ${entries.topic_id}
          and newer.entry_type = 'decision' and newer.withdrawn_at is null and newer.id > ${entries.id})`),
    ),
  ));
}

/** Caller authorized this project under a project lock or a consistent read snapshot. Filter before paginating
 * so superseded decisions and archived discussions cannot displace live evidence. */
export async function readCurrentSharedMemory(tx: Tx, projectId: bigint, {
  limit = 200, confirmedOnly = false, sources,
}: { limit?: number; confirmedOnly?: boolean; sources?: readonly string[] } = {}) {
  const rows = await tx.select({
    fragmentId: fragments.id, adoptedFromId: fragments.adopted_from_id, topicId: receipts.topic_id,
    createdAt: fragments.created_at, source: sql<string>`coalesce(${entries.code}, ${fragments.code})`,
    state: fragments.state, text: fragments.text, topicCode: schema.requirementTopics.code,
    requirementCode: schema.requirements.code, sourceRevision: receipts.revision_after,
  }).from(fragments)
    .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
    .leftJoin(entries, eq(entries.id, fragments.entry_id))
    .leftJoin(schema.requirementTopics, eq(schema.requirementTopics.id, receipts.topic_id))
    .leftJoin(schema.requirements, eq(schema.requirements.id, receipts.requirement_id))
    .where(and(eq(receipts.project_id, projectId),
      confirmedOnly ? eq(fragments.state, 'confirmed') : inArray(fragments.state, ['discussed', 'confirmed']),
      sources ? inArray(entries.code, [...sources]) : undefined,
      currentEvidence(), activeTopicRevision()))
    .orderBy(desc(fragments.id)).limit(limit + 1);

  const items = rows.slice(0, limit).flatMap(row => row.state === 'preference' ? [] : [{
    fragmentId: row.fragmentId, adoptedFromId: row.adoptedFromId, topicId: row.topicId, createdAt: row.createdAt,
    data: { source: row.source, state: row.state, text: row.text,
      ...(row.topicCode ? { topicCode: row.topicCode } : {}),
      ...(row.requirementCode ? { requirementCode: row.requirementCode } : {}),
      ...(row.sourceRevision !== null ? { sourceRevision: row.sourceRevision } : {}) },
  }]);
  return { items, truncated: rows.length > limit };
}
