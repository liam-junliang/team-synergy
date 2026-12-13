import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';
import type { AccessDb } from './project-access.js';
import type { ProjectMaterialMetadata, ProjectMaterialSourceKind } from '@team-synergy/contracts';
import { loadProjectMaterialCatalog, type ProjectMaterialBodyLocator, type ProjectMaterialCandidate } from './project-material-catalog.js';

export const MATERIAL_BODY_LIMIT = 8 * 1024 * 1024;
type Selector = { sourceKind?: ProjectMaterialSourceKind; objectCode?: string; sourceCitation?: string; revision?: number };
export const materialHash = (text: string) => createHash('sha256').update(text).digest('hex');

const p = schema.projectDocuments, pr = schema.projectDocumentRevisions;
const q = schema.requirementDocuments, qr = schema.requirementDocumentRevisions;
const a = schema.architectureDocuments, ar = schema.architectureDocumentRevisions;
const t = schema.testAssets, tr = schema.testAssetRevisions;
const markdown = sql<string>`'text/markdown'`;
const file = sql<boolean>`${tr.content_json}::jsonb ->> 'storage_kind' = 'file'`;
const definitions = {
  project: { document: p, revision: pr, current: p.revision, active: eq(p.status, 'active'),
    title: pr.title, summary: pr.summary, body: pr.content, bytes: sql<number>`octet_length(${pr.content})`,
    binary: sql<boolean>`false`, contentType: markdown },
  requirement: { document: q, revision: qr, current: q.current_revision, active: eq(q.state, 'active'),
    title: qr.title, summary: qr.summary, body: qr.content, bytes: sql<number>`octet_length(${qr.content})`,
    binary: sql<boolean>`false`, contentType: markdown },
  architecture: { document: a, revision: ar, current: a.current_revision, active: undefined,
    title: ar.title, summary: ar.summary,
    body: sql<string>`concat(${ar.source_content}, case when ${ar.notes_markdown} = '' then '' else E'\n\n' || ${ar.notes_markdown} end)`,
    bytes: sql<number>`octet_length(${ar.source_content}) + octet_length(${ar.notes_markdown}) + 2`,
    binary: sql<boolean>`${ar.content_kind} = 'image'`,
    contentType: sql<string>`case when ${ar.content_kind} = 'image' then 'binary' when ${ar.content_kind} = 'drawio' then 'application/xml' else 'text/markdown' end` },
  testing: { document: t, revision: tr, current: t.current_revision, active: undefined,
    title: sql<string>`coalesce(${tr.content_json}::jsonb ->> 'title', ${t.title})`,
    summary: sql<string>`coalesce(${tr.content_json}::jsonb ->> 'summary', ${t.summary})`,
    body: sql<string>`concat(coalesce(${tr.content_json}::jsonb ->> 'content', ''),
      case when ${tr.content_json}::jsonb ->> 'url' is null then '' else E'\n\nURL: ' || (${tr.content_json}::jsonb ->> 'url') end,
      case when ${tr.content_json}::jsonb -> 'git' is null or ${tr.content_json}::jsonb -> 'git' = 'null'::jsonb then '' else E'\n\nGit: ' || (${tr.content_json}::jsonb -> 'git')::text end)`,
    bytes: sql<number>`octet_length(${tr.content_json})`, binary: file,
    contentType: sql<string>`case when ${file} then 'binary' else 'text/markdown' end` },
};

// A citation must be unique even among archived or historical revisions in other source tables.
async function findMaterialSources(db: AccessDb, projectId: bigint, codes: string[]) {
  const matches = new Map<string, { objectCode: string; revision: number; sourceKind: ProjectMaterialSourceKind; bytes: number } | null>();
  for (const sourceKind of Object.keys(definitions) as ProjectMaterialSourceKind[]) {
    const { document, revision, bytes } = definitions[sourceKind];
    const rows = await db.select({ code: revision.code, objectCode: document.code, revision: revision.revision, bytes }).from(document)
      .innerJoin(revision, eq(revision.document_id, document.id)).where(and(eq(document.project_id, projectId), inArray(revision.code, codes)));
    for (const { code, ...row } of rows) matches.set(code, matches.has(code) ? null : { ...row, sourceKind });
  }
  return matches;
}

