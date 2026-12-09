import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  CreateProjectWikiLinkInput,
  DOCUMENT_LIBRARY_TEST_PURPOSES,
  ProjectWikiGraphQueryInput,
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
  type ProjectMaterialSourceKind,
  type ProjectWikiEdge,
  type ProjectWikiGraphQueryNeighbor,
  type ProjectWikiGraphQueryView,
  type ProjectWikiGraphView,
  type ProjectWikiLinkView,
  type ProjectWikiNode,
  type ProjectWikiRelationType,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { createMemorySliceUseCases } from './memory-slice-use-cases.js';
import { isMemoryReviewNeeded } from './memory-tokenizer.js';
import { assertProjectAccess, projectCapabilities, visibleProjectIds, type AccessDb } from './project-access.js';
import { extractMaterialWikiReferences } from './project-wiki-extraction.js';
import { codeCondition, createPublicCode } from './public-code.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Actor = { principalCode: string; projectCode: string };

const MAX_MATERIALS_PER_KIND = 500;
const MAX_SHARED_DECISIONS = 200;
const MAX_EXPERIENCES = 200;
const MAX_DIGESTS = 40;
const MAX_EXTRACT_BODY_CHARS = 500_000;
const MAX_PERSONAL_ITEMS = 200;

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
  requirementTopicEntries: topicEntries,
  requirementTopicDocuments: topicDocs,
  memoryFragments: fragments,
  memoryCaptureReceipts: receipts,
  memoryExperiences: experiences,
  memoryExperienceRevisions: expRevs,
  memoryExperienceEvidence: expEvidence,
  projectMemoryDigests: digests,
  projectMaterialWikiExtractions: extractions,
  projectWikiLinks: wikiLinks,
  testExecutions,
  testExecutionResults,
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

function parseCitedSources(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && /^[0-9A-HJKMNP-TV-Z]{20}$/u.test(item))
      : [];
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
    .from(projects).where(codeCondition(projects, projectKey)).limit(1);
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
  extractableText: string | null;
}

