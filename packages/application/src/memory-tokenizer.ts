import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';

export const MEMORY_REVIEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RRF_K = 60;
const SAFE_LEXEME = /^[a-z0-9_\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{1,64}$/u;
const IDENTIFIER_RUN = /[A-Za-z0-9]+(?:[_./:-][A-Za-z0-9]+)*/gu;
const CJK_RUN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/gu;
const EDGE_PUNCTUATION = /^[\s，,。！？!?；;：:、"'“”‘’（）()【】[\]《》<>·—\-_]+|[\s，,。！？!?；;：:、"'“”‘’（）()【】[\]《》<>·—\-_]+$/gu;

/**
 * Zero-extension bilingual + code-aware tokenizer.
 * - Preserves full code/error identifiers (e.g. err_pay_timeout, ordercallbackhandler)
 * - Splits camelCase/PascalCase and snake/kebab/path segments (order, callback, handler)
 * - Emits overlapping CJK 2-grams (plus standalone 1-char CJK runs) for PostgreSQL 'simple' FTS
 */
export function tokenizeBilingualSearch(input: string): string[] {
  const normalized = input.normalize('NFKC');
  if (!normalized.trim()) return [];
  const emitted: string[] = [];
  const counts = new Map<string, number>();
  const push = (raw: string) => {
    const token = raw.toLowerCase();
    if (!SAFE_LEXEME.test(token)) return;
    const seen = counts.get(token) ?? 0;
    if (seen >= 4) return;
    counts.set(token, seen + 1);
    emitted.push(token);
  };

  for (const match of normalized.matchAll(IDENTIFIER_RUN)) {
    const raw = match[0];
    const snakeSafe = raw.replace(/[./:-]+/gu, '_');
    if (snakeSafe.length <= 64) push(snakeSafe);
    const camelSplit = raw.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2');
    for (const part of camelSplit.split(/[^A-Za-z0-9]+/u)) {
      if (part.length >= 2 || /^\d+$/u.test(part)) push(part);
    }
  }

  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = match[0];
    if (run.length === 1) {
      push(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index++) {
      push(run.slice(index, index + 2));
    }
  }

  return emitted;
}

export function uniqueQueryTokens(input: string): string[] {
  const normalized = input.normalize('NFKC');
  if (!normalized.trim()) return [];
  const tokens = new Set<string>();

  for (const match of normalized.matchAll(IDENTIFIER_RUN)) {
    const raw = match[0];
    const camelSplit = raw.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2');
    const subparts = camelSplit.split(/[^A-Za-z0-9]+/u).filter(part => part.length >= 2 || /^\d+$/u.test(part));
    if (subparts.length > 1) {
      for (const part of subparts) {
        const lower = part.toLowerCase();
        if (SAFE_LEXEME.test(lower)) tokens.add(lower);
      }
    } else {
      const whole = raw.replace(/[./:-]+/gu, '_').toLowerCase();
      if (SAFE_LEXEME.test(whole)) tokens.add(whole);
    }
  }

  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = match[0];
    if (run.length === 1) {
      if (SAFE_LEXEME.test(run)) tokens.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index++) {
      const bigram = run.slice(index, index + 2);
      if (SAFE_LEXEME.test(bigram)) tokens.add(bigram);
    }
  }

  return [...tokens].slice(0, 48);
}

export function toTsVectorText(input: string): string {
  return tokenizeBilingualSearch(input).join(' ');
}

export function toOrTsQuery(input: string): string | null {
  const tokens = uniqueQueryTokens(input);
  return tokens.length ? tokens.join(' | ') : null;
}

export function weightedSearchTsvectorSql(parts: { a?: string; b?: string; c?: string }): SQL {
  const a = toTsVectorText(parts.a ?? '');
  const b = toTsVectorText(parts.b ?? '');
  const c = toTsVectorText(parts.c ?? '');
  return sql`setweight(to_tsvector('simple', ${a}), 'A') || setweight(to_tsvector('simple', ${b}), 'B') || setweight(to_tsvector('simple', ${c}), 'C')`;
}

export function normalizeMemoryFingerprintText(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(EDGE_PUNCTUATION, '')
    .toLowerCase();
}

export function memoryRevocationHash(input: string): string {
  return createHash('sha256').update(normalizeMemoryFingerprintText(input)).digest('hex');
}

export function isMemoryReviewNeeded(lastVerifiedAt: Date, nowMs = Date.now()): boolean {
  return nowMs - lastVerifiedAt.getTime() > MEMORY_REVIEW_WINDOW_MS;
}

/**
 * Verifies that an extracted quote appears verbatim in the source text
 * (supporting `...` or `…` ellipsis segments, >= 4 normalized chars total).
 */
export function quotedInSource(sourceText: string, quote: string): boolean {
  const cleanSource = sourceText.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const cleanQuote = quote.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!cleanSource || !cleanQuote) return false;
  const segments = cleanQuote.split(/(?:\.\.\.|…)+/u).map(part => part.trim()).filter(Boolean);
  const totalChars = segments.reduce((sum, part) => sum + part.replace(/\s+/gu, '').length, 0);
  if (!segments.length || totalChars < 4) return false;
  let cursor = 0;
  for (const segment of segments) {
    const found = cleanSource.indexOf(segment, cursor);
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  return true;
}

/**
 * Guards against silent script/language drift (e.g. CJK source silently rewritten into English-only summary).
 */
export function writtenLikeSource(sourceText: string, candidateText: string): boolean {
  const src = sourceText.normalize('NFKC');
  const out = candidateText.normalize('NFKC');
  if (!src.trim() || !out.trim()) return false;
  const srcCjk = (src.match(CJK_RUN) ?? []).join('').length;
  const outCjk = (out.match(CJK_RUN) ?? []).join('').length;
  const srcLatin = (src.match(/[A-Za-z]/gu) ?? []).length;
  const outLatin = (out.match(/[A-Za-z]/gu) ?? []).length;
  if (srcCjk >= 4 && srcCjk > srcLatin && outCjk === 0 && outLatin >= 4) return false;
  if (srcLatin >= 8 && srcCjk === 0 && outCjk >= 4 && outLatin === 0) return false;
  return true;
}

export function minimumTokenMatches(tokenCount: number): number {
  if (tokenCount <= 0) return 1;
  if (tokenCount <= 2) return 1;
  if (tokenCount <= 5) return 2;
  return Math.max(2, Math.ceil(tokenCount * 0.3));
}

export function lexicalVariantScore(
  docTokens: ReadonlySet<string>,
  titleTokens: ReadonlySet<string>,
  queryTokens: readonly string[],
): { matched: number; coverage: number; score: number } | null {
  if (!queryTokens.length) return null;
  let matched = 0;
  let titleHits = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      matched++;
      if (titleTokens.has(token)) titleHits++;
    }
  }
  if (matched < minimumTokenMatches(queryTokens.length)) return null;
  const coverage = matched / queryTokens.length;
  const bucket = Math.floor(coverage * 4);
  const score = bucket * 10 + coverage * 4 + titleHits * 1.5 + matched * 0.25;
  return { matched, coverage, score };
}