export async function findMaterialSource(db: AccessDb, projectId: bigint, sourceCitation: string) {
  const match = (await findMaterialSources(db, projectId, [sourceCitation])).get(sourceCitation);
  if (!match) throw new DomainError('material_not_found', '资料版本不存在或不属于当前项目');
  return { objectCode: match.objectCode, revision: match.revision, sourceKind: match.sourceKind };
}

/** Reads only textual fields. Binary attachment/image bytes are never selected. */
async function readBodyRows(db: AccessDb, projectId: bigint, kind: ProjectMaterialSourceKind,
  target: { objectCode: string; revision: number } | { currentCodes: string[] }, maxChars: number) {
  const { document, revision, current, active, title, summary, body, binary, contentType } = definitions[kind];
  const filter = 'currentCodes' in target
    ? and(inArray(revision.code, target.currentCodes), eq(revision.revision, current), active)
    : and(eq(document.code, target.objectCode), eq(revision.revision, target.revision));
  return db.select({ code: revision.code, objectCode: document.code, revision: revision.revision, title, summary,
    body: sql<string | null>`case when ${binary} then null else substring(${body} from 1 for ${maxChars + 1}) end`,
    binary, totalChars: sql<number>`case when ${binary} then 0 else char_length(${body}) end`, contentType }).from(document)
    .innerJoin(revision, eq(revision.document_id, document.id)).where(and(eq(document.project_id, projectId), filter));
}

export async function loadProjectMaterialBody(db: AccessDb, projectId: bigint, selector: Selector, maxChars = MATERIAL_BODY_LIMIT) {
  const resolved = selector.sourceCitation ? await findMaterialSource(db, projectId, selector.sourceCitation) : selector;
  if (!resolved.sourceKind || !resolved.objectCode) throw new DomainError('material_invalid', '请提供明确资料来源');
  const catalog = await loadProjectMaterialCatalog(db, projectId, resolved, { includeExecutionEvidence: true });
  const metadata = catalog.items.find(row => row.sourceKind === resolved.sourceKind && row.objectCode === resolved.objectCode);
  if (!metadata) throw new DomainError('material_not_found', '资料不存在或当前修订不完整');
  const [row] = await readBodyRows(db, projectId, resolved.sourceKind,
    { objectCode: resolved.objectCode, revision: resolved.revision ?? metadata.revision }, maxChars);
  if (!row) throw new DomainError('material_not_found', '资料修订不存在');
  return materialBody(metadata, row, maxChars);
}

function materialBody(metadata: ProjectMaterialMetadata, row: Awaited<ReturnType<typeof readBodyRows>>[number], maxChars: number) {
  const current = metadata.revisionCode === row.code;
  const title = row.title ?? (current ? metadata.title : metadata.objectCode);
  const resultMetadata: ProjectMaterialMetadata = { ...metadata, source: row.code,
    title: title.slice(0, 256).replace(/[\uD800-\uDBFF]$/u, ''), titleTruncated: row.title === null && current ? metadata.titleTruncated : title.length > 256,
    ...(row.title === null && !current ? { historicalTitleUnknown: true } : {}),
    summary: (row.summary || metadata.summary).slice(0, 600).replace(/[\uD800-\uDBFF]$/u, ''),
    revision: row.revision, revisionCode: row.code, sourceCitation: row.code, textSearchable: !row.binary,
    contentType: row.contentType };
  return { metadata: resultMetadata, body: row.body, totalChars: row.totalChars, current,
    oversize: row.body !== null && row.body.length > maxChars };
}

export type AuthorizedMaterial = Pick<ProjectMaterialBodyLocator, 'sourceKind' | 'objectCode' | 'revision' | 'revisionCode'> & { metadataHash?: string };