async function loadActiveMaterials(tx: AccessDb, projectId: bigint) {
  const [projectRows, reqRows, archRows, testRows] = [
    await tx.select({
      documentId: projectDocs.id,
      objectCode: projectDocs.code,
      title: projectDocs.title,
      summary: projectDocs.summary,
      excerpt: sql<string>`substring(${projectDocRevs.content} from 1 for 600)`,
      revision: projectDocs.revision,
      revisionCode: projectDocRevs.code,
      updatedAt: projectDocs.updated_at,
      folderCode: folders.code,
    }).from(projectDocs)
      .innerJoin(projectDocRevs, and(eq(projectDocRevs.document_id, projectDocs.id), eq(projectDocRevs.revision, projectDocs.revision)))
      .leftJoin(folders, and(eq(folders.id, projectDocs.folder_id), eq(folders.status, 'active')))
      .where(and(eq(projectDocs.project_id, projectId), eq(projectDocs.status, 'active')))
      .orderBy(asc(projectDocs.code)).limit(MAX_MATERIALS_PER_KIND + 1),

    await tx.select({
      documentId: reqDocs.id,
      objectCode: reqDocs.code,
      title: reqDocs.title,
      summary: reqDocRevs.summary,
      excerpt: sql<string>`substring(${reqDocRevs.content} from 1 for 600)`,
      keywords: reqDocRevs.keywords,
      revision: reqDocs.current_revision,
      revisionCode: reqDocRevs.code,
      updatedAt: reqDocs.updated_at,
      moduleCode: modules.code,
    }).from(reqDocs)
      .innerJoin(reqDocRevs, and(eq(reqDocRevs.document_id, reqDocs.id), eq(reqDocRevs.revision, reqDocs.current_revision)))
      .leftJoin(modules, and(eq(modules.id, reqDocs.module_id), eq(modules.status, 'active')))
      .where(and(eq(reqDocs.project_id, projectId), eq(reqDocs.state, 'active')))
      .orderBy(asc(reqDocs.code)).limit(MAX_MATERIALS_PER_KIND + 1),

    await tx.select({
      documentId: archDocs.id,
      objectCode: archDocs.code,
      title: archDocs.title,
      summary: archDocs.summary,
      excerpt: sql<string>`substring(${archDocRevs.notes_markdown} from 1 for 600)`,
      contentKind: archDocRevs.content_kind,
      revision: archDocs.current_revision,
      revisionCode: archDocRevs.code,
      updatedAt: archDocs.updated_at,
    }).from(archDocs)
      .innerJoin(archDocRevs, and(eq(archDocRevs.document_id, archDocs.id), eq(archDocRevs.revision, archDocs.current_revision)))
      .where(eq(archDocs.project_id, projectId))
      .orderBy(asc(archDocs.code)).limit(MAX_MATERIALS_PER_KIND + 1),

    await tx.select({
      documentId: testAssets.id,
      objectCode: testAssets.code,
      title: testAssets.title,
      summary: testAssets.summary,
      excerpt: sql<string>`substring(coalesce(${testAssetRevs.content_json}::jsonb ->> 'content', '') from 1 for 600)`,
      purpose: sql<string>`coalesce(${testAssetRevs.content_json}::jsonb ->> 'purpose', '')`,
      revision: testAssets.current_revision,
      revisionCode: testAssetRevs.code,
      updatedAt: testAssets.updated_at,
    }).from(testAssets)
      .innerJoin(testAssetRevs, and(eq(testAssetRevs.document_id, testAssets.id), eq(testAssetRevs.revision, testAssets.current_revision)))
      .where(and(
        eq(testAssets.project_id, projectId),
        inArray(sql<string>`${testAssetRevs.content_json}::jsonb ->> 'purpose'`, [...DOCUMENT_LIBRARY_TEST_PURPOSES]),
      ))
      .orderBy(asc(testAssets.code)).limit(MAX_MATERIALS_PER_KIND + 1),
  ];

  const truncated = [projectRows, reqRows, archRows, testRows].some(rows => rows.length > MAX_MATERIALS_PER_KIND);
  const items: ActiveMaterialRecord[] = [];
  for (const row of projectRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'project', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.folderCode ? { folderCode: row.folderCode } : {}), extractableText: null,
    });
  }
  for (const row of reqRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'requirement', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.moduleCode ? { moduleCode: row.moduleCode } : {}), keywords: parseKeywords(row.keywords), extractableText: null,
    });
  }
  for (const row of archRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'architecture', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      contentKind: row.contentKind, extractableText: null,
    });
  }
  for (const row of testRows.slice(0, MAX_MATERIALS_PER_KIND)) {
    items.push({
      sourceKind: 'testing', documentId: row.documentId, objectCode: row.objectCode,
      title: plainText(row.title, 256), summary: plainText(row.summary || row.excerpt || row.title, 600),
      revision: row.revision, revisionCode: row.revisionCode, updatedAt: row.updatedAt,
      ...(row.purpose ? { purpose: row.purpose } : {}), extractableText: null,
    });
  }
  return { items, truncated };
}

async function loadExtractionsForMaterials(tx: AccessDb, projectId: bigint, materials: readonly ActiveMaterialRecord[], persistCache: boolean) {
  const byRevision = new Map<string, ExtractedWikiReference[]>();
  if (!materials.length) return byRevision;

  const revisionCodes = materials.map(item => item.revisionCode);
  const cached = await tx.select({
    sourceKind: extractions.source_kind,
    revisionCode: extractions.revision_code,
    linksJson: extractions.links_json,
  }).from(extractions)
    .where(and(eq(extractions.project_id, projectId), inArray(extractions.revision_code, revisionCodes)));

  for (const row of cached) {
    byRevision.set(`${row.sourceKind}:${row.revisionCode}`, Array.isArray(row.linksJson) ? row.linksJson : []);
  }

  const missing = materials.filter(item => !byRevision.has(`${item.sourceKind}:${item.revisionCode}`));
  if (!missing.length) return byRevision;

  // Fetch textual bodies ONLY for uncached current revisions, then persist idempotently for active projects.
  const bodyByKey = new Map<string, string>();
  const missingByKind = (kind: ProjectMaterialSourceKind) => missing.filter(item => item.sourceKind === kind).map(item => item.revisionCode);

  const missingProject = missingByKind('project');
  if (missingProject.length) {
    const rows = await tx.select({ code: projectDocRevs.code, content: sql<string>`substring(${projectDocRevs.content} from 1 for ${MAX_EXTRACT_BODY_CHARS})` })
      .from(projectDocRevs).where(inArray(projectDocRevs.code, missingProject));
    for (const row of rows) bodyByKey.set(`project:${row.code}`, row.content);
  }
  const missingReq = missingByKind('requirement');
  if (missingReq.length) {
    const rows = await tx.select({ code: reqDocRevs.code, content: sql<string>`substring(${reqDocRevs.content} from 1 for ${MAX_EXTRACT_BODY_CHARS})` })
      .from(reqDocRevs).where(inArray(reqDocRevs.code, missingReq));
    for (const row of rows) bodyByKey.set(`requirement:${row.code}`, row.content);
  }
  const missingArch = missingByKind('architecture');
  if (missingArch.length) {
    const rows = await tx.select({ code: archDocRevs.code, content: sql<string>`substring(${archDocRevs.notes_markdown} from 1 for ${MAX_EXTRACT_BODY_CHARS})` })
      .from(archDocRevs).where(inArray(archDocRevs.code, missingArch));
    for (const row of rows) bodyByKey.set(`architecture:${row.code}`, row.content);
  }
  const missingTest = missingByKind('testing');
  if (missingTest.length) {
    const rows = await tx.select({ code: testAssetRevs.code, content: sql<string>`substring(coalesce(${testAssetRevs.content_json}::jsonb ->> 'content', '') from 1 for ${MAX_EXTRACT_BODY_CHARS})` })
      .from(testAssetRevs).where(inArray(testAssetRevs.code, missingTest));
    for (const row of rows) bodyByKey.set(`testing:${row.code}`, row.content);
  }

  const inserts: Array<typeof extractions.$inferInsert> = [];
  for (const item of missing) {
    const cacheKey = `${item.sourceKind}:${item.revisionCode}`;
    const body = bodyByKey.get(cacheKey) ?? '';
    const parsed = extractMaterialWikiReferences(body);
    byRevision.set(cacheKey, parsed);
    if (persistCache) {
      inserts.push({
        project_id: projectId,
        source_kind: item.sourceKind,
        object_code: item.objectCode,
        revision: item.revision,
        revision_code: item.revisionCode,
        links_json: parsed,
      });
    }
  }
  if (inserts.length) {
    await tx.insert(extractions).values(inserts).onConflictDoNothing();
  }
  return byRevision;
}