export interface RankableMemoryCandidate<T> {
  source: string;
  text: string;
  title?: string;
  state: 'discussed' | 'confirmed' | 'preference' | 'documented';
  sourceKind?: 'fragment' | 'project_material' | 'project_document' | 'project_digest';
  literal: boolean;
  externalRef?: string | null;
  createdAt?: Date | null;
  lastVerifiedAt?: Date | null;
  data: T;
}

export interface MemoryRankOptions {
  query: string;
  alternates?: readonly string[];
  engineRefs?: readonly string[];
  dateFrom?: Date;
  dateTo?: Date;
  budgetChars?: number;
  limit?: number;
  nowMs?: number;
}

function stateWeight(candidate: Pick<RankableMemoryCandidate<unknown>, 'state' | 'sourceKind'>): number {
  if (candidate.state === 'confirmed') return 1.25;
  if (candidate.sourceKind === 'project_digest') return 1.08;
  if (candidate.state === 'documented') return 1.1;
  return 1.0;
}

function freshnessWeight(candidate: Pick<RankableMemoryCandidate<unknown>, 'state' | 'lastVerifiedAt'>, nowMs: number): number {
  if (candidate.state !== 'discussed' && candidate.state !== 'preference') return 1.0;
  if (!candidate.lastVerifiedAt) return 1.0;
  return isMemoryReviewNeeded(candidate.lastVerifiedAt, nowMs) ? 0.8 : 1.0;
}

/**
 * Four-channel zero-vector RRF fusion ranker:
 * 1. Exact literal / source-code match priority
 * 2. Primary query bilingual/code FTS coverage & title boost
 * 3. Agent-supplied `alternates` multi-query RRF (k = 60) + optional external `engineRefs`
 * 4. Authority multiplier + 30-day freshness decay + temporal bucket spread + progressive whole-item budget trimming
 */