/** Called only with one authorized memory page. Legacy project document cards predate metadata hashes. */
export async function* loadCurrentProjectMaterialBodies(db: AccessDb, projectId: bigint, sources: readonly AuthorizedMaterial[]) {
  if (!sources.length) return;
  const allowed = new Map(sources.map(source => [source.revisionCode, source]));
  const revisionCodes = [...allowed.keys()];
  const matches = await findMaterialSources(db, projectId, revisionCodes);
  const kinds = new Set(sources.map(source => source.sourceKind));
  const only = kinds.size === 1 ? { sourceKind: sources[0]?.sourceKind } : undefined;
  const catalog = await loadProjectMaterialCatalog(db, projectId, only, { revisionCodes });
  for (const kind of kinds) {
    const current = new Map<string, ProjectMaterialMetadata>();
    const batches: string[][] = [];
    let bytes = 0;
    for (const item of catalog.items) {
      if (item.sourceKind !== kind || item.status !== 'active' || !item.textSearchable) continue;
      const match = matches.get(item.revisionCode), source = allowed.get(item.revisionCode);
      if (!match || match.sourceKind !== kind || match.objectCode !== item.objectCode || match.revision !== item.revision ||
          !source || source.sourceKind !== kind || source.objectCode !== item.objectCode || source.revision !== item.revision ||
          (source.metadataHash !== undefined && source.metadataHash !== item.metadataHash)) continue;
      current.set(item.revisionCode, item);
      // Size the page using stored UTF-8 bytes. Oversize rows are read alone with the usual character cap.
      let batch = batches.at(-1);
      if (!batch || bytes + match.bytes > MATERIAL_BODY_LIMIT) {
        batch = [];
        batches.push(batch);
        bytes = 0;
      }
      batch.push(item.revisionCode);
      bytes += match.bytes;
    }
    for (const currentCodes of batches) {
      const rows = await readBodyRows(db, projectId, kind, { currentCodes }, MATERIAL_BODY_LIMIT);
      for (const row of rows) {
        const metadata = current.get(row.code);
        if (metadata && row.objectCode === metadata.objectCode && row.revision === metadata.revision && row.body !== null) {
          yield materialBody(metadata, row, MATERIAL_BODY_LIMIT);
        }
      }
    }
  }
}

export async function readCurrentProjectMaterialCandidate(db: AccessDb, locator: ProjectMaterialBodyLocator) {
  const [project] = await db.select({ status: schema.projects.status }).from(schema.projects).where(eq(schema.projects.id, locator.projectId)).limit(1);
  const catalog = await loadProjectMaterialCatalog(db, locator.projectId, locator);
  const current = catalog.items.find(row => row.sourceKind === locator.sourceKind && row.objectCode === locator.objectCode);
  if (!project || project.status !== 'active' || !current || current.status !== 'active' || current.revisionCode !== locator.revisionCode ||
      current.revision !== locator.revision || current.metadataHash !== locator.metadataHash) {
    throw new DomainError('material_source_stale', '资料来源已变化，请重新读取索引候选');
  }
  const result = await loadProjectMaterialBody(db, locator.projectId, locator);
  if (result.oversize) throw new DomainError('material_body_limit', '资料正文超过读取上限');
  const latest = await resolveCurrentProjectMaterialSource(db, { projectId: locator.projectId, sourceCitation: locator.revisionCode });
  if (!latest || latest.metadataHash !== locator.metadataHash) throw new DomainError('material_source_stale', '资料来源已变化，请重新读取索引候选');
  return { ...result, sha256: result.body === null ? null : materialHash(result.body) };
}

/** Current citation fence for workers/authorized memory resolution; historical read is a separate API. */
export async function resolveCurrentProjectMaterialSource(db: AccessDb, input: { projectId: bigint; sourceCitation: string }): Promise<ProjectMaterialCandidate | null> {
  const [project] = await db.select({ status: schema.projects.status }).from(schema.projects).where(eq(schema.projects.id, input.projectId)).limit(1);
  if (!project || project.status !== 'active') return null;
  let selector;
  try { selector = await findMaterialSource(db, input.projectId, input.sourceCitation); }
  catch (error) { if (error instanceof DomainError && error.code === 'material_not_found') return null; throw error; }
  const catalog = await loadProjectMaterialCatalog(db, input.projectId, selector);
  const row = catalog.items.find(item => item.sourceKind === selector.sourceKind && item.objectCode === selector.objectCode &&
    item.status === 'active' && item.sourceCitation === input.sourceCitation);
  return row ? { ...row, bodyLocator: { projectId: input.projectId, sourceKind: row.sourceKind, objectCode: row.objectCode,
    revision: row.revision, revisionCode: row.revisionCode, metadataHash: row.metadataHash } } : null;
}