async function resolveHistoricalRevisionMap(tx: AccessDb, projectId: bigint, unresolvedCodes: readonly string[]) {
  const map = new Map<string, { sourceKind: ProjectMaterialSourceKind; objectCode: string; revision: number }>();
  if (!unresolvedCodes.length) return map;
  const codes = [...new Set(unresolvedCodes)].slice(0, 200);

  const pRows = await tx.select({ revCode: projectDocRevs.code, objectCode: projectDocs.code, revision: projectDocRevs.revision })
    .from(projectDocRevs).innerJoin(projectDocs, eq(projectDocs.id, projectDocRevs.document_id))
    .where(and(eq(projectDocs.project_id, projectId), eq(projectDocs.status, 'active'), inArray(projectDocRevs.code, codes)));
  for (const row of pRows) map.set(row.revCode, { sourceKind: 'project', objectCode: row.objectCode, revision: row.revision });

  const rRows = await tx.select({ revCode: reqDocRevs.code, objectCode: reqDocs.code, revision: reqDocRevs.revision })
    .from(reqDocRevs).innerJoin(reqDocs, eq(reqDocs.id, reqDocRevs.document_id))
    .where(and(eq(reqDocs.project_id, projectId), eq(reqDocs.state, 'active'), inArray(reqDocRevs.code, codes)));
  for (const row of rRows) map.set(row.revCode, { sourceKind: 'requirement', objectCode: row.objectCode, revision: row.revision });

  const aRows = await tx.select({ revCode: archDocRevs.code, objectCode: archDocs.code, revision: archDocRevs.revision })
    .from(archDocRevs).innerJoin(archDocs, eq(archDocs.id, archDocRevs.document_id))
    .where(and(eq(archDocs.project_id, projectId), inArray(archDocRevs.code, codes)));
  for (const row of aRows) map.set(row.revCode, { sourceKind: 'architecture', objectCode: row.objectCode, revision: row.revision });

  const tRows = await tx.select({ revCode: testAssetRevs.code, objectCode: testAssets.code, revision: testAssetRevs.revision })
    .from(testAssetRevs).innerJoin(testAssets, eq(testAssets.id, testAssetRevs.document_id))
    .where(and(eq(testAssets.project_id, projectId), inArray(testAssetRevs.code, codes)));
  for (const row of tRows) map.set(row.revCode, { sourceKind: 'testing', objectCode: row.objectCode, revision: row.revision });

  return map;
}