export function rankMemoryCandidates<T extends { text: string }>(
  candidates: readonly RankableMemoryCandidate<T>[],
  options: MemoryRankOptions,
): Array<RankableMemoryCandidate<T> & { fts: boolean; score: number }> {
  const nowMs = options.nowMs ?? Date.now();
  const refs = options.engineRefs ?? [];
  const refRank = new Map<string, number>();
  refs.forEach((ref, index) => {
    if (!refRank.has(ref)) refRank.set(ref, index + 1);
  });

  const filtered = candidates.filter(candidate => {
    if (!candidate.createdAt) return true;
    const ts = candidate.createdAt.getTime();
    if (options.dateFrom && ts < options.dateFrom.getTime()) return false;
    if (options.dateTo && ts > options.dateTo.getTime()) return false;
    return true;
  });

  const docTokenMap = new Map<string, { all: Set<string>; title: Set<string> }>();
  for (const item of filtered) {
    const titleSet = new Set(uniqueQueryTokens(`${item.source} ${item.title ?? ''}`));
    const bodySet = new Set(uniqueQueryTokens(item.text));
    for (const token of titleSet) bodySet.add(token);
    docTokenMap.set(item.source, { all: bodySet, title: titleSet });
  }

  const variants = [
    { tokens: uniqueQueryTokens(options.query), weight: 1.2 },
    ...(options.alternates ?? []).slice(0, 4).map(alt => ({ tokens: uniqueQueryTokens(alt), weight: 1.0 })),
  ].filter(variant => variant.tokens.length > 0);

  const rrfScores = new Map<string, number>();
  const ftsMatched = new Set<string>();

  for (const variant of variants) {
    const scored: Array<{ source: string; score: number }> = [];
    for (const item of filtered) {
      const doc = docTokenMap.get(item.source);
      if (!doc) continue;
      const match = lexicalVariantScore(doc.all, doc.title, variant.tokens);
      if (match) scored.push({ source: item.source, score: match.score });
    }
    scored.sort((a, b) => b.score - a.score);
    scored.slice(0, 30).forEach((entry, index) => {
      ftsMatched.add(entry.source);
      rrfScores.set(entry.source, (rrfScores.get(entry.source) ?? 0) + variant.weight / (RRF_K + index + 1));
    });
  }

  const eligible = filtered.filter(item => {
    const engineHit = (item.externalRef && refRank.has(item.externalRef)) || refRank.has(item.source);
    return item.literal || ftsMatched.has(item.source) || Boolean(engineHit);
  });

  // 4-bucket temporal coverage bonus when explicit date window or multiple timestamps exist
  const temporalBonus = new Map<string, number>();
  const dated = eligible.flatMap(item => (item.createdAt ? [{ source: item.source, time: item.createdAt.getTime() }] : []));
  if ((options.dateFrom || options.dateTo) && dated.length >= 4) {
    const times = dated.map(item => item.time);
    const minT = options.dateFrom?.getTime() ?? Math.min(...times);
    const maxT = options.dateTo?.getTime() ?? Math.max(...times);
    const span = Math.max(1, maxT - minT);
    const seenBuckets = new Set<number>();
    for (const item of dated) {
      const bucket = Math.min(3, Math.floor(((item.time - minT) / span) * 4));
      if (!seenBuckets.has(bucket)) {
        seenBuckets.add(bucket);
        temporalBonus.set(item.source, 0.004);
      }
    }
  }

  const ranked = eligible.map(item => {
    const lexicalRrf = rrfScores.get(item.source) ?? 0;
    const extRank = (item.externalRef ? refRank.get(item.externalRef) : undefined) ?? refRank.get(item.source);
    const engineRrf = extRank !== undefined ? 1.0 / (RRF_K + extRank) : 0;
    const baseRrf = lexicalRrf + engineRrf + (temporalBonus.get(item.source) ?? 0) + (item.literal ? 1.0 : 0);
    const score = baseRrf * stateWeight(item) * freshnessWeight(item, nowMs);
    return { ...item, fts: ftsMatched.has(item.source), score, extRank: extRank ?? Number.MAX_SAFE_INTEGER };
  });

  ranked.sort((a, b) => {
    if (a.literal !== b.literal) return Number(b.literal) - Number(a.literal);
    if (!a.literal && a.fts !== b.fts && (a.extRank === Number.MAX_SAFE_INTEGER || b.extRank === Number.MAX_SAFE_INTEGER)) {
      // Preserve explicit engine rank order when neither matched FTS, otherwise prefer higher fused score
    }
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    if (a.extRank !== b.extRank) return a.extRank - b.extRank;
    return 0;
  });

  const cap = options.limit ?? 30;
  const top = ranked.slice(0, cap);
  if (options.budgetChars === undefined) return top;

  let remaining = options.budgetChars;
  const budgeted: typeof top = [];
  for (const entry of top) {
    const cost = entry.data.text.length;
    if (budgeted.length > 0 && cost > remaining) continue;
    if (budgeted.length === 0 && cost > remaining) {
      budgeted.push(entry);
      break;
    }
    budgeted.push(entry);
    remaining -= cost;
    if (remaining <= 0) break;
  }
  return budgeted;
}
