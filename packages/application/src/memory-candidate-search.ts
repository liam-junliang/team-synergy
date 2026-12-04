import { and, desc, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { toOrTsQuery } from './memory-tokenizer.js';

export type MemoryCandidateLane = { match: SQL; order?: SQL };
export type MemoryCandidateDates = { dateFrom?: Date; dateTo?: Date };

export function memoryCandidateDateFilter(date: SQLWrapper, { dateFrom, dateTo }: MemoryCandidateDates) {
  return and(
    dateFrom ? sql`${date} >= ${dateFrom.toISOString()}::timestamptz` : undefined,
    dateTo ? sql`${date} <= ${dateTo.toISOString()}::timestamptz` : undefined,
  );
}

export function memoryLexicalCandidateLanes(vector: SQLWrapper, variants: readonly string[]): MemoryCandidateLane[] {
  const queries = new Set(variants.map(toOrTsQuery));
  const lanes: MemoryCandidateLane[] = [];
  for (const query of queries) {
    if (!query) continue;
    const tsquery = sql`to_tsquery('simple', ${query})`;
    lanes.push({
      match: sql`${vector} @@ ${tsquery}`,
      order: desc(sql`ts_rank(${vector}, ${tsquery})`),
    });
  }
  return lanes;
}

/** The SQL reader limits each lane before final fusion. Retain a candidate only once. */
export async function readMemoryCandidateLanes<Row>(
  lanes: readonly MemoryCandidateLane[],
  read: (lane?: MemoryCandidateLane) => PromiseLike<Row[]>,
  source: (row: Row) => string,
): Promise<Row[]> {
  if (!lanes.length) return read();
  const candidates = new Map<string, Row>();
  // A transaction owns one connection. Execute lanes serially.
  for (const lane of lanes) {
    for (const row of await read(lane)) candidates.set(source(row), row);
  }
  return [...candidates.values()];
}