async function buildProjectGraph(
  tx: Tx,
  actor: Actor,
  capability: 'read' | 'write' = 'read',
  options: { respectExperienceRecallPolicy?: boolean } = {},
) {
  const { project, principal, canWrite } = await authorize(tx, actor, capability);
  const rootKey = `root:project:${project.code}`;
  const nodes: ProjectWikiNode[] = [];
  const edges: ProjectWikiEdge[] = [];
  const edgeKeys = new Set<string>();
  const nodeMap = new Map<string, ProjectWikiNode>();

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
    if (edgeKeys.has(dedupe)) return;
    edgeKeys.add(dedupe);
    edges.push(edge);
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
  const { items: materials, truncated: materialsTruncated } = await loadActiveMaterials(tx, project.id);
  const archFolderKey = systemFolderCode.get('architecture') ? `folder:${systemFolderCode.get('architecture')}` : rootKey;
  const testFolderKey = systemFolderCode.get('testing') ? `folder:${systemFolderCode.get('testing')}` : rootKey;

  const materialByCode = new Map<string, ProjectWikiNode>();
  const materialByKindCode = new Map<string, ProjectWikiNode>();
  const nodeByCitation = new Map<string, ProjectWikiNode>();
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

    materialByCode.set(item.objectCode, node);
    materialByKindCode.set(`${item.sourceKind}:${item.objectCode}`, node);
    nodeByCitation.set(item.revisionCode, node);
    if (item.sourceKind === 'requirement') reqDocNodeById.set(item.documentId, node);

    const normTitle = normalizeTitle(item.title);
    if (normTitle) {
      materialByTitle.set(normTitle, materialByTitle.has(normTitle) ? 'ambiguous' : node);
    }
  }

  // L2 shared memory decisions / discussions (verified through authoritative readSources)
  const decisionCandidates = await tx.select({
    source: sql<string>`coalesce(${topicEntries.code}, ${fragments.code})`,
    fragmentId: fragments.id,
    adoptedFromId: fragments.adopted_from_id,
    topicId: receipts.topic_id,
  }).from(fragments)
    .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
    .leftJoin(topicEntries, eq(topicEntries.id, fragments.entry_id))
    .where(and(
      eq(receipts.project_id, project.id),
      ne(fragments.state, 'preference'),
      isNull(fragments.withdrawn_at),
      sql`not exists(select 1 from memory_fragments next where next.supersedes_id = ${fragments.id})`,
    ))
    .orderBy(desc(fragments.id)).limit(MAX_SHARED_DECISIONS + 1);

  const decisionsTruncated = decisionCandidates.length > MAX_SHARED_DECISIONS;
  const candidateSlice = decisionCandidates.slice(0, MAX_SHARED_DECISIONS);
  const candidateMeta = new Map(candidateSlice.map(row => [row.source, row]));
  const fragmentIdToDecisionKey = new Map<bigint, string>();
  const decisionTopicLinks: Array<{ decisionKey: string; state: 'discussed' | 'confirmed'; topicId: bigint }> = [];
  const nestedDb = tx as unknown as Db;
  const sourceReader = createMemorySliceUseCases(nestedDb);
  const readableDecisions: Array<{
    source: string; state: 'discussed' | 'confirmed'; text: string;
    topicCode?: string; requirementCode?: string; sourceRevision?: number;
  }> = [];

  for (let offset = 0; offset < candidateSlice.length; offset += 40) {
    const batch = candidateSlice.slice(offset, offset + 40).map(row => row.source);
    if (!batch.length) continue;
    for (const row of await sourceReader.readSources({ ...actor, sources: batch })) {
      if (row.scope === 'project' && (row.state === 'discussed' || row.state === 'confirmed')) {
        readableDecisions.push({
          source: row.source,
          state: row.state,
          text: row.text,
          ...('topicCode' in row && row.topicCode ? { topicCode: row.topicCode } : {}),
          ...('requirementCode' in row && row.requirementCode ? { requirementCode: row.requirementCode } : {}),
          ...('sourceRevision' in row && row.sourceRevision !== null ? { sourceRevision: row.sourceRevision } : {}),
        });
      }
    }
  }

  if (readableDecisions.length) {
    const clusterKey = 'cluster:decisions';
    addNode({
      key: clusterKey, kind: 'memory_cluster', code: 'decisions', title: '议题讨论与已确认方案',
      summary: '项目协作记忆中当前有效的讨论记录与已确认方案', state: 'structure', parentKey: rootKey,
    });
    addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });

    for (const item of readableDecisions) {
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
      nodeByCitation.set(item.source, node);
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });

      const meta = candidateMeta.get(item.source);
      if (meta) {
        fragmentIdToDecisionKey.set(meta.fragmentId, key);
        if (meta.topicId !== null) decisionTopicLinks.push({ decisionKey: key, state: item.state, topicId: meta.topicId });
      }
    }

    // Adopted-from links between confirmed & discussed fragments
    for (const row of candidateSlice) {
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

  // L2 project-scoped troubleshooting experiences (latest unwithdrawn revision)
  // Agent graph queries honor the project's experience_recall_enabled pause toggle before edge/neighbor computation.
  const includeExperiences = !options.respectExperienceRecallPolicy || project.experienceRecallEnabled;
  const expRows = includeExperiences
    ? await tx.select({
      experienceId: experiences.id,
      experienceCode: experiences.code,
      revisionId: expRevs.id,
      revision: expRevs.revision,
      revisionCode: expRevs.code,
      state: expRevs.state,
      conditions: expRevs.conditions,
      recommendation: expRevs.recommendation,
      observation: expRevs.observation,
      createdAt: expRevs.created_at,
    }).from(experiences)
      .innerJoin(expRevs, and(
        eq(expRevs.experience_id, experiences.id),
        eq(expRevs.revision, sql<number>`(select max(mr.revision) from memory_experience_revisions mr where mr.experience_id = ${experiences.id})`),
      ))
      .where(and(eq(experiences.project_id, project.id), eq(experiences.scope, 'project'), ne(expRevs.state, 'withdrawn')))
      .orderBy(desc(experiences.id)).limit(MAX_EXPERIENCES + 1)
    : [];

  const experiencesTruncated = expRows.length > MAX_EXPERIENCES;
  const activeExps = expRows.slice(0, MAX_EXPERIENCES);
  const expEvidenceRows = activeExps.length
    ? await tx.select({
      revisionId: expEvidence.revision_id,
      kind: expEvidence.kind,
      source: expEvidence.source,
      quote: expEvidence.quote,
      outcome: expEvidence.outcome,
    }).from(expEvidence).where(inArray(expEvidence.revision_id, activeExps.map(item => item.revisionId)))
    : [];

  if (activeExps.length) {
    const clusterKey = 'cluster:experiences';
    addNode({
      key: clusterKey, kind: 'memory_cluster', code: 'experiences', title: '项目排障经验',
      summary: '按独立实测证据分级的项目共享排障与操作经验', state: 'structure', parentKey: rootKey,
    });
    addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });

    const expKeyByRevisionId = new Map<bigint, string>();
    for (const row of activeExps) {
      const key = `experience:${row.experienceCode}`;
      expKeyByRevisionId.set(row.revisionId, key);
      const cond = row.conditions;
      const title = `${cond.system} (${cond.version}): ${plainText(cond.symptom, 80)}`;
      const summary = plainText(`建议：${row.recommendation}${row.observation ? ` 观察：${row.observation}` : ''}`, 600);
      addNode({
        key,
        kind: 'project_experience',
        code: row.experienceCode,
        title: plainText(title, 256),
        summary,
        state: row.state === 'withdrawn' ? 'needs_review' : row.state,
        revision: row.revision,
        sourceCitation: row.revisionCode,
        parentKey: clusterKey,
        updatedAt: row.createdAt.toISOString(),
      });
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });
    }

    for (const ev of expEvidenceRows) {
      if (ev.kind !== 'memory') continue;
      const expKey = expKeyByRevisionId.get(ev.revisionId);
      const targetNode = nodeByCitation.get(ev.source) ?? materialByCode.get(ev.source);
      if (expKey && targetNode) {
        const relationType: ProjectWikiRelationType = ev.outcome === 'contradict' ? 'contradicts' : 'supports';
        addEdge({
          id: `e:ev:${expKey}->${targetNode.key}:${relationType}`,
          source: expKey,
          target: targetNode.key,
          origin: 'extracted',
          relationType,
          excerpt: plainText(ev.quote, 160),
        });
      }
    }
  }

  // L2 active evolution digests
  const digestRows = await tx.select({
    code: digests.code, summaryText: digests.summary_text, citedSources: digests.cited_sources,
    periodStart: digests.period_start, periodEnd: digests.period_end, createdAt: digests.created_at,
  }).from(digests).where(and(eq(digests.project_id, project.id), eq(digests.active, true)))
    .orderBy(desc(digests.id)).limit(MAX_DIGESTS + 1);

  const digestsTruncated = digestRows.length > MAX_DIGESTS;
  const activeDigests = digestRows.slice(0, MAX_DIGESTS);
  if (activeDigests.length) {
    const clusterKey = 'cluster:digests';
    addNode({
      key: clusterKey, kind: 'memory_cluster', code: 'digests', title: '项目演进摘要',
      summary: '强制 [source: CODE] 引用守恒的项目阶段性演进摘要', state: 'structure', parentKey: rootKey,
    });
    addEdge({ id: `h:${rootKey}->${clusterKey}`, source: rootKey, target: clusterKey, origin: 'hierarchy', relationType: 'contains' });

    for (const row of activeDigests) {
      const key = `digest:${row.code}`;
      const period = `${row.periodStart.toISOString().slice(0, 10)} ~ ${row.periodEnd.toISOString().slice(0, 10)}`;
      addNode({
        key,
        kind: 'project_digest',
        code: row.code,
        title: `演进摘要 (${period})`,
        summary: plainText(row.summaryText, 600),
        state: 'digest',
        sourceCitation: row.code,
        parentKey: clusterKey,
        updatedAt: row.createdAt.toISOString(),
      });
      addEdge({ id: `h:${clusterKey}->${key}`, source: clusterKey, target: key, origin: 'hierarchy', relationType: 'contains' });
      for (const cited of parseCitedSources(row.citedSources)) {
        const targetNode = nodeByCitation.get(cited) ?? materialByCode.get(cited);
        if (targetNode) {
          addEdge({ id: `e:digest:${key}->${targetNode.key}`, source: key, target: targetNode.key, origin: 'extracted', relationType: 'summarizes' });
        }
      }
    }
  }

  // Resolve extracted markdown Wiki links & citations (cached per immutable revision)
  const extractedByRev = await loadExtractionsForMaterials(tx, project.id, materials, project.status === 'active');
  const unresolvedRevCodes: string[] = [];
  for (const item of materials) {
    const refs = extractedByRev.get(`${item.sourceKind}:${item.revisionCode}`) ?? [];
    for (const ref of refs) {
      if (ref.targetKind === 'code' && !nodeByCitation.has(ref.target) && !materialByCode.has(ref.target)) {
        unresolvedRevCodes.push(ref.target);
      }
    }
  }
  const historicalMap = await resolveHistoricalRevisionMap(tx, project.id, unresolvedRevCodes);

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
        targetNode = nodeByCitation.get(ref.target) ?? materialByCode.get(ref.target);
        if (!targetNode) {
          const hist = historicalMap.get(ref.target);
          if (hist) {
            targetNode = materialByKindCode.get(`${hist.sourceKind}:${hist.objectCode}`);
            historicalRevision = hist.revision;
          }
        }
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
    digests: activeDigests.length,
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
    truncated: materialsTruncated || decisionsTruncated || experiencesTruncated || digestsTruncated,
    observedAt: new Date().toISOString(),
  };

  return { view, project, principal, nodeMap };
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

  async function queryProjectGraph(cmd: Actor & ProjectWikiGraphQueryInput): Promise<ProjectWikiGraphQueryView> {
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
      const { view, nodeMap } = await buildProjectGraph(
        tx,
        { principalCode: cmd.principalCode, projectCode: cmd.projectCode },
        'read',
        { respectExperienceRecallPolicy: true },
      );

      // Locate seed nodes strictly inside the ACL-filtered visible set.
      let seeds: ProjectWikiNode[] = [];
      if (input.nodeKey) {
        const hit = nodeMap.get(input.nodeKey);
        if (hit) seeds = [hit];
      } else if (input.path) {
        const hit = view.nodes.find(node => node.path === input.path);
        if (hit) seeds = [hit];
      } else if (input.sourceCitation) {
        const hit = view.nodes.find(node => node.sourceCitation === input.sourceCitation || node.code === input.sourceCitation);
        if (hit) seeds = [hit];
      } else if (input.query) {
        const needle = input.query.toLowerCase();
        seeds = view.nodes
          .filter(node => node.kind !== 'project_root' && node.kind !== 'memory_cluster')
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
      const keptNeighbors = allNeighbors.slice(0, input.limit);
      const keptKeys = new Set<string>([...seedKeys, ...keptNeighbors.map(item => item.node.key)]);
      const subgraphEdges = eligibleEdges.filter(edge => keptKeys.has(edge.source) && keptKeys.has(edge.target));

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
      const [updated] = await tx.update(wikiLinks).set({
        relation_type: nextRelation,
        note: nextNote,
        ...(input.verifyRevisions ? {
          source_observed_revision: sourceNode?.revision ?? row.source_observed_revision,
          target_observed_revision: targetNode?.revision ?? row.target_observed_revision,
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
        )).limit(1).for('share');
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
        experienceId: experiences.id,
        experienceCode: experiences.code,
        projectId: projects.id,
        projectCode: projects.code,
        projectName: projects.name,
        projectStatus: projects.status,
        revisionId: expRevs.id,
        revision: expRevs.revision,
        revisionCode: expRevs.code,
        state: expRevs.state,
        conditions: expRevs.conditions,
        recommendation: expRevs.recommendation,
        observation: expRevs.observation,
        createdAt: expRevs.created_at,
      }).from(experiences)
        .innerJoin(projects, eq(projects.id, experiences.project_id))
        .innerJoin(expRevs, and(
          eq(expRevs.experience_id, experiences.id),
          eq(expRevs.revision, sql<number>`(select max(mr.revision) from memory_experience_revisions mr where mr.experience_id = ${experiences.id})`),
        ))
        .where(and(eq(experiences.owner_id, principal.id), eq(experiences.scope, 'personal'), ne(expRevs.state, 'withdrawn')))
        .orderBy(desc(experiences.id)).limit(MAX_PERSONAL_ITEMS + 1);

      const expTruncated = pExpRows.length > MAX_PERSONAL_ITEMS;
      const activePersonalExps = pExpRows.slice(0, MAX_PERSONAL_ITEMS);

      // Resolve one-way project reference jump targets ONLY for projects where principal still has active read access
      const pEvRows = activePersonalExps.length
        ? await tx.select({
          revisionId: expEvidence.revision_id,
          kind: expEvidence.kind,
          source: expEvidence.source,
          quote: expEvidence.quote,
          outcome: expEvidence.outcome,
        }).from(expEvidence).where(inArray(expEvidence.revision_id, activePersonalExps.map(r => r.revisionId)))
        : [];

      const evByRev = new Map<bigint, typeof pEvRows>();
      for (const ev of pEvRows) {
        const list = evByRev.get(ev.revisionId) ?? [];
        list.push(ev);
        evByRev.set(ev.revisionId, list);
      }

      // Cache per-project lookup maps for readable projects referenced by personal experiences
      const projectTargetLookup = new Map<bigint, Map<string, { nodeKey: string; title: string; path?: string; sourceKind?: ProjectMaterialSourceKind }>>();
      const readableProjectIds = [...new Set(activePersonalExps
        .filter(exp => visibleIds.has(exp.projectId) && exp.projectStatus === 'active')
        .map(exp => exp.projectId))];
      for (const pid of readableProjectIds) {
        const { items } = await loadActiveMaterials(tx, pid);
        const lookup = new Map<string, { nodeKey: string; title: string; path?: string; sourceKind?: ProjectMaterialSourceKind }>();
        for (const m of items) {
          const entry = { nodeKey: `material:${m.sourceKind}:${m.objectCode}`, title: m.title, path: `${m.sourceKind}/${m.objectCode}.md`, sourceKind: m.sourceKind };
          lookup.set(m.revisionCode, entry);
          lookup.set(m.objectCode, entry);
        }
        const sharedRows = await tx.select({
          source: sql<string>`coalesce(${topicEntries.code}, ${fragments.code})`,
          state: fragments.state,
          text: fragments.text,
        }).from(fragments)
          .innerJoin(receipts, eq(receipts.id, fragments.receipt_id))
          .leftJoin(topicEntries, eq(topicEntries.id, fragments.entry_id))
          .where(and(
            eq(receipts.project_id, pid),
            ne(fragments.state, 'preference'),
            isNull(fragments.withdrawn_at),
            sql`not exists(select 1 from memory_fragments next where next.supersedes_id = ${fragments.id})`,
          )).limit(200);
        for (const row of sharedRows) {
          lookup.set(row.source, {
            nodeKey: `decision:${row.source}`,
            title: `${row.state === 'confirmed' ? '已确认方案' : '讨论记录'} · ${plainText(row.text, 64)}`,
          });
        }
        projectTargetLookup.set(pid, lookup);
      }

      const projectGroups = new Map<string, { projectCode: string; projectName: string; key: string }>();
      const safeProjectDisplayName = (projectId: bigint, liveName: string) => visibleIds.has(projectId) ? liveName : '历史项目';
      const ensureProjectGroup = (projectId: bigint, projectCode: string, liveProjectName: string) => {
        const existing = projectGroups.get(projectCode);
        if (existing) return existing.key;
        const canSeeProject = visibleIds.has(projectId);
        const displayName = canSeeProject ? liveProjectName : '历史项目';
        const key = `personal-group:project:${projectCode}`;
        projectGroups.set(projectCode, { projectCode, projectName: displayName, key });
        addNode({
          key,
          kind: 'personal_group_project',
          code: projectCode,
          title: displayName,
          summary: canSeeProject
            ? `项目「${displayName}」下的个人偏好与个人排障经验`
            : '当前无访问权限的历史项目个人记忆分组（仅保留本人记录，不展示项目实时元数据）',
          parentKey: rootKey,
          state: 'structure',
          projectCode,
          projectName: displayName,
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
            projectName: safeProjectDisplayName(pref.projectId, pref.projectName),
            revision: pref.revision,
            sourceCitation: pref.code,
            reviewNeeded: isMemoryReviewNeeded(pref.lastVerifiedAt),
            updatedAt: pref.createdAt.toISOString(),
          });
          addEdge(globalKey, key);
        }
      }

      for (const pref of projectPrefs) {
        const displayName = safeProjectDisplayName(pref.projectId, pref.projectName);
        const groupKey = ensureProjectGroup(pref.projectId, pref.projectCode, pref.projectName);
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
          projectName: displayName,
          revision: pref.revision,
          sourceCitation: pref.code,
          reviewNeeded: isMemoryReviewNeeded(pref.lastVerifiedAt),
          updatedAt: pref.createdAt.toISOString(),
        });
        addEdge(groupKey, key);
      }

      for (const exp of activePersonalExps) {
        const displayName = safeProjectDisplayName(exp.projectId, exp.projectName);
        const groupKey = ensureProjectGroup(exp.projectId, exp.projectCode, exp.projectName);
        const key = `personal_experience:${exp.experienceCode}`;
        const canReadProject = visibleIds.has(exp.projectId) && exp.projectStatus === 'active';
        const lookup = projectTargetLookup.get(exp.projectId);
        const refs: PersonalExperienceProjectRef[] = [];

        for (const ev of evByRev.get(exp.revisionId) ?? []) {
          if (!canReadProject) {
            refs.push({
              projectCode: exp.projectCode,
              projectName: displayName,
              source: ev.source,
              kind: ev.kind,
              outcome: ev.outcome,
              quote: '',
              readable: false,
            });
            continue;
          }
          if (ev.kind === 'memory') {
            const target = lookup?.get(ev.source);
            refs.push({
              projectCode: exp.projectCode,
              projectName: displayName,
              source: ev.source,
              kind: 'memory',
              outcome: ev.outcome,
              quote: target ? plainText(ev.quote, 200) : '',
              readable: Boolean(target),
              ...(target ? {
                nodeKey: target.nodeKey,
                title: target.title,
                ...(target.path ? { path: target.path } : {}),
                ...(target.sourceKind ? { sourceKind: target.sourceKind } : {}),
              } : {}),
            });
          } else {
            const [res] = await tx.select({ title: testExecutions.title, caseCode: testExecutionResults.case_code })
              .from(testExecutionResults).innerJoin(testExecutions, eq(testExecutions.id, testExecutionResults.execution_id))
              .where(and(eq(testExecutions.project_id, exp.projectId), eq(testExecutionResults.code, ev.source))).limit(1);
            refs.push({
              projectCode: exp.projectCode,
              projectName: displayName,
              source: ev.source,
              kind: 'test_result',
              outcome: ev.outcome,
              quote: res ? plainText(ev.quote, 200) : '',
              readable: Boolean(res),
              ...(res ? { title: `${res.title} (${res.caseCode})` } : {}),
            });
          }
        }

        const cond = exp.conditions;
        addNode({
          key,
          kind: 'personal_experience',
          code: exp.experienceCode,
          title: plainText(`${cond.system} (${cond.version}): ${cond.symptom}`, 256),
          summary: plainText(`建议：${exp.recommendation}${exp.observation ? ` 观察：${exp.observation}` : ''}`, 600),
          parentKey: groupKey,
          state: exp.state === 'withdrawn' ? 'needs_review' : exp.state,
          applicability: 'project',
          projectCode: exp.projectCode,
          projectName: displayName,
          revision: exp.revision,
          sourceCitation: exp.revisionCode,
          updatedAt: exp.createdAt.toISOString(),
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
          personalExperiences: activePersonalExps.length,
          projects: projectGroups.size,
        },
        truncated: prefTruncated || expTruncated,
        observedAt: new Date().toISOString(),
      };
    });
  }

  return {
    getProjectGraph,
    queryProjectGraph,
    createLink,
    updateLink,
    deleteLink,
    getPersonalGraph,
  };
}
