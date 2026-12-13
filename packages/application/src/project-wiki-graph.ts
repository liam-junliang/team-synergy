import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  CreateProjectWikiLinkInput,
  DOCUMENT_LIBRARY_TEST_PURPOSES,
  ProjectMaterialSourceKind,
  ProjectWikiGraphQueryInput,
  ProjectWikiNodeSourceInput,
  PublicCodeSchema,
  UpdateProjectWikiLinkInput,
  wikiNodeKeyForEndpoint,
  type ExtractedWikiReference,
  type ManualWikiLinkEndpointKind,
  type ManualWikiLinkRelationType,
  type PersonalExperienceProjectRef,
  type PersonalWikiEdge,
  type PersonalWikiGraphView,
  type PersonalWikiNode,
  type ProjectWikiEdge,
  type ProjectWikiEdgeReference,
  type ProjectWikiGraphQueryNeighbor,
  type ProjectWikiGraphQueryView,
  type ProjectWikiGraphView,
  type ProjectWikiLinkView,
  type ProjectWikiNode,
  type ProjectWikiNodeSourceView,
  type ProjectWikiRelationType,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { lockAggregate, lockScope } from './aggregate-lock.js';
import { createMemoryExperienceUseCases, personalGraphEvidence, projectGraphExperiences } from './memory-experiences.js';
import { readCurrentSharedMemory } from './memory-fragment-sources.js';
import { memoryReadSnapshot } from './memory-read-snapshot.js';
import { personalProjectDisplay } from './personal-memory-use-cases.js';
import { createMemorySliceUseCases } from './memory-slice-use-cases.js';
import { isMemoryReviewNeeded } from './memory-tokenizer.js';
import { assertProjectAccess, projectCapabilities, visibleProjectIds, type AccessDb } from './project-access.js';
import { projectDigestMemoryEvidence } from './project-memory-digest.js';
import { extractMaterialWikiReferencesDetailed } from './project-wiki-extraction.js';
import { codeCondition, createPublicCode } from './public-code.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Actor = { principalCode: string; projectCode: string };

const MAX_MATERIALS_PER_KIND = 500;
const MAX_EXPERIENCES_LIST_LIMIT = 100;
const MAX_HISTORICAL_REVISIONS = 200;
const MAX_CACHE_JSON_BYTES = 60_000;
const MAX_EDGE_REFERENCES = 20;
const MAX_EXTRACT_BODY_CHARS = 500_000;
const EXTRACTION_BATCH_SIZE = 16; // At most 8 million characters in one text batch.
const MAX_PERSONAL_ITEMS = 200;
const MAX_READBACK_CHARS = 8_000;

const {
  projects,
  users,
  projectDocumentFolders: folders,
  projectDocuments: projectDocs,
  projectDocumentRevisions: projectDocRevs,
  projectModules: modules,
  requirementDocuments: reqDocs,
  requirementDocumentRevisions: reqDocRevs,
  architectureDocuments: archDocs,
  architectureDocumentRevisions: archDocRevs,
  testAssets,
  testAssetRevisions: testAssetRevs,
  requirementTopicDocuments: topicDocs,
  memoryFragments: fragments,
  memoryCaptureReceipts: receipts,
  memoryExperiences: experiences,
  memoryExperienceRevisions: expRevs,
  projectMaterialWikiExtractions: extractions,
  projectWikiLinks: wikiLinks,
} = schema;

function plainText(value: string | null | undefined, maxChars: number): string {
  const clean = (value ?? '').replace(/<[^>]{0,500}>/gu, ' ').replace(/[#*_`>]/gu, '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, '');
}

function normalizeTitle(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function parseKeywords(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 16);
  } catch {
    return [];
  }
}

function materialNodeKind(sourceKind: ProjectMaterialSourceKind): ManualWikiLinkEndpointKind {
  switch (sourceKind) {
    case 'project': return 'material_project';
    case 'requirement': return 'material_requirement';
    case 'architecture': return 'material_architecture';
    case 'testing': return 'material_testing';
  }
}

async function authorize(tx: AccessDb, actor: Actor, capability: 'read' | 'write') {
  const projectKey = actor.projectCode.trim();
  const principalKey = actor.principalCode.trim();
  if (!projectKey || !principalKey) throw new DomainError('project_forbidden', '缺少项目或账号');
  const [identity] = await tx.select({ id: projects.id }).from(projects).where(codeCondition(projects, projectKey)).limit(1);
  if (!identity) throw new DomainError('project_forbidden', '无权访问项目');
  await lockAggregate(tx, 'project', identity.id, capability === 'read');
  const [principal] = await tx.select({ id: users.id, code: users.code }).from(users)
    .where(and(codeCondition(users, principalKey), eq(users.status, 'active'), eq(users.pending_deletion, false), isNull(users.deleted_at)))
    .limit(1).for('share');
  if (!principal) throw new DomainError('memory_forbidden', '当前账号无权读取记忆图谱');
  const [project] = await tx.select({
    id: projects.id,
    code: projects.code,
    name: projects.name,
    status: projects.status,
    experienceRecallEnabled: projects.experience_recall_enabled,
  })
    .from(projects).where(eq(projects.id, identity.id)).limit(1);
  if (!project) throw new DomainError('project_forbidden', '无权访问项目');
  const access = await assertProjectAccess(tx, project.id, principal.id, capability);
  const canWrite = project.status === 'active' && projectCapabilities(access.role).write;
  return { project, principal, access, canWrite };
}

interface ActiveMaterialRecord {
  sourceKind: ProjectMaterialSourceKind;
  documentId: bigint;
  objectCode: string;
  title: string;
  summary: string;
  revision: number;
  revisionCode: string;
  updatedAt: string;
  folderCode?: string;
  moduleCode?: string;
  contentKind?: string;
  purpose?: string;
  keywords?: string[];
}

const materialBodies = {
  project: { document: projectDocs, table: projectDocRevs, text: projectDocRevs.content },
  requirement: { document: reqDocs, table: reqDocRevs, text: reqDocRevs.content },
  architecture: { document: archDocs, table: archDocRevs, text: archDocRevs.notes_markdown },
  testing: { document: testAssets, table: testAssetRevs, text: sql<string>`coalesce(${testAssetRevs.content_json}::jsonb ->> 'content', '')` },
};

// Keep the graph and direct readback on the same current-revision joins and visibility window.
// These query builders are lazy. Reading a single node executes only its own kind.
function activeMaterialWindows(tx: AccessDb, projectId: bigint, limit: number) {
  return {
    project: tx.select({
      documentId: projectDocs.id,
      objectCode: sql<string>`${projectDocs.code}`.as('object_code'),
      title: projectDocs.title,
      summary: projectDocs.summary,
      excerpt: sql<string>`substring(${projectDocRevs.content} from 1 for 600)`,
      revision: projectDocs.revision,
      revisionCode: sql<string>`${projectDocRevs.code}`.as('revision_code'),
      updatedAt: projectDocs.updated_at,
      folderCode: folders.code,
    }).from(projectDocs)
      .innerJoin(projectDocRevs, and(eq(projectDocRevs.document_id, projectDocs.id), eq(projectDocRevs.revision, projectDocs.revision)))
      .leftJoin(folders, and(eq(folders.id, projectDocs.folder_id), eq(folders.status, 'active')))
      .where(and(eq(projectDocs.project_id, projectId), eq(projectDocs.status, 'active')))
      .orderBy(asc(projectDocs.code)).limit(limit),

    requirement: tx.select({
      documentId: reqDocs.id,
      objectCode: sql<string>`${reqDocs.code}`.as('object_code'),
      title: reqDocs.title,
      summary: reqDocRevs.summary,
      excerpt: sql<string>`substring(${reqDocRevs.content} from 1 for 600)`,
      keywords: reqDocRevs.keywords,
      revision: reqDocs.current_revision,
      revisionCode: sql<string>`${reqDocRevs.code}`.as('revision_code'),
      updatedAt: reqDocs.updated_at,
      moduleCode: modules.code,
    }).from(reqDocs)
      .innerJoin(reqDocRevs, and(eq(reqDocRevs.document_id, reqDocs.id), eq(reqDocRevs.revision, reqDocs.current_revision)))
      .leftJoin(modules, and(eq(modules.id, reqDocs.module_id), eq(modules.status, 'active')))
      .where(and(eq(reqDocs.project_id, projectId), eq(reqDocs.state, 'active')))
      .orderBy(asc(reqDocs.code)).limit(limit),

    architecture: tx.select({
      documentId: archDocs.id,
      objectCode: sql<string>`${archDocs.code}`.as('object_code'),
      title: archDocs.title,
      summary: archDocs.summary,
      excerpt: sql<string>`substring(${archDocRevs.notes_markdown} from 1 for 600)`,
      contentKind: archDocRevs.content_kind,
      revision: archDocs.current_revision,
      revisionCode: sql<string>`${archDocRevs.code}`.as('revision_code'),
      updatedAt: archDocs.updated_at,
    }).from(archDocs)
      .innerJoin(archDocRevs, and(eq(archDocRevs.document_id, archDocs.id), eq(archDocRevs.revision, archDocs.current_revision)))
      .where(eq(archDocs.project_id, projectId))
      .orderBy(asc(archDocs.code)).limit(limit),

    testing: tx.select({
      documentId: testAssets.id,
      objectCode: sql<string>`${testAssets.code}`.as('object_code'),
      title: testAssets.title,
      summary: testAssets.summary,
      excerpt: sql<string>`substring(${materialBodies.testing.text} from 1 for 600)`,
      purpose: sql<string>`coalesce(${testAssetRevs.content_json}::jsonb ->> 'purpose', '')`,
      revision: testAssets.current_revision,
      revisionCode: sql<string>`${testAssetRevs.code}`.as('revision_code'),
      updatedAt: testAssets.updated_at,
    }).from(testAssets)
      .innerJoin(testAssetRevs, and(eq(testAssetRevs.document_id, testAssets.id), eq(testAssetRevs.revision, testAssets.current_revision)))
      .where(and(
        eq(testAssets.project_id, projectId),
        inArray(sql<string>`${testAssetRevs.content_json}::jsonb ->> 'purpose'`, [...DOCUMENT_LIBRARY_TEST_PURPOSES]),
      ))
      .orderBy(asc(testAssets.code)).limit(limit),
  };
}

async function loadActiveMaterials(tx: AccessDb, projectId: bigint, previous?: { items: ActiveMaterialRecord[]; fixedTruncated: boolean }) {
  const windows = activeMaterialWindows(tx, projectId, MAX_MATERIALS_PER_KIND + 1);
  // The project lock and migration 0046 keep these two windows stable across a cache wait.
  const projectRows = previous ? [] : await windows.project;
  const reqRows = previous ? [] : await windows.requirement;
  const archRows = await windows.architecture;
  const testRows = await windows.testing;

  const fixedTruncated = previous?.fixedTruncated ?? [projectRows, reqRows].some(rows => rows.length > MAX_MATERIALS_PER_KIND);
  const truncated = fixedTruncated || [archRows, testRows].some(rows => rows.length > MAX_MATERIALS_PER_KIND);
  const items = previous?.items.filter(item => item.sourceKind === 'project' || item.sourceKind === 'requirement') ?? [];
  for (const row of projectRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'project', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.folderCode ? { folderCode: row.folderCode } : {}),
    });
  }
  for (const row of reqRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'requirement', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.moduleCode ? { moduleCode: row.moduleCode } : {}), keywords: parseKeywords(row.keywords),
    });
  }
  for (const row of archRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'architecture', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      contentKind: row.contentKind,
    });
  }
  for (const row of testRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'testing', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.purpose ? { purpose: row.purpose } : {}),
    });
  }
  return { items, truncated, fixedTruncated };
}

