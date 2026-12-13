import { DomainError } from '@team-synergy/domain';
import { unwrapApiResult, type createApiClient } from './api-client.js';
import {
  projectHomeDocuments,
  type HandoffDocumentContext,
  type RemoteHandoffDocumentSummary,
  type RemoteHandoffFolder,
  type RemoteHomeDocument,
  type RemoteProjectDocument,
  type RemoteProjectHome,
  type RemoteRequirementDocument,
  type RemoteRequirementDocumentSummary,
} from './pack.js';

type Api = ReturnType<typeof createApiClient>;
type Body = { title?: string; summary?: string; content?: string; truncated?: boolean; content_truncated?: boolean; is_excerpt?: boolean };
type Revision = Body & { revision: number };

export async function loadTaskMaterials(api: Api, current: Record<string, unknown>, projectCode: string) {
  const home = await readProjectHome(api, projectCode);
  const projectDocument: RemoteProjectDocument = { project_code: projectCode, title: home.overview?.title ?? '项目说明',
    content: home.overview?.content ?? '', revision: home.overview?.revision ?? 0 };
  const documents = unwrapApiResult(await api.listRequirementDocuments(projectCode)) as unknown as RemoteRequirementDocumentSummary[];
  const handoff = await fetchHandoffContext(api, home);
  const requirements = { documents, ...await collectLinkedRequirementDocuments(api, current, projectCode) };
  return { projectDocument, handoff, requirements };
}

// The detail endpoints can include the entire document history. Bound aggregate memory and
// avoid bursting one HTTP request per document while preserving the server's display order.
async function collect<T, R>(items: T[], load: (item: T) => Promise<R>): Promise<R[]> {
  const limit = 4;
  const values: R[] = [];
  for (let offset = 0; offset < items.length; offset += limit) {
    values.push(...await Promise.all(items.slice(offset, offset + limit).map(load)));
  }
  return values;
}

function complete(item: Body | undefined): boolean {
  return Boolean(item && typeof item.content === 'string' && item.content.trim()
    && !item.truncated && !item.content_truncated && !item.is_excerpt);
}

function unavailable(code: string, revision?: number): never {
  throw new DomainError('task_document_revision_unavailable',
    `无法读取文档 ${code} ${revision ? 'r' + revision + ' ' : ''}的完整正文。请核对项目、版本和访问权限后重试。`,
    { document_code: code, revision });
}

function readVersion(detail: Record<string, unknown>, project: string, code: string, expected?: number) {
  const revision = expected ?? detail.current_revision;
  if ((detail.document_code ?? detail.code ?? detail.document_id) !== code
    || (detail.project_code !== undefined && detail.project_code !== project)
    || (detail.selected_revision !== undefined && detail.selected_revision !== revision)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) unavailable(code, expected);
  // Older servers ignore the selector and return the latest body plus historical revisions.
  const historical: Body | undefined = Array.isArray(detail.revisions)
    ? detail.revisions.find((entry: Revision) => entry?.revision === revision)
    : undefined;
  const direct: Body | undefined = (detail.selected_revision ?? detail.current_revision) === revision ? detail : undefined;
  const version = complete(historical) ? historical : direct;
  if (!version?.content || !complete(version)) unavailable(code, revision);
  return { current_revision: revision, content: version.content,
    ...(typeof version.title === 'string' ? { title: version.title } : {}),
    summary: typeof version.summary === 'string' ? version.summary : '' };
}

function homeSources(home: RemoteProjectHome, standardsOnly = false) {
  const docs = new Map<string, RemoteHomeDocument>();
  const roles = standardsOnly ? projectHomeDocuments(home, 'standards')
    : [home.overview, home.guide, ...projectHomeDocuments(home, 'standards')];
  for (const doc of roles) {
    if (!doc) continue;
    const known = docs.get(doc.document_code);
    if (known && known.revision !== doc.revision) unavailable(doc.document_code, doc.revision);
    if (!known || !complete(known)) docs.set(doc.document_code, doc);
  }
  return docs;
}

