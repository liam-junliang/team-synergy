import type { ExtractedWikiReference, ProjectMaterialSourceKind } from '@team-synergy/contracts';

const MAX_EXTRACTED_LINKS = 100;
const MAX_EXTRACTED_JSON_BYTES = 56_000;
const MAX_ANCHOR_CHARS = 120;
const MAX_EXCERPT_CHARS = 160;
const PUBLIC_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{20}$/u;
const SOURCE_KINDS = new Set<ProjectMaterialSourceKind>(['project', 'requirement', 'architecture', 'testing']);

function trimBounded(value: string, maxChars: number): string {
  const clean = value.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  return cut.replace(/[\uD800-\uDBFF]$/u, '');
}

function parseWikiInner(rawInner: string): {
  targetKind: 'path' | 'code' | 'title';
  materialSourceKind?: ProjectMaterialSourceKind;
  target: string;
  anchor?: string;
} | null {
  // Strip optional alias [[target|alias]]
  const withoutAlias = rawInner.split('|', 1)[0]?.trim() ?? '';
  if (!withoutAlias) return null;
  const hashIndex = withoutAlias.indexOf('#');
  const rawTarget = (hashIndex >= 0 ? withoutAlias.slice(0, hashIndex) : withoutAlias).trim();
  const rawAnchor = hashIndex >= 0 ? withoutAlias.slice(hashIndex + 1).trim() : '';
  if (!rawTarget || rawTarget.length > 256) return null;
  const anchor = rawAnchor ? trimBounded(rawAnchor, MAX_ANCHOR_CHARS) : undefined;

  const pathMatch = /^(project|requirement|architecture|testing)\/([0-9A-HJKMNP-TV-Z]{20})(?:\.md)?$/iu.exec(rawTarget);
  if (pathMatch && pathMatch[1] && pathMatch[2]) {
    const kind = pathMatch[1].toLowerCase() as ProjectMaterialSourceKind;
    if (SOURCE_KINDS.has(kind)) {
      return { targetKind: 'path', materialSourceKind: kind, target: pathMatch[2].toUpperCase(), ...(anchor ? { anchor } : {}) };
    }
  }
  const upper = rawTarget.toUpperCase();
  if (PUBLIC_CODE_RE.test(upper)) {
    return { targetKind: 'code', target: upper, ...(anchor ? { anchor } : {}) };
  }
  return { targetKind: 'title', target: trimBounded(rawTarget, 256), ...(anchor ? { anchor } : {}) };
}

function parseInternalRoute(rawUrl: string): {
  materialSourceKind: ProjectMaterialSourceKind;
  routeProjectCode: string;
  target: string;
  anchor?: string;
} | null {
  // Reject external / protocol-relative URLs disguised as internal routes (e.g. https://evil.com/projects/... or //evil.com/projects/...)
  if (!rawUrl.startsWith('/projects/') || rawUrl.startsWith('//')) return null;

  const hashIndex = rawUrl.indexOf('#');
  const urlWithoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const rawAnchor = hashIndex >= 0 ? rawUrl.slice(hashIndex + 1).trim() : '';
  const anchor = rawAnchor ? trimBounded(decodeSafe(rawAnchor), MAX_ANCHOR_CHARS) : undefined;

  const qIndex = urlWithoutHash.indexOf('?');
  if (qIndex < 0) return null;
  const pathname = urlWithoutHash.slice(0, qIndex);
  const query = urlWithoutHash.slice(qIndex + 1);
  const params = new URLSearchParams(query);

  const projectMatch = /^\/projects\/([0-9A-HJKMNP-TV-Z]{20})\/(documents|requirements|overview|testing)\/?$/iu.exec(pathname);
  if (!projectMatch || !projectMatch[1] || !projectMatch[2]) return null;
  const routeProjectCode = projectMatch[1].toUpperCase();
  const section = projectMatch[2].toLowerCase();

  if (section === 'documents') {
    const code = params.get('document')?.trim().toUpperCase();
    if (code && PUBLIC_CODE_RE.test(code)) return { materialSourceKind: 'project', routeProjectCode, target: code, ...(anchor ? { anchor } : {}) };
  }
  if (section === 'requirements') {
    const code = params.get('document')?.trim().toUpperCase();
    if (code && PUBLIC_CODE_RE.test(code)) return { materialSourceKind: 'requirement', routeProjectCode, target: code, ...(anchor ? { anchor } : {}) };
  }
  if (section === 'overview' && params.get('tab') === 'architecture') {
    const code = params.get('document')?.trim().toUpperCase();
    if (code && PUBLIC_CODE_RE.test(code)) return { materialSourceKind: 'architecture', routeProjectCode, target: code, ...(anchor ? { anchor } : {}) };
  }
  if (section === 'testing' && params.get('tab') === 'assets') {
    const code = params.get('item')?.trim().toUpperCase();
    if (code && PUBLIC_CODE_RE.test(code)) return { materialSourceKind: 'testing', routeProjectCode, target: code, ...(anchor ? { anchor } : {}) };
  }
  return null;
}