function fitCacheableReferences(refs: readonly ExtractedWikiReference[]): { refs: ExtractedWikiReference[]; truncated: boolean } {
  let current = [...refs];
  let truncated = false;
  if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= MAX_CACHE_JSON_BYTES) {
    return { refs: current, truncated };
  }
  current = current.map(item => ({ ...item, excerpt: '' }));
  while (current.length > 0 && Buffer.byteLength(JSON.stringify(current), 'utf8') > MAX_CACHE_JSON_BYTES) {
    current.pop();
    truncated = true;
  }
  return { refs: current, truncated };
}

async function loadGraphMaterials(tx: AccessDb, projectId: bigint, persistCache: boolean) {
  let window = await loadActiveMaterials(tx, projectId);
  const byRevision = new Map<string, ExtractedWikiReference[]>();
  let truncated = false;
  const result = () => ({ materials: window.items, materialsTruncated: window.truncated, extractedByRev: byRevision, extractionTruncated: truncated });
  if (!window.items.length) return result();
  const keyOf = (item: ActiveMaterialRecord) => `${item.sourceKind}:${item.revisionCode}`;
  const missingFromCache = (item: ActiveMaterialRecord) => !byRevision.has(keyOf(item));
  const cacheTruncated = (list: ExtractedWikiReference[]) => list.length >= 100 || list.some(item => item.truncated === true);

  async function uncached(items: readonly ActiveMaterialRecord[]) {
    const revisionCodes = items.map(item => item.revisionCode);
    const requested = new Set(items.map(keyOf));
    const cached = await tx.select({
      sourceKind: extractions.source_kind,
      revisionCode: extractions.revision_code,
      linksJson: extractions.links_json,
    }).from(extractions)
      .where(and(eq(extractions.project_id, projectId), inArray(extractions.revision_code, revisionCodes)));

    for (const row of cached) {
      const key = `${row.sourceKind}:${row.revisionCode}`;
      if (!requested.has(key)) continue;
      const list = Array.isArray(row.linksJson) ? row.linksJson : [];
      if (cacheTruncated(list)) truncated = true;
      byRevision.set(key, list);
    }
    return items.filter(missingFromCache);
  }

  let missing = await uncached(window.items);
  if (!missing.length) return result();
  if (persistCache) {
    // Only coordinate cache misses. Concurrent readers keep their own ACL and graph;
    // after the first commit the others can reuse its immutable revision extractions.
    const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(${lockScope('project-wiki-extraction', projectId)}) as acquired`);
    if (!lock.rows[0]?.acquired) {
      await lockAggregate(tx, 'project-wiki-extraction', projectId);
      // Test assets and architecture can change under the shared project lock.
      // Refresh once after waiting, before extracting bodies or constructing any material nodes.
      window = await loadActiveMaterials(tx, projectId, window);
      const current = new Set(window.items.map(keyOf));
      for (const key of byRevision.keys()) if (!current.has(key)) byRevision.delete(key);
      truncated = [...byRevision.values()].some(cacheTruncated);
      missing = window.items.filter(missingFromCache);
      if (!missing.length) return result();
    }
    missing = await uncached(missing);
  }

  function extract(item: ActiveMaterialRecord, body: string) {
    const extracted = extractMaterialWikiReferencesDetailed(body);
    const bounded = fitCacheableReferences(extracted.refs);
    const itemTruncated = extracted.truncated || bounded.truncated;
    let storedRefs = bounded.refs;
    if (itemTruncated) {
      truncated = true;
      if (storedRefs.length > 0) {
        const marked = [...storedRefs];
        const last = marked[marked.length - 1];
        if (last) marked[marked.length - 1] = { ...last, truncated: true };
        const refitted = fitCacheableReferences(marked).refs;
        const tail = refitted[refitted.length - 1];
        if (tail && !refitted.some(ref => ref.truncated === true)) {
          refitted[refitted.length - 1] = { ...tail, truncated: true };
        }
        storedRefs = refitted;
      }
    }
    // V8 can keep the whole input string alive through short slices such as excerpts.
    // Detach only the bounded references before retaining them beyond this batch.
    if (storedRefs.length) storedRefs = structuredClone(storedRefs);
    byRevision.set(keyOf(item), storedRefs);
    return {
      project_id: projectId,
      source_kind: item.sourceKind,
      object_code: item.objectCode,
      revision: item.revision,
      revision_code: item.revisionCode,
      links_json: storedRefs,
    };
  }

  for (const kind of ProjectMaterialSourceKind.options) {
    const pending = missing.filter(item => item.sourceKind === kind);
    const { table, text } = materialBodies[kind];
    for (let start = 0; start < pending.length; start += EXTRACTION_BATCH_SIZE) {
      const batch = pending.slice(start, start + EXTRACTION_BATCH_SIZE);
      const rows = await tx.select({
        code: table.code,
        content: sql<string>`substring(${text} from 1 for ${MAX_EXTRACT_BODY_CHARS})`,
      }).from(table).where(inArray(table.code, batch.map(item => item.revisionCode)));
      const bodies = new Map(rows.map(row => [row.code, row.content]));
      const inserts = batch.map(item => extract(item, bodies.get(item.revisionCode) ?? ''));
      if (persistCache) await tx.insert(extractions).values(inserts).onConflictDoNothing();
    }
  }
  return result();
}

type MaterialCode = { code: string; sourceKind: ProjectMaterialSourceKind; objectCode: string; revision: number | null };

// A bare code can name an object or an immutable revision. Include inactive and historical matches
// in ambiguity checks, but only nodes in the authorized window may become targets.
async function materialCodeMatches(tx: AccessDb, projectId: bigint, codes: Set<string>) {
  const matches = new Map<string, MaterialCode | null>();
  if (!codes.size) return matches;
  const values = sql.param([...codes]);
  const queries = ProjectMaterialSourceKind.options.map(kind => {
    const { document, table: revision } = materialBodies[kind];
    return sql`select ${document.code} as code, ${kind}::text as "sourceKind", ${document.code} as "objectCode", null::integer as revision
      from ${document} where ${document.project_id} = ${projectId} and ${document.code} = any(${values}::text[])
      union all
      select ${revision.code}, ${kind}::text, ${document.code}, ${revision.revision}
      from ${document} join ${revision} on ${revision.document_id} = ${document.id}
      where ${document.project_id} = ${projectId} and ${revision.code} = any(${values}::text[])`;
  });
  const { rows } = await tx.execute<MaterialCode>(sql.join(queries, sql` union all `));
  for (const row of rows) matches.set(row.code, matches.has(row.code) ? null : row);
  return matches;
}

function isCurrentCode(node: ProjectWikiNode, match: MaterialCode | null | undefined) {
  if (match === undefined) return !node.sourceKind;
  return match !== null && node.sourceKind === match.sourceKind && node.code === match.objectCode &&
    (match.revision === null || node.revision === match.revision);
}

function edgeReferenceDetail(edge: ProjectWikiEdge): ProjectWikiEdgeReference | null {
  if (!edge.anchor && edge.line === undefined && !edge.excerpt && edge.targetObservedRevision === undefined) {
    return null;
  }
  return {
    ...(edge.anchor ? { anchor: edge.anchor } : {}),
    ...(edge.line !== undefined ? { line: edge.line } : {}),
    ...(edge.excerpt ? { excerpt: edge.excerpt } : {}),
    ...(edge.targetObservedRevision !== undefined ? { targetObservedRevision: edge.targetObservedRevision } : {}),
  };
}

function isStructureNode(node: Pick<ProjectWikiNode, 'kind'>): boolean {
  return node.kind === 'project_root' || node.kind === 'folder' || node.kind === 'module' || node.kind === 'memory_cluster';
}

async function buildProjectGraph(
  tx: Tx,
  actor: Actor,
  capability: 'read' | 'write' = 'read',
  options: { respectExperienceRecallPolicy?: boolean; excludeSyntheticClusters?: boolean; sourceCitation?: string } = {},
) {
  const { project, principal, canWrite } = await authorize(tx, actor, capability);
  const rootKey = `root:project:${project.code}`;
  const nodes: ProjectWikiNode[] = [];
  const edges: ProjectWikiEdge[] = [];
  const edgeByDedupe = new Map<string, ProjectWikiEdge>();
  const nodeMap = new Map<string, ProjectWikiNode>();
  let referenceDetailsTruncated = false;

  const addNode = (node: Omit<ProjectWikiNode, 'inDegree' | 'outDegree'>) => {
    const existing = nodeMap.get(node.key);
    if (existing) return existing;
    const full: ProjectWikiNode = { ...node, inDegree: 0, outDegree: 0 };
    nodeMap.set(full.key, full);
    nodes.push(full);
    return full;
  };

  const addEdge = (edge: ProjectWikiEdge) => {
    if (edge.source === edge.target) return;
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) return;
    const dedupe = edge.origin === 'manual' && edge.linkCode
      ? `manual:${edge.linkCode}`
      : `${edge.origin}:${edge.relationType}:${edge.source}->${edge.target}`;
    const existing = edgeByDedupe.get(dedupe);
    if (existing) {
      if (edge.origin === 'extracted') {
        const detail = edgeReferenceDetail(edge);
        if (detail) {
          const list = existing.references ?? (() => {
            const initial = edgeReferenceDetail(existing);
            return initial ? [initial] : [];
          })();
          const sig = `${detail.anchor ?? ''}:${detail.line ?? ''}:${detail.targetObservedRevision ?? ''}`;
          const exists = list.some(item => `${item.anchor ?? ''}:${item.line ?? ''}:${item.targetObservedRevision ?? ''}` === sig);
          if (!exists) {
            if (list.length < MAX_EDGE_REFERENCES) {
              list.push(detail);
              existing.references = list;
            } else {
              referenceDetailsTruncated = true;
            }
          }
        }
        if (edge.targetRevisionDrift) {
          existing.targetRevisionDrift = true;
          if (edge.targetCurrentRevision !== undefined) existing.targetCurrentRevision = edge.targetCurrentRevision;
          if (edge.targetObservedRevision !== undefined && (existing.targetObservedRevision === undefined || edge.targetObservedRevision < existing.targetObservedRevision)) {
            existing.targetObservedRevision = edge.targetObservedRevision;
          }
        }
      }
      return;
    }
    const detail = edge.origin === 'extracted' ? edgeReferenceDetail(edge) : null;
    const stored: ProjectWikiEdge = detail ? { ...edge, references: [detail] } : edge;
    edgeByDedupe.set(dedupe, stored);
    edges.push(stored);
  };

  // L0 project root
  addNode({
    key: rootKey,
    kind: 'project_root',
    code: project.code,
    title: project.name,
    summary: `项目 ${project.name}（${project.code}）知识图谱根节点`,
    state: 'structure',
  });

  // L1 active folders & modules
  const folderRows = await tx.select({
    id: folders.id, code: folders.code, parentId: folders.parent_id, name: folders.name, systemRole: folders.system_role,
  }).from(folders).where(and(eq(folders.project_id, project.id), eq(folders.status, 'active'))).orderBy(asc(folders.sort_order), asc(folders.id));

  const folderById = new Map(folderRows.map(row => [row.id, row]));
  const systemFolderCode = new Map<string, string>();
  for (const row of folderRows) {
    if (row.systemRole) systemFolderCode.set(row.systemRole, row.code);
  }
  for (const row of folderRows) {
    const parentFolder = row.parentId ? folderById.get(row.parentId) : undefined;
    const parentKey = parentFolder ? `folder:${parentFolder.code}` : rootKey;
    addNode({
      key: `folder:${row.code}`,
      kind: 'folder',
      code: row.code,
      title: row.name,
      summary: row.systemRole ? `系统目录 · ${row.name}` : `文档文件夹 · ${row.name}`,
      state: 'structure',
      parentKey,
    });
  }
  for (const row of folderRows) {
    const nodeKey = `folder:${row.code}`;
    const node = nodeMap.get(nodeKey);
    if (node?.parentKey) {
      addEdge({ id: `h:${node.parentKey}->${nodeKey}`, source: node.parentKey, target: nodeKey, origin: 'hierarchy', relationType: 'contains' });
    }
  }

  const moduleRows = await tx.select({
    id: modules.id, code: modules.code, name: modules.name, description: modules.description,
  }).from(modules).where(and(eq(modules.project_id, project.id), eq(modules.status, 'active'))).orderBy(asc(modules.sort_order), asc(modules.id));

  const reqFolderKey = systemFolderCode.get('requirements') ? `folder:${systemFolderCode.get('requirements')}` : rootKey;
  for (const row of moduleRows) {
    const key = `module:${row.code}`;
    addNode({
      key, kind: 'module', code: row.code, title: row.name,
      summary: plainText(row.description || `功能模块 · ${row.name}`, 300),
      state: 'structure', parentKey: reqFolderKey,
    });
    addEdge({ id: `h:${reqFolderKey}->${key}`, source: reqFolderKey, target: key, origin: 'hierarchy', relationType: 'contains' });
  }

  // L2 four project material kinds
  const { materials, materialsTruncated, extractedByRev, extractionTruncated } = await loadGraphMaterials(tx, project.id, project.status === 'active');
  const archFolderKey = systemFolderCode.get('architecture') ? `folder:${systemFolderCode.get('architecture')}` : rootKey;
  const testFolderKey = systemFolderCode.get('testing') ? `folder:${systemFolderCode.get('testing')}` : rootKey;

  const currentCodes = new Set<string>();
  const materialByKindCode = new Map<string, ProjectWikiNode>();
  const decisionByCode = new Map<string, ProjectWikiNode>();
  const materialByTitle = new Map<string, ProjectWikiNode | 'ambiguous'>();
  const reqDocNodeById = new Map<bigint, ProjectWikiNode>();

  for (const item of materials) {
    const key = `material:${item.sourceKind}:${item.objectCode}`;
    let parentKey = rootKey;
    if (item.sourceKind === 'project') {
      parentKey = item.folderCode && nodeMap.has(`folder:${item.folderCode}`) ? `folder:${item.folderCode}` : rootKey;
    } else if (item.sourceKind === 'requirement') {
      parentKey = item.moduleCode && nodeMap.has(`module:${item.moduleCode}`) ? `module:${item.moduleCode}` : reqFolderKey;
    } else if (item.sourceKind === 'architecture') {
      parentKey = archFolderKey;
    } else if (item.sourceKind === 'testing') {
      parentKey = testFolderKey;
    }

    const node = addNode({
      key,
      kind: materialNodeKind(item.sourceKind),
      code: item.objectCode,
      title: item.title,
      summary: item.summary,
      state: 'documented',
      sourceKind: item.sourceKind,
      path: `${item.sourceKind}/${item.objectCode}.md`,
      revision: item.revision,
      sourceCitation: item.revisionCode,
      parentKey,
      ...(item.folderCode ? { folderCode: item.folderCode } : {}),
      ...(item.moduleCode ? { moduleCode: item.moduleCode } : {}),
      ...(item.contentKind ? { contentKind: item.contentKind } : {}),
      ...(item.purpose ? { purpose: item.purpose } : {}),
      ...(item.keywords?.length ? { keywords: item.keywords } : {}),
      updatedAt: item.updatedAt,
    });
    addEdge({ id: `h:${parentKey}->${key}`, source: parentKey, target: key, origin: 'hierarchy', relationType: 'contains' });

    currentCodes.add(item.objectCode);
    currentCodes.add(item.revisionCode);
    materialByKindCode.set(`${item.sourceKind}:${item.objectCode}`, node);
    if (item.sourceKind === 'requirement') reqDocNodeById.set(item.documentId, node);

    const normTitle = normalizeTitle(item.title);
    if (normTitle) {
      materialByTitle.set(normTitle, materialByTitle.has(normTitle) ? 'ambiguous' : node);
    }
  }

  const { items: readableDecisions, truncated: decisionsTruncated } = await readCurrentSharedMemory(tx, project.id);
  const fragmentIdToDecisionKey = new Map<bigint, string>();
  const decisionTopicLinks: Array<{ decisionKey: string; state: 'discussed' | 'confirmed'; topicId: bigint }> = [];

  if (readableDecisions.length) {
    const clusterKey = options.excludeSyntheticClusters ? rootKey : 'cluster:decisions';
    if (!options.excludeSyntheticClusters) {
      addNode({
        key: clusterKey, kind: 'memory_cluster', code: 'decisions', title: '议题讨论与已确认方案',
        summary: '项目协作记忆中当前有效的讨论记录与已确认方案', state: 'structure', parentKey: rootKey,
      });
      addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });
    }

    for (const { data: item, fragmentId, topicId } of readableDecisions) {
      const key = `decision:${item.source}`;
      const labelPrefix = item.state === 'confirmed' ? '已确认方案' : '讨论记录';
      const node = addNode({
        key,
        kind: 'topic_decision',
        code: item.source,
        title: `${labelPrefix} · ${plainText(item.text, 64)}`,
        summary: plainText(item.text, 600),
        state: item.state,
        sourceCitation: item.source,
        parentKey: clusterKey,
        ...(item.topicCode ? { topicCode: item.topicCode } : {}),
        ...(item.requirementCode ? { requirementCode: item.requirementCode } : {}),
        ...(item.sourceRevision !== undefined ? { revision: item.sourceRevision } : {}),
      });
      decisionByCode.set(item.source, node);
      currentCodes.add(item.source);
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });

      fragmentIdToDecisionKey.set(fragmentId, key);
      if (topicId !== null) decisionTopicLinks.push({ decisionKey: key, state: item.state, topicId });
    }

    // Adopted-from links between confirmed & discussed fragments
    for (const row of readableDecisions) {
      if (!row.adoptedFromId) continue;
      const confirmedKey = fragmentIdToDecisionKey.get(row.fragmentId);
      const sourceKey = fragmentIdToDecisionKey.get(row.adoptedFromId);
      if (confirmedKey && sourceKey) {
        addEdge({ id: `e:adopted:${confirmedKey}->${sourceKey}`, source: confirmedKey, target: sourceKey, origin: 'extracted', relationType: 'adopted_from' });
      }
    }

    // Topic -> RequirementDocument structured links
    const topicIds = [...new Set(decisionTopicLinks.map(item => item.topicId))];
    if (topicIds.length) {
      const tdRows = await tx.select({ topicId: topicDocs.topic_id, documentId: topicDocs.document_id })
        .from(topicDocs).where(inArray(topicDocs.topic_id, topicIds));
      const docsByTopic = new Map<bigint, bigint[]>();
      for (const row of tdRows) {
        const list = docsByTopic.get(row.topicId) ?? [];
        list.push(row.documentId);
        docsByTopic.set(row.topicId, list);
      }
      for (const link of decisionTopicLinks) {
        for (const docId of docsByTopic.get(link.topicId) ?? []) {
          const reqNode = reqDocNodeById.get(docId);
          if (reqNode) {
            const relationType: ProjectWikiRelationType = link.state === 'confirmed' ? 'decides' : 'discusses';
            addEdge({ id: `e:topicdoc:${link.decisionKey}->${reqNode.key}`, source: link.decisionKey, target: reqNode.key, origin: 'extracted', relationType });
          }
        }
      }
    }
  }

  // Agent graph queries honor the project's experience_recall_enabled pause toggle before edge/neighbor computation.
  const includeExperiences = !options.respectExperienceRecallPolicy || project.experienceRecallEnabled;
  const rawExps = includeExperiences ? await projectGraphExperiences(tx, { principalCode: principal.code, projectCode: project.code }) : [];
  const experiencesTruncated = rawExps.length >= MAX_EXPERIENCES_LIST_LIMIT;
  const activeExps = rawExps.filter(exp => exp.state !== 'withdrawn' && exp.recommendation && exp.evidence.length);
  const verifiedDigests = await projectDigestMemoryEvidence(tx, project.id);

  // Batch only bare references. Typed paths and titles need no cross-table lookup.
  const bareCodes = new Set<string>();
  const historicalCodes = new Set<string>();
  // Digests and experiences are not Markdown material targets, but a colliding code is still ambiguous.
  const otherSources = new Set(verifiedDigests.map(row => row.data.source));
  let historicalTruncated = false;
  if (options.sourceCitation) bareCodes.add(options.sourceCitation);
  for (const exp of activeExps) {
    otherSources.add(exp.experience);
    otherSources.add(exp.source);
    for (const item of exp.evidence) if (item.kind === 'memory') bareCodes.add(item.source);
  }
  for (const digest of verifiedDigests) for (const code of digest.data.citedSources) bareCodes.add(code);
  for (const item of materials) {
    for (const ref of extractedByRev.get(`${item.sourceKind}:${item.revisionCode}`) ?? []) {
      if (ref.targetKind !== 'code') continue;
      if (!currentCodes.has(ref.target) && !historicalCodes.has(ref.target)) {
        if (historicalCodes.size >= MAX_HISTORICAL_REVISIONS) {
          historicalTruncated = true;
          continue;
        }
        historicalCodes.add(ref.target);
      }
      bareCodes.add(ref.target);
    }
  }
  const codeMatches = await materialCodeMatches(tx, project.id, bareCodes);
  function bareTarget(code: string, historical = false) {
    if (otherSources.has(code)) return undefined;
    const match = codeMatches.get(code), decision = decisionByCode.get(code);
    if (match === undefined) return decision;
    if (!match || decision) return undefined;
    const node = materialByKindCode.get(`${match.sourceKind}:${match.objectCode}`);
    return node && (historical || isCurrentCode(node, match)) ? node : undefined;
  }

  if (activeExps.length) {
    const clusterKey = options.excludeSyntheticClusters ? rootKey : 'cluster:experiences';
    if (!options.excludeSyntheticClusters) {
      addNode({
        key: clusterKey, kind: 'memory_cluster', code: 'experiences', title: '项目排障经验',
        summary: '按独立实测证据分级的项目共享排障与操作经验', state: 'structure', parentKey: rootKey,
      });
      addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });
    }

    for (const row of activeExps) {
      const key = `experience:${row.experience}`;
      const cond = row.conditions;
      const title = `${cond.system} (${cond.version}): ${plainText(cond.symptom, 80)}`;
      const summary = plainText(`建议：${row.recommendation}${row.observation ? ` 观察：${row.observation}` : ''}`, 600);
      addNode({
        key,
        kind: 'project_experience',
        code: row.experience,
        title: plainText(title, 256),
        summary,
        state: row.state === 'withdrawn' ? 'needs_review' : row.state,
        revision: row.revision,
        sourceCitation: row.source,
        parentKey: clusterKey,
        updatedAt: row.createdAt,
      });
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });

      for (const ev of row.evidence) {
        if (ev.kind !== 'memory') continue;
        const targetNode = bareTarget(ev.source);
        if (targetNode) {
          const relationType: ProjectWikiRelationType = ev.outcome === 'context' || ev.requiresReview
            ? 'references' : ev.outcome === 'contradict' ? 'contradicts' : 'supports';
          addEdge({
            id: `e:ev:${key}->${targetNode.key}:${relationType}`,
            source: key,
            target: targetNode.key,
            origin: 'extracted',
            relationType,
            excerpt: plainText(ev.quote, 160),
          });
        }
      }
    }
  }

  // L2 active evolution digests (re-verified via projectDigestMemoryEvidence so every cited source is currently live)
  const digestsTruncated = false;
  if (verifiedDigests.length) {
    const clusterKey = options.excludeSyntheticClusters ? rootKey : 'cluster:digests';
    if (!options.excludeSyntheticClusters) {
      addNode({
        key: clusterKey, kind: 'memory_cluster', code: 'digests', title: '项目演进摘要',
        summary: '强制 [source: CODE] 引用守恒的项目阶段性演进摘要', state: 'structure', parentKey: rootKey,
      });
      addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });
    }

    for (const row of verifiedDigests) {
      const code = row.data.source;
      const key = `digest:${code}`;
      const period = `${row.data.periodStart.slice(0, 10)} ~ ${row.data.periodEnd.slice(0, 10)}`;
      addNode({
        key,
        kind: 'project_digest',
        code,
        title: `演进摘要 (${period})`,
        summary: plainText(row.data.text, 600),
        state: 'digest',
        sourceCitation: code,
        parentKey: clusterKey,
        updatedAt: row.createdAt.toISOString(),
      });
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });
      for (const cited of row.data.citedSources) {
        const targetNode = bareTarget(cited);
        if (targetNode) {
          addEdge({ id: `e:digest:${key}->${targetNode.key}`, source: key, target: targetNode.key, origin: 'extracted', relationType: 'summarizes' });
        }
      }
    }
  }

  // Resolve extracted markdown Wiki links & citations (cached per immutable revision)
  for (const item of materials) {
    const sourceKey = `material:${item.sourceKind}:${item.objectCode}`;
    const refs = extractedByRev.get(`${item.sourceKind}:${item.revisionCode}`) ?? [];
    for (const ref of refs) {
      let targetNode: ProjectWikiNode | undefined;
      let historicalRevision: number | undefined;

      if (ref.targetKind === 'path' && ref.materialSourceKind) {
        targetNode = materialByKindCode.get(`${ref.materialSourceKind}:${ref.target}`);
      } else if (ref.targetKind === 'route' && ref.materialSourceKind) {
        if (!ref.routeProjectCode || ref.routeProjectCode === project.code) {
          targetNode = materialByKindCode.get(`${ref.materialSourceKind}:${ref.target}`);
        }
      } else if (ref.targetKind === 'code') {
        const historical = historicalCodes.has(ref.target);
        targetNode = bareTarget(ref.target, historical);
        if (targetNode && historical) historicalRevision = codeMatches.get(ref.target)?.revision ?? undefined;
      } else if (ref.targetKind === 'title') {
        const matched = materialByTitle.get(normalizeTitle(ref.target));
        if (matched && matched !== 'ambiguous') targetNode = matched;
      }

      if (targetNode && targetNode.key !== sourceKey) {
        addEdge({
          id: `e:ref:${sourceKey}->${targetNode.key}`,
          source: sourceKey,
          target: targetNode.key,
          origin: 'extracted',
          relationType: 'references',
          ...(ref.anchor ? { anchor: ref.anchor } : {}),
          line: ref.line,
          excerpt: ref.excerpt,
          ...(historicalRevision !== undefined && targetNode.revision !== undefined ? {
            targetObservedRevision: historicalRevision,
            targetCurrentRevision: targetNode.revision,
            targetRevisionDrift: targetNode.revision > historicalRevision,
          } : {}),
        });
      }
    }
  }

  // Load member-curated manual links (fail-closed: only keep links whose both endpoints are currently active)
  const manualRows = await tx.select().from(wikiLinks)
    .where(and(eq(wikiLinks.project_id, project.id), isNull(wikiLinks.archived_at)))
    .orderBy(asc(wikiLinks.id));

  for (const row of manualRows) {
    const sourceKey = wikiNodeKeyForEndpoint(row.source_kind, row.source_code);
    const targetKey = wikiNodeKeyForEndpoint(row.target_kind, row.target_code);
    const sourceNode = nodeMap.get(sourceKey);
    const targetNode = nodeMap.get(targetKey);
    if (!sourceNode || !targetNode) continue;
    const sourceDrift = Boolean(row.source_observed_revision && sourceNode.revision && sourceNode.revision > row.source_observed_revision);
    const targetDrift = Boolean(row.target_observed_revision && targetNode.revision && targetNode.revision > row.target_observed_revision);
    addEdge({
      id: `m:${row.code}`,
      linkCode: row.code,
      source: sourceKey,
      target: targetKey,
      origin: 'manual',
      relationType: row.relation_type,
      ...(row.note ? { note: row.note } : {}),
      ...(row.source_observed_revision !== null ? { sourceObservedRevision: row.source_observed_revision } : {}),
      ...(row.target_observed_revision !== null ? { targetObservedRevision: row.target_observed_revision } : {}),
      ...(sourceNode.revision !== undefined ? { sourceCurrentRevision: sourceNode.revision } : {}),
      ...(targetNode.revision !== undefined ? { targetCurrentRevision: targetNode.revision } : {}),
      sourceRevisionDrift: sourceDrift,
      targetRevisionDrift: targetDrift,
      createdAt: row.created_at.toISOString(),
    });
  }

  // Compute node degrees (counting non-hierarchy logical edges + hierarchy edges separately? Count total incoming/outgoing for sizing!)
  for (const edge of edges) {
    if (edge.origin === 'hierarchy') continue;
    const src = nodeMap.get(edge.source);
    const dst = nodeMap.get(edge.target);
    if (src) src.outDegree += 1;
    if (dst) dst.inDegree += 1;
  }

  const counts = {
    nodes: nodes.length,
    materials: materials.length,
    decisions: readableDecisions.length,
    experiences: activeExps.length,
    digests: verifiedDigests.length,
    folders: folderRows.length,
    modules: moduleRows.length,
    edges: edges.length,
    hierarchyEdges: edges.filter(e => e.origin === 'hierarchy').length,
    extractedEdges: edges.filter(e => e.origin === 'extracted').length,
    manualEdges: edges.filter(e => e.origin === 'manual').length,
  };

  const view: ProjectWikiGraphView = {
    projectCode: project.code,
    projectName: project.name,
    canWrite,
    nodes,
    edges,
    counts,
    truncated: materialsTruncated || decisionsTruncated || experiencesTruncated || digestsTruncated || extractionTruncated || historicalTruncated || referenceDetailsTruncated,
    observedAt: new Date().toISOString(),
  };

  return { view, project, principal, nodeMap, codeMatches };
}

function formatLinkView(
  row: typeof wikiLinks.$inferSelect,
  projectCode: string,
  sourceNode?: ProjectWikiNode,
  targetNode?: ProjectWikiNode,
): ProjectWikiLinkView {
  const sourceCurrent = sourceNode?.revision;
  const targetCurrent = targetNode?.revision;
  return {
    code: row.code,
    projectCode,
    sourceKind: row.source_kind,
    sourceCode: row.source_code,
    sourceKey: wikiNodeKeyForEndpoint(row.source_kind, row.source_code),
    targetKind: row.target_kind,
    targetCode: row.target_code,
    targetKey: wikiNodeKeyForEndpoint(row.target_kind, row.target_code),
    relationType: row.relation_type,
    ...(row.note ? { note: row.note } : {}),
    ...(row.source_observed_revision !== null ? { sourceObservedRevision: row.source_observed_revision } : {}),
    ...(row.target_observed_revision !== null ? { targetObservedRevision: row.target_observed_revision } : {}),
    ...(sourceCurrent !== undefined ? { sourceCurrentRevision: sourceCurrent } : {}),
    ...(targetCurrent !== undefined ? { targetCurrentRevision: targetCurrent } : {}),
    sourceRevisionDrift: Boolean(row.source_observed_revision && sourceCurrent && sourceCurrent > row.source_observed_revision),
    targetRevisionDrift: Boolean(row.target_observed_revision && targetCurrent && targetCurrent > row.target_observed_revision),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function createProjectWikiGraphUseCases(db: Db) {
  async function getProjectGraph(actor: Actor): Promise<ProjectWikiGraphView> {
    return db.transaction(async tx => (await buildProjectGraph(tx, actor, 'read')).view);
  }

  async function queryProjectGraph(cmd: Actor & ProjectWikiGraphQueryInput, { excludeClues = false } = {}): Promise<ProjectWikiGraphQueryView> {
    const parsed = ProjectWikiGraphQueryInput.safeParse({
      path: cmd.path,
      sourceCitation: cmd.sourceCitation,
      nodeKey: cmd.nodeKey,
      query: cmd.query,
      hops: cmd.hops,
      direction: cmd.direction,
      includeHierarchy: cmd.includeHierarchy,
      relationTypes: cmd.relationTypes,
      limit: cmd.limit,
    });
    if (!parsed.success) throw new DomainError('wiki_graph_invalid', parsed.error.issues[0]?.message ?? '图谱查询参数无效');
    const input = parsed.data;

    return db.transaction(async tx => {
      const { view, nodeMap, codeMatches } = await buildProjectGraph(
        tx,
        { principalCode: cmd.principalCode, projectCode: cmd.projectCode },
        'read',
        { respectExperienceRecallPolicy: true, excludeSyntheticClusters: true, sourceCitation: input.sourceCitation },
      );

      // Locate seed nodes strictly inside the ACL-filtered visible set.
      // When includeHierarchy=false (default), keep folder/module/root structure nodes out of both seeds and neighbors.
      const allowNode = (node: ProjectWikiNode) => (input.includeHierarchy || !isStructureNode(node)) &&
        (!excludeClues || node.state !== 'clue');
      let seeds: ProjectWikiNode[] = [];
      if (input.nodeKey) {
        const hit = nodeMap.get(input.nodeKey);
        if (hit && allowNode(hit)) seeds = [hit];
      } else if (input.path) {
        const hit = view.nodes.find(node => node.path === input.path && allowNode(node));
        if (hit) seeds = [hit];
      } else if (input.sourceCitation) {
        const hits = view.nodes.filter(node => (node.sourceCitation === input.sourceCitation || node.code === input.sourceCitation) && allowNode(node));
        if (hits.length === 1 && hits[0] && isCurrentCode(hits[0], codeMatches.get(input.sourceCitation))) seeds = hits;
      } else if (input.query) {
        const needle = input.query.toLowerCase();
        seeds = view.nodes
          .filter(node => node.kind !== 'project_root' && node.kind !== 'memory_cluster' && allowNode(node))
          .filter(node =>
            node.title.toLowerCase().includes(needle) ||
            node.code.toLowerCase().includes(needle) ||
            (node.path?.toLowerCase().includes(needle) ?? false) ||
            node.summary.toLowerCase().includes(needle) ||
            (node.keywords?.some(kw => kw.toLowerCase().includes(needle)) ?? false),
          )
          .sort((a, b) => {
            const aExact = Number(a.code.toLowerCase() === needle || a.title.toLowerCase() === needle);
            const bExact = Number(b.code.toLowerCase() === needle || b.title.toLowerCase() === needle);
            if (aExact !== bExact) return bExact - aExact;
            const aAtomic = Number(a.state !== 'structure');
            const bAtomic = Number(b.state !== 'structure');
            if (aAtomic !== bAtomic) return bAtomic - aAtomic;
            return (b.inDegree + b.outDegree) - (a.inDegree + a.outDegree);
          })
          .slice(0, 5);
      }

      const allowedTypes = input.relationTypes ? new Set(input.relationTypes) : null;
      const eligibleEdges = view.edges.filter(edge => {
        if (!input.includeHierarchy && edge.origin === 'hierarchy') return false;
        if (allowedTypes && !allowedTypes.has(edge.relationType)) return false;
        const src = nodeMap.get(edge.source);
        const dst = nodeMap.get(edge.target);
        if (!src || !dst || !allowNode(src) || !allowNode(dst)) return false;
        return true;
      });

      const seedKeys = new Set(seeds.map(node => node.key));
      const discoveredHop = new Map<string, 1 | 2>();
      const edgesForNeighbor = new Map<string, ProjectWikiEdge[]>();
      let frontier = [...seedKeys];

      for (const hop of [1, 2] as const) {
        if (hop > input.hops || !frontier.length) break;
        const frontierSet = new Set(frontier);
        const nextFrontier: string[] = [];
        for (const edge of eligibleEdges) {
          const forward = frontierSet.has(edge.source) && (input.direction === 'out' || input.direction === 'both');
          const backward = frontierSet.has(edge.target) && (input.direction === 'in' || input.direction === 'both');
          if (forward && !seedKeys.has(edge.target)) {
            if (!discoveredHop.has(edge.target)) {
              discoveredHop.set(edge.target, hop);
              nextFrontier.push(edge.target);
            }
            const list = edgesForNeighbor.get(edge.target) ?? [];
            list.push(edge);
            edgesForNeighbor.set(edge.target, list);
          }
          if (backward && !seedKeys.has(edge.source)) {
            if (!discoveredHop.has(edge.source)) {
              discoveredHop.set(edge.source, hop);
              nextFrontier.push(edge.source);
            }
            const list = edgesForNeighbor.get(edge.source) ?? [];
            list.push(edge);
            edgesForNeighbor.set(edge.source, list);
          }
        }
        frontier = nextFrontier;
      }

      const allNeighbors: ProjectWikiGraphQueryNeighbor[] = [];
      for (const [key, hop] of discoveredHop.entries()) {
        const node = nodeMap.get(key);
        if (!node) continue;
        allNeighbors.push({ node, hop, edges: edgesForNeighbor.get(key) ?? [] });
      }
      allNeighbors.sort((a, b) => {
        if (a.hop !== b.hop) return a.hop - b.hop;
        const aManual = Number(a.edges.some(e => e.origin === 'manual'));
        const bManual = Number(b.edges.some(e => e.origin === 'manual'));
        if (aManual !== bManual) return bManual - aManual;
        return (b.node.inDegree + b.node.outDegree) - (a.node.inDegree + a.node.outDegree);
      });

      const truncated = view.truncated || allNeighbors.length > input.limit;
      const slicedNeighbors = allNeighbors.slice(0, input.limit);
      const keptKeys = new Set<string>([...seedKeys, ...slicedNeighbors.map(item => item.node.key)]);
      const subgraphEdges = eligibleEdges.filter(edge => keptKeys.has(edge.source) && keptKeys.has(edge.target));
      // Filter embedded neighbor edges strictly to retained endpoints so truncated nodes never leak via nested edges.
      const keptNeighbors = slicedNeighbors.map(item => ({
        ...item,
        edges: item.edges.filter(edge => keptKeys.has(edge.source) && keptKeys.has(edge.target)),
      }));

      return {
        projectCode: view.projectCode,
        seeds,
        neighbors: keptNeighbors,
        edges: subgraphEdges,
        hops: input.hops,
        direction: input.direction,
        includeHierarchy: input.includeHierarchy,
        truncated,
        observedAt: view.observedAt,
      };
    });
  }

  async function createLink(cmd: Actor & CreateProjectWikiLinkInput): Promise<ProjectWikiLinkView> {
    const parsed = CreateProjectWikiLinkInput.safeParse({
      sourceKind: cmd.sourceKind,
      sourceCode: cmd.sourceCode,
      targetKind: cmd.targetKind,
      targetCode: cmd.targetCode,
      relationType: cmd.relationType,
      ...(cmd.note !== undefined ? { note: cmd.note } : {}),
    });
    if (!parsed.success) throw new DomainError('wiki_link_invalid', parsed.error.issues[0]?.message ?? '人工关联边参数无效');
    const input = parsed.data;

    return db.transaction(async tx => {
      const { project, principal, nodeMap } = await buildProjectGraph(tx, { principalCode: cmd.principalCode, projectCode: cmd.projectCode }, 'write');
      const sourceKey = wikiNodeKeyForEndpoint(input.sourceKind, input.sourceCode);
      const targetKey = wikiNodeKeyForEndpoint(input.targetKind, input.targetCode);
      const sourceNode = nodeMap.get(sourceKey);
      const targetNode = nodeMap.get(targetKey);
      if (!sourceNode || !targetNode) {
        throw new DomainError('wiki_link_endpoint_unavailable', '起点或终点对象在当前项目中不存在、已归档或已撤回');
      }

      const [existing] = await tx.select({ id: wikiLinks.id }).from(wikiLinks).where(and(
        eq(wikiLinks.project_id, project.id),
        eq(wikiLinks.source_kind, input.sourceKind),
        eq(wikiLinks.source_code, input.sourceCode),
        eq(wikiLinks.target_kind, input.targetKind),
        eq(wikiLinks.target_code, input.targetCode),
        eq(wikiLinks.relation_type, input.relationType),
        isNull(wikiLinks.archived_at),
      )).limit(1);
      if (existing) throw new DomainError('wiki_link_exists', '相同的关联关系已存在');

      const note = input.note?.trim() ? input.note.trim() : null;
      const [created] = await tx.insert(wikiLinks).values({
        code: createPublicCode(),
        project_id: project.id,
        source_kind: input.sourceKind,
        source_code: input.sourceCode,
        target_kind: input.targetKind,
        target_code: input.targetCode,
        relation_type: input.relationType,
        note,
        source_observed_revision: sourceNode.revision ?? null,
        target_observed_revision: targetNode.revision ?? null,
        created_by: principal.id,
        updated_by: principal.id,
      }).returning();

      if (!created) throw new DomainError('internal_error', '创建关联关系失败');
      return formatLinkView(created, project.code, sourceNode, targetNode);
    });
  }

  async function updateLink(cmd: Actor & { linkCode: string } & UpdateProjectWikiLinkInput): Promise<ProjectWikiLinkView> {
    const codeCheck = PublicCodeSchema.safeParse(cmd.linkCode);
    if (!codeCheck.success) throw new DomainError('wiki_link_invalid', '关联边编码无效');
    const parsed = UpdateProjectWikiLinkInput.safeParse({
      ...(cmd.relationType !== undefined ? { relationType: cmd.relationType } : {}),
      ...(cmd.note !== undefined ? { note: cmd.note } : {}),
      ...(cmd.verifyRevisions !== undefined ? { verifyRevisions: cmd.verifyRevisions } : {}),
      ...(cmd.expectedSourceRevision !== undefined ? { expectedSourceRevision: cmd.expectedSourceRevision } : {}),
      ...(cmd.expectedTargetRevision !== undefined ? { expectedTargetRevision: cmd.expectedTargetRevision } : {}),
    });
    if (!parsed.success) throw new DomainError('wiki_link_invalid', parsed.error.issues[0]?.message ?? '更新参数无效');
    const input = parsed.data;

    return db.transaction(async tx => {
      const { project, principal, nodeMap } = await buildProjectGraph(tx, { principalCode: cmd.principalCode, projectCode: cmd.projectCode }, 'write');
      const [row] = await tx.select().from(wikiLinks).where(and(
        eq(wikiLinks.project_id, project.id),
        eq(wikiLinks.code, codeCheck.data),
        isNull(wikiLinks.archived_at),
      )).limit(1).for('update');
      if (!row) throw new DomainError('wiki_link_not_found', '关联关系不存在或已移除');

      const sourceNode = nodeMap.get(wikiNodeKeyForEndpoint(row.source_kind, row.source_code));
      const targetNode = nodeMap.get(wikiNodeKeyForEndpoint(row.target_kind, row.target_code));
      if (input.verifyRevisions && (!sourceNode || !targetNode)) {
        throw new DomainError('wiki_link_endpoint_unavailable', '关联对象已不可用，无法确认版本');
      }
      if (input.verifyRevisions) {
        if (input.expectedSourceRevision !== undefined && sourceNode?.revision !== undefined && input.expectedSourceRevision > sourceNode.revision) {
          throw new DomainError('wiki_link_invalid', '源端已核对修订号不能高于当前修订');
        }
        if (input.expectedTargetRevision !== undefined && targetNode?.revision !== undefined && input.expectedTargetRevision > targetNode.revision) {
          throw new DomainError('wiki_link_invalid', '目标端已核对修订号不能高于当前修订');
        }
      }

      const nextRelation: ManualWikiLinkRelationType = input.relationType ?? row.relation_type;
      if (nextRelation !== row.relation_type) {
        const [dup] = await tx.select({ id: wikiLinks.id }).from(wikiLinks).where(and(
          eq(wikiLinks.project_id, project.id),
          eq(wikiLinks.source_kind, row.source_kind),
          eq(wikiLinks.source_code, row.source_code),
          eq(wikiLinks.target_kind, row.target_kind),
          eq(wikiLinks.target_code, row.target_code),
          eq(wikiLinks.relation_type, nextRelation),
          isNull(wikiLinks.archived_at),
          ne(wikiLinks.id, row.id),
        )).limit(1);
        if (dup) throw new DomainError('wiki_link_exists', '目标关系类型已存在重复连线');
      }

      const nextNote = input.note === undefined ? row.note : (input.note && input.note.trim() ? input.note.trim() : null);
      const nextSourceObserved = input.verifyRevisions
        ? (input.expectedSourceRevision !== undefined && sourceNode?.revision !== undefined
          ? Math.min(input.expectedSourceRevision, sourceNode.revision)
          : (sourceNode?.revision ?? row.source_observed_revision))
        : row.source_observed_revision;
      const nextTargetObserved = input.verifyRevisions
        ? (input.expectedTargetRevision !== undefined && targetNode?.revision !== undefined
          ? Math.min(input.expectedTargetRevision, targetNode.revision)
          : (targetNode?.revision ?? row.target_observed_revision))
        : row.target_observed_revision;
      const [updated] = await tx.update(wikiLinks).set({
        relation_type: nextRelation,
        note: nextNote,
        ...(input.verifyRevisions ? {
          source_observed_revision: nextSourceObserved,
          target_observed_revision: nextTargetObserved,
        } : {}),
        updated_by: principal.id,
        updated_at: new Date(),
      }).where(eq(wikiLinks.id, row.id)).returning();

      if (!updated) throw new DomainError('wiki_link_not_found', '关联关系不存在或已移除');
      return formatLinkView(updated, project.code, sourceNode, targetNode);
    });
  }

  async function deleteLink(cmd: Actor & { linkCode: string }): Promise<{ code: string; archived: true }> {
    const codeCheck = PublicCodeSchema.safeParse(cmd.linkCode);
    if (!codeCheck.success) throw new DomainError('wiki_link_invalid', '关联边编码无效');

    return db.transaction(async tx => {
      const { project, principal } = await authorize(tx, { principalCode: cmd.principalCode, projectCode: cmd.projectCode }, 'write');
      const [updated] = await tx.update(wikiLinks).set({
        archived_at: new Date(),
        updated_by: principal.id,
        updated_at: new Date(),
      }).where(and(
        eq(wikiLinks.project_id, project.id),
        eq(wikiLinks.code, codeCheck.data),
        isNull(wikiLinks.archived_at),
      )).returning({ code: wikiLinks.code });
      if (!updated) throw new DomainError('wiki_link_not_found', '关联关系不存在或已移除');
      return { code: updated.code, archived: true };
    });
  }

  /**
   * Strict owner-only personal memory tree graph (isolated from shared project graphs).
   * Personal experience citations include one-way project jump refs ONLY when the owner
   * currently holds active project read access and the target material is active.
   */
  async function getPersonalGraph(cmd: { principalCode: string }): Promise<PersonalWikiGraphView> {
    const principalKey = cmd.principalCode.trim();
    if (!principalKey) throw new DomainError('memory_forbidden', '缺少账号身份');

    return db.transaction(async tx => {
      const [principal] = await tx.select({ id: users.id, code: users.code, displayName: users.display_name })
        .from(users).where(and(
          codeCondition(users, principalKey),
          eq(users.status, 'active'),
          eq(users.pending_deletion, false),
          isNull(users.deleted_at),
        )).limit(1);
      if (!principal) throw new DomainError('memory_forbidden', '当前账号无权读取个人记忆图谱');

      const visibleIds = new Set(await visibleProjectIds(tx, principal.id));
      const nodes: PersonalWikiNode[] = [];
      const edges: PersonalWikiEdge[] = [];
      const nodeSet = new Set<string>();

      const addNode = (node: PersonalWikiNode) => {
        if (nodeSet.has(node.key)) return;
        nodeSet.add(node.key);
        nodes.push(node);
      };
      const addEdge = (source: string, target: string) => {
        if (!nodeSet.has(source) || !nodeSet.has(target)) return;
        edges.push({ id: `p:${source}->${target}`, source, target, relationType: 'contains' });
      };

      const rootKey = `root:account:${principal.code}`;
      addNode({
        key: rootKey,
        kind: 'account_root',
        code: principal.code,
        title: `${principal.displayName} 的个人记忆`,
        summary: '账号私有记忆树（与项目共享知识图谱物理隔离，仅本人可见）',
        state: 'structure',
      });

      // Load active personal preferences (latest revision, unwithdrawn)
      const prefRows = await tx.select({
        id: fragments.id,
        rootId: fragments.root_id,
        code: fragments.code,
        revision: fragments.revision,
        text: fragments.text,
        applicability: fragments.applicability,
        createdAt: fragments.created_at,
        lastVerifiedAt: fragments.last_verified_at,
        projectId: projects.id,
        projectCode: projects.code,
        projectName: projects.name,
      }).from(fragments)
        .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
        .innerJoin(projects, eq(projects.id, receipts.project_id))
        .where(and(
          eq(receipts.principal_id, principal.id),
          eq(fragments.state, 'preference'),
          isNull(fragments.withdrawn_at),
          sql`not exists(select 1 from memory_fragments newer where newer.supersedes_id = ${fragments.id})`,
        ))
        .orderBy(desc(fragments.id)).limit(MAX_PERSONAL_ITEMS + 1);

      const prefTruncated = prefRows.length > MAX_PERSONAL_ITEMS;
      const activePrefs = prefRows.slice(0, MAX_PERSONAL_ITEMS);

      // Resolve root public codes for multi-revision preferences
      const rootIds = [...new Set(activePrefs.map(row => row.rootId).filter((id): id is bigint => id !== null))];
      const rootCodeById = new Map<bigint, string>();
      if (rootIds.length) {
        const roots = await tx.select({ id: fragments.id, code: fragments.code }).from(fragments).where(inArray(fragments.id, rootIds));
        for (const r of roots) rootCodeById.set(r.id, r.code);
      }

      // Load active personal troubleshooting experiences (scope='personal', owner=principal, not withdrawn)
      const pExpRows = await tx.select({
        root: experiences,
        revision: expRevs,
        projectCode: projects.code,
        projectName: projects.name,
        projectStatus: projects.status,
      }).from(experiences)
        .innerJoin(projects, eq(projects.id, experiences.project_id))
        .innerJoin(expRevs, and(
          eq(expRevs.experience_id, experiences.id),
          eq(expRevs.revision, sql<number>`(select max(mr.revision) from memory_experience_revisions mr where mr.experience_id = ${experiences.id})`),
        ))
        .where(and(eq(experiences.owner_id, principal.id), eq(experiences.scope, 'personal'), ne(expRevs.state, 'withdrawn')))
        .orderBy(desc(experiences.id)).limit(MAX_PERSONAL_ITEMS + 1);

      const expTruncated = pExpRows.length > MAX_PERSONAL_ITEMS;
      const personalExps = await personalGraphEvidence(tx, principal.code, visibleIds, pExpRows.slice(0, MAX_PERSONAL_ITEMS));

      const projectGroups = new Map<string, string>();
      const ensureProjectGroup = (projectCode: string, display: ReturnType<typeof personalProjectDisplay>) => {
        const existing = projectGroups.get(projectCode);
        if (existing) return existing;
        const key = `personal-group:project:${projectCode}`;
        projectGroups.set(projectCode, key);
        addNode({
          key,
          kind: 'personal_group_project',
          code: projectCode,
          title: display.projectName,
          summary: !display.historicalProject
            ? `项目「${display.projectName}」下的个人偏好与个人排障经验`
            : '当前无访问权限的历史项目个人记忆分组（仅保留本人记录，不展示项目实时元数据）',
          parentKey: rootKey,
          state: 'structure',
          projectCode,
          ...display,
        });
        addEdge(rootKey, key);
        return key;
      };

      const globalPrefs = activePrefs.filter(row => row.applicability === 'account');
      const projectPrefs = activePrefs.filter(row => row.applicability === 'project');

      if (globalPrefs.length) {
        const globalKey = 'personal-group:global';
        addNode({
          key: globalKey,
          kind: 'personal_group_global',
          code: 'global',
          title: '跨项目全局偏好',
          summary: '适用于账号所有项目的个人工作习惯与风格偏好',
          parentKey: rootKey,
          state: 'structure',
          applicability: 'account',
        });
        addEdge(rootKey, globalKey);

        for (const pref of globalPrefs) {
          const stableCode = pref.rootId ? (rootCodeById.get(pref.rootId) ?? pref.code) : pref.code;
          const key = `personal_preference:${stableCode}`;
          addNode({
            key,
            kind: 'personal_preference',
            code: stableCode,
            title: plainText(pref.text, 64),
            summary: plainText(pref.text, 600),
            parentKey: globalKey,
            state: 'active',
            applicability: 'account',
            projectCode: pref.projectCode,
            ...personalProjectDisplay(visibleIds, pref.projectId, pref.projectName),
            revision: pref.revision,
            sourceCitation: pref.code,
            reviewNeeded: isMemoryReviewNeeded(pref.lastVerifiedAt),
            updatedAt: pref.createdAt.toISOString(),
          });
          addEdge(globalKey, key);
        }
      }

      for (const pref of projectPrefs) {
        const display = personalProjectDisplay(visibleIds, pref.projectId, pref.projectName);
        const groupKey = ensureProjectGroup(pref.projectCode, display);
        const stableCode = pref.rootId ? (rootCodeById.get(pref.rootId) ?? pref.code) : pref.code;
        const key = `personal_preference:${stableCode}`;
        addNode({
          key,
          kind: 'personal_preference',
          code: stableCode,
          title: plainText(pref.text, 64),
          summary: plainText(pref.text, 600),
          parentKey: groupKey,
          state: 'active',
          applicability: 'project',
          projectCode: pref.projectCode,
          ...display,
          revision: pref.revision,
          sourceCitation: pref.code,
          reviewNeeded: isMemoryReviewNeeded(pref.lastVerifiedAt),
          updatedAt: pref.createdAt.toISOString(),
        });
        addEdge(groupKey, key);
      }

      for (const { root, revision, projectCode, projectName, state, observation, evidence } of personalExps) {
        const display = personalProjectDisplay(visibleIds, root.project_id, projectName);
        const groupKey = ensureProjectGroup(projectCode, display);
        const key = `personal_experience:${root.code}`;
        const refs = evidence.map(({ target, ...item }): PersonalExperienceProjectRef => {
          const ref = { ...item, projectCode, ...display, quote: plainText(item.quote, 200), readable: Boolean(target) };
          if (!target) return ref;
          if (target.kind === 'test_result') return { ...ref, title: `${target.title} (${target.caseCode})` };
          if (target.kind === 'decision') return { ...ref, nodeKey: `decision:${item.source}`,
            title: `${target.state === 'confirmed' ? '已确认方案' : '讨论记录'} · ${plainText(target.text, 64)}` };
          return { ...ref, nodeKey: `material:${target.sourceKind}:${target.objectCode}`,
            title: target.title, path: `${target.sourceKind}/${target.objectCode}.md`, sourceKind: target.sourceKind };
        });

        const cond = revision.conditions;
        addNode({
          key,
          kind: 'personal_experience',
          code: root.code,
          title: plainText(`${cond.system} (${cond.version}): ${cond.symptom}`, 256),
          summary: plainText(`建议：${revision.recommendation}${observation ? ` 观察：${observation}` : ''}`, 600),
          parentKey: groupKey,
          state: state === 'withdrawn' ? 'needs_review' : state,
          applicability: 'project',
          projectCode,
          ...display,
          revision: revision.revision,
          sourceCitation: revision.code,
          updatedAt: revision.created_at.toISOString(),
          ...(refs.length ? { projectRefs: refs } : {}),
        });
        addEdge(groupKey, key);
      }

      return {
        ownerCode: principal.code,
        nodes,
        edges,
        counts: {
          globalPreferences: globalPrefs.length,
          projectPreferences: projectPrefs.length,
          personalExperiences: personalExps.length,
          projects: projectGroups.size,
        },
        truncated: prefTruncated || expTruncated,
        observedAt: new Date().toISOString(),
      };
    }, memoryReadSnapshot);
  }

  async function readNodeSource(cmd: Actor & ProjectWikiNodeSourceInput): Promise<ProjectWikiNodeSourceView> {
    const parsed = ProjectWikiNodeSourceInput.safeParse({ nodeKey: cmd.nodeKey });
    if (!parsed.success) throw new DomainError('wiki_graph_invalid', parsed.error.issues[0]?.message ?? '节点标识无效');

    return db.transaction(async tx => {
      const { nodeKey } = parsed.data;
      const unavailable = () => new DomainError('wiki_link_endpoint_unavailable', '目标节点在当前项目中不可读取或已失效');
      const boundText = (raw: string) => {
        const truncated = raw.length > MAX_READBACK_CHARS;
        const body = truncated ? raw.slice(0, MAX_READBACK_CHARS).replace(/[\uD800-\uDBFF]$/u, '') : raw;
        return { body, truncated };
      };

      if (nodeKey.startsWith('material:')) {
        const { project } = await authorize(tx, cmd, 'read');
        const [, kind, objectCode, extra] = nodeKey.split(':');
        const source = ProjectMaterialSourceKind.safeParse(kind);
        if (!source.success || !objectCode || extra !== undefined || !PublicCodeSchema.safeParse(objectCode).success) throw unavailable();
        // Filter outside the ordered window. Filtering first would also expose the 501st document.
        const visible = activeMaterialWindows(tx, project.id, MAX_MATERIALS_PER_KIND)[source.data].as('visible');
        const { table, text } = materialBodies[source.data];
        const [row] = await tx.select({
          title: visible.title, revision: visible.revision, sourceCitation: visible.revisionCode,
          content: sql<string>`substring(${text} from 1 for ${MAX_READBACK_CHARS + 1})`,
        }).from(visible).innerJoin(table, eq(table.code, visible.revisionCode))
          .where(eq(visible.objectCode, objectCode)).limit(1);
        if (!row) throw unavailable();
        return {
          nodeKey, kind: materialNodeKind(source.data), state: 'documented' as const, title: plainText(row.title, 256),
          revision: row.revision, sourceCitation: row.sourceCitation, ...boundText(row.content), observedAt: new Date().toISOString(),
        };
      }

      const { project, principal, nodeMap } = await buildProjectGraph(tx, cmd, 'read');
      const node = nodeMap.get(nodeKey);
      if (!node || isStructureNode(node)) throw unavailable();
      const nestedDb = tx as unknown as Db;
      const observedAt = new Date().toISOString();

      if (node.kind === 'topic_decision' && node.sourceCitation) {
        const rows = await createMemorySliceUseCases(nestedDb).readSources({
          principalCode: principal.code,
          projectCode: project.code,
          scope: 'project',
          currentOnly: true,
          sources: [node.sourceCitation],
        });
        const hit = rows.find(row => row.source === node.sourceCitation);
        if (!hit) throw new DomainError('wiki_link_endpoint_unavailable', '该共享记忆来源已失效或无权访问');
        const { body, truncated } = boundText(hit.text);
        return {
          nodeKey: node.key,
          kind: node.kind,
          title: node.title,
          state: node.state,
          sourceCitation: node.sourceCitation,
          ...(node.revision !== undefined ? { revision: node.revision } : {}),
          body,
          ...(node.topicCode ? { topicCode: node.topicCode } : {}),
          ...(node.requirementCode ? { requirementCode: node.requirementCode } : {}),
          truncated,
          observedAt,
        };
      }

      if (node.kind === 'project_experience') {
        const hit = await createMemoryExperienceUseCases(nestedDb).read({
          principalCode: principal.code,
          projectCode: project.code,
          scope: 'project',
          experience: node.code,
        });
        if (!hit || hit.state === 'withdrawn' || !hit.recommendation) {
          throw new DomainError('wiki_link_endpoint_unavailable', '该经验来源已失效或无权访问');
        }
        const full = [
          `适用条件：${hit.conditions.system} (${hit.conditions.version}) — ${hit.conditions.symptom}`,
          `建议做法：${hit.recommendation}`,
          ...(hit.observation ? [`观察记录：${hit.observation}`] : []),
        ].join('\n\n');
        const { body, truncated } = boundText(full);
        return {
          nodeKey: node.key,
          kind: node.kind,
          title: node.title,
          state: node.state,
          sourceCitation: hit.source,
          revision: hit.revision,
          body,
          evidence: hit.evidence.map(({ executionCode: _executionCode, ...item }) => item),
          truncated,
          observedAt,
        };
      }

      if (node.kind === 'project_digest') {
        const rows = await projectDigestMemoryEvidence(tx, project.id, { sources: [node.code] });
        const hit = rows[0];
        if (!hit) throw new DomainError('wiki_link_endpoint_unavailable', '该演进摘要引用的来源已失效或已停用');
        const { body, truncated } = boundText(hit.data.text);
        return {
          nodeKey: node.key,
          kind: node.kind,
          title: node.title,
          state: node.state,
          sourceCitation: hit.data.source,
          body,
          citations: hit.data.citedSources,
          truncated,
          observedAt,
        };
      }

      throw unavailable();
    });
  }

  return {
    getProjectGraph,
    queryProjectGraph,
    readNodeSource,
    createLink,
    updateLink,
    deleteLink,
    getPersonalGraph,
  };
}