/** The project home normally includes complete, pinned bodies. Resolve partial older responses once per revision. */
export async function readProjectHome(api: Api, projectCode: string, standardsOnly = false): Promise<RemoteProjectHome> {
  const home = unwrapApiResult(await api.getProjectHome(projectCode)) as unknown as RemoteProjectHome;
  if (home.project_code !== projectCode) throw new DomainError('project_binding_mismatch', '项目首页与本机绑定不一致');
  const docs = homeSources(home, standardsOnly);
  const missing = [...docs.values()].filter(doc => !complete(doc));
  await collect(missing, async doc => {
    const detail = unwrapApiResult(await api.getHandoffDocument(doc.document_code));
    const { content } = readVersion(detail, projectCode, doc.document_code, doc.revision);
    docs.set(doc.document_code, { ...doc, content });
  });
  const resolved = (doc: RemoteHomeDocument) => docs.get(doc.document_code) ?? doc;
  return { ...home, overview: home.overview && resolved(home.overview), guide: home.guide && resolved(home.guide),
    standards: projectHomeDocuments(home, 'standards').map(resolved) };
}

export async function fetchHandoffContext(api: Api, home: RemoteProjectHome): Promise<HandoffDocumentContext> {
  const library = unwrapApiResult(await api.listHandoffLibrary(home.project_code));
  const folders = Array.isArray(library.folders)
    ? library.folders.filter((item): item is RemoteHandoffFolder => typeof item === 'object' && item !== null)
    : [];
  const summaries = new Map<string, RemoteHandoffDocumentSummary>();
  if (Array.isArray(library.documents)) {
    for (const item of library.documents) {
      if (item?.status !== 'active' || (item.source_kind && item.source_kind !== 'project')) continue;
      summaries.set(item.document_code, item);
    }
  }
  const pinned = homeSources(home);
  const documents = await collect([...summaries.values()], async summary => {
    const doc = pinned.get(summary.document_code);
    if (doc) return { ...summary, ...doc, current_revision: doc.revision };
    const detail = unwrapApiResult(await api.getHandoffDocument(summary.document_code));
    return { ...summary, ...readVersion(detail, home.project_code, summary.document_code, summary.current_revision) };
  });
  return { folders, documents, home };
}

export async function collectLinkedRequirementDocuments(api: Api, current: Record<string, unknown>, project: string) {
  const pins = new Map<string, number | undefined>();
  const changed = new Set<string>();
  const unpinned = new Set<string>();
  function link(code: unknown, revision: unknown) {
    if (typeof code !== 'string' || !code) return;
    const known = pins.get(code);
    if (revision !== null && revision !== undefined) {
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) unavailable(code);
      if (known !== undefined && known !== revision) {
        throw new DomainError('task_document_revision_conflict', `任务对同一文档 ${code} 指定了不同版本，请先核对需求关联。`);
      }
      pins.set(code, revision);
    } else {
      if (revision === null) unpinned.add(code);
      if (!pins.has(code)) pins.set(code, undefined);
    }
  }

  const missing = new Map<string, unknown>();
  if (Array.isArray(current.linked_requirements) && current.linked_requirements.length) {
    for (const item of current.linked_requirements) {
      if (!item || typeof item !== 'object') continue;
      link(item.document_code, item.source_document_revision);
      if (item.document_source_changed && typeof item.document_code === 'string') changed.add(item.document_code);
      if (item.document_code === undefined && typeof item.requirement_code === 'string') {
        missing.set(item.requirement_code, item.source_document_revision);
      }
    }
  } else {
    const code = current.requirement_code ?? current.requirement_id;
    if (typeof code === 'string' && !current.requirement_document_code) missing.set(code, current.source_document_revision);
  }
  link(current.requirement_document_code, current.source_document_revision);
  const lookups = await collect([...missing], async ([code, revision]) => {
    const item = unwrapApiResult(await api.getRequirement(code));
    return { code: item.document_code ?? item.document_id, revision };
  });
  for (const item of lookups) link(item.code, item.revision);
  const relatedList = await collect([...pins], async ([code, revision]): Promise<RemoteRequirementDocument> => {
    const detail = unwrapApiResult(await api.getRequirementDocument(code, revision ? { project, revision } : undefined));
    const selected = readVersion(detail, project, code, revision);
    const { revisions: _revisions, linked_requirements: _links, outline: _outline, ...metadata } = detail;
    return { ...metadata as unknown as RemoteRequirementDocument, ...selected, source_document_revision: revision ?? null,
      also_linked_without_revision: Boolean(revision && unpinned.has(code)),
      document_source_changed: changed.has(code) || (revision !== undefined && detail.current_revision !== revision) };
  });
  return { related: relatedList[0] ?? null, relatedList };
}