function decodeSafe(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export interface ExtractedWikiReferencesResult {
  refs: ExtractedWikiReference[];
  truncated: boolean;
}

function fitReferenceBudget(ref: ExtractedWikiReference, remainingBytes: number): { fitted: ExtractedWikiReference; bytes: number } | null {
  const estimate = (item: ExtractedWikiReference) => Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
  let bytes = estimate(ref);
  if (bytes <= remainingBytes) return { fitted: ref, bytes };

  // Shrink excerpt first so long Chinese lines still preserve link identity + anchor + line number.
  for (const maxExcerpt of [64, 24, 0]) {
    const shrunk: ExtractedWikiReference = { ...ref, excerpt: maxExcerpt ? trimBounded(ref.excerpt, maxExcerpt) : '' };
    bytes = estimate(shrunk);
    if (bytes <= remainingBytes) return { fitted: shrunk, bytes };
  }
  return null;
}

/**
 * Deterministic Markdown Wiki link & platform reference extractor.
 * Zero LLM / zero vectorization; skips fenced code blocks and bounds both link count
 * and UTF-8 JSON byte length to stay strictly under PostgreSQL's 64 KiB cache constraint.
 */
export function extractMaterialWikiReferencesDetailed(content: string): ExtractedWikiReferencesResult {
  if (!content) return { refs: [], truncated: false };
  const results: ExtractedWikiReference[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/u);
  let fenceMarker: string | null = null;
  let usedBytes = 2; // '[]'
  let truncated = false;

  const pushRef = (ref: ExtractedWikiReference) => {
    const dedupeKey = `${ref.targetKind}:${ref.materialSourceKind ?? ''}:${ref.routeProjectCode ?? ''}:${ref.target.toLowerCase()}:${(ref.anchor ?? '').toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    if (results.length >= MAX_EXTRACTED_LINKS) {
      truncated = true;
      return;
    }
    const remaining = MAX_EXTRACTED_JSON_BYTES - usedBytes;
    const fitted = fitReferenceBudget(ref, remaining);
    if (!fitted) {
      truncated = true;
      return;
    }
    seen.add(dedupeKey);
    results.push(fitted.fitted);
    usedBytes += fitted.bytes;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trimStart();
    const fence = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fence && fence[1]) {
      if (fenceMarker === null) fenceMarker = fence[1][0] ?? '`';
      else if (trimmed.startsWith(fenceMarker.repeat(3))) fenceMarker = null;
      continue;
    }
    if (fenceMarker !== null) continue;

    const lineNumber = i + 1;
    const excerpt = trimBounded(rawLine, MAX_EXCERPT_CHARS);

    // 1. [[Wiki]] double-bracket links
    for (const match of rawLine.matchAll(/\[\[([^[\]\r\n]{1,300})\]\]/gu)) {
      const parsed = match[1] ? parseWikiInner(match[1]) : null;
      if (parsed) pushRef({ ...parsed, line: lineNumber, excerpt });
    }

    // 2. [source: <20-char-code>] explicit citations
    for (const match of rawLine.matchAll(/\[source:\s*([0-9A-HJKMNP-TV-Z]{20})\]/giu)) {
      const code = match[1]?.toUpperCase();
      if (code && PUBLIC_CODE_RE.test(code)) {
        pushRef({ targetKind: 'code', target: code, line: lineNumber, excerpt });
      }
    }

    // 3. Relative internal platform links in Markdown (/projects/...)
    for (const match of rawLine.matchAll(/\(\s*(\/projects\/[^\s)]+)\s*\)/gu)) {
      const route = match[1] ? parseInternalRoute(match[1]) : null;
      if (route) {
        pushRef({ targetKind: 'route', materialSourceKind: route.materialSourceKind, routeProjectCode: route.routeProjectCode, target: route.target, ...(route.anchor ? { anchor: route.anchor } : {}), line: lineNumber, excerpt });
      }
    }
  }

  return { refs: results, truncated };
}

export function extractMaterialWikiReferences(content: string): ExtractedWikiReference[] {
  return extractMaterialWikiReferencesDetailed(content).refs;
}
