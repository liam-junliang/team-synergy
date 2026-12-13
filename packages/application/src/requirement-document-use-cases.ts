import { writeProjectModule, writeRequirementDocument } from './intake-entity-writers.js';
import { lockAggregate } from './aggregate-lock.js';
import { outlineOf, summaryOf, requirementRevisionTitle, type RequirementDocumentOutlineItem } from './document-text.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { assertProjectAccess, effectiveProjectMember, isProjectManager, type AccessDb } from './project-access.js';
import { and, asc, desc, eq, exists, getTableColumns, ilike, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import { ensureProjectSystemFolders } from './project-document-folders.js';
import {
  codeCondition,
  createPublicCode,
  findProjectByCode,
  findRequirementDocumentByCode,
  findUserByCode,
} from './public-code.js';

export const REQUIREMENT_DOCUMENT_STATUSES = ['active', 'archived'] as const;
export type RequirementDocumentStatus = (typeof REQUIREMENT_DOCUMENT_STATUSES)[number];

export type { RequirementDocumentOutlineItem } from './document-text.js';

export interface RequirementDocumentSummary {
  document_code: string;
  project_code: string;
  module_code: string | null;
  module_name: string | null;
  module_key: string;
  title: string;
  state: RequirementDocumentStatus;
  current_revision: number;
  owner_principal_code: string;
  summary: string;
  keywords: string[];
  updated_at: string;
}

export interface RequirementDocumentRevision {
  revision_code: string;
  revision: number;
  /** A name is available only for captured revisions and the actual current head. */
  title?: string;
  summary: string;
  content: string;
  keywords: string[];
  change_summary: string;
  created_by_user_code: string;
  created_at: string;
}

export interface LinkedRequirementSummary {
  requirement_code: string;
  title: string;
  state: string;
  current_revision: number;
  module_code: string | null;
  module_name: string | null;
}

export interface RequirementDocumentDetail extends RequirementDocumentSummary {
  selected_revision?: number;
  content: string;
  change_summary: string;
  outline: RequirementDocumentOutlineItem[];
  revisions: RequirementDocumentRevision[];
  linked_requirements: LinkedRequirementSummary[];
  can_edit: boolean;
}

export type RequirementDocumentMetadataDetail = Omit<RequirementDocumentDetail, 'revisions'> & {
  revisions: Omit<RequirementDocumentRevision, 'content'>[];
};

type DocumentRow = typeof schema.requirementDocuments.$inferSelect;
type RevisionRow = typeof schema.requirementDocumentRevisions.$inferSelect;
type MemberRow = typeof schema.members.$inferSelect;
type ModuleRow = typeof schema.projectModules.$inferSelect;

function normalizeKeywords(keywords: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const keyword of keywords) {
    const value = keyword.trim();
    const key = value.toLocaleLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function parseKeywords(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? normalizeKeywords(value.filter((item): item is string => typeof item === 'string')) : [];
  } catch {
    return [];
  }
}

function canAuthor(document: DocumentRow, member: Pick<MemberRow, 'role'> | undefined, principalId: bigint): boolean {
  return Boolean(member && member.role !== 'viewer' && (isProjectManager(member.role) || document.owner_principal_id === principalId));
}

async function findModuleByCompat(db: AccessDb, projectId: bigint, identifier: string) {
  const trimmed = identifier.trim();
  if (!trimmed) return undefined;
  const match = codeCondition(schema.projectModules, trimmed);
  const [byCode] = match ? await db.select().from(schema.projectModules)
    .where(and(eq(schema.projectModules.project_id, projectId), match)).limit(1) : [];
  if (byCode) return byCode;
  const [byName] = await db.select().from(schema.projectModules).where(and(
    eq(schema.projectModules.project_id, projectId),
    eq(sql`upper(${schema.projectModules.name})`, trimmed.toLocaleUpperCase()),
  )).limit(1);
  return byName;
}

async function resolveCompatModule(tx: AccessDb, scope: Parameters<typeof writeProjectModule>[1], moduleCode?: string, moduleKey?: string) {
  const moduleIdentifier = moduleCode?.trim() || moduleKey?.trim() || '';
  const module = await findModuleByCompat(tx, scope.projectId, moduleIdentifier);
  if (module) return module;
  if (!moduleCode && moduleKey?.trim()) return writeProjectModule(tx, scope, { name: moduleKey.trim().toLocaleUpperCase() });
  throw new DomainError('module_not_found', `功能模块不存在：${moduleIdentifier}`);
}

async function lockDocumentWrite(tx: AccessDb, projectId: bigint, principalId: bigint) {
  // Acquire the material fence used by the document triggers before any row locks.
  await lockAggregate(tx, 'project', projectId);
  await lockProjectWriteRows(tx, projectId, principalId);
  return assertProjectAccess(tx, projectId, principalId, 'write');
}

type SummarySource = {
  document: DocumentRow;
  module: Pick<ModuleRow, 'code' | 'name'> | null;
  projectCode: string;
  ownerCode: string | null;
};

function toSummary(source: SummarySource, revision: Pick<RevisionRow, 'summary' | 'keywords'>): RequirementDocumentSummary {
  const { document, projectCode, module, ownerCode } = source;
  return {
    document_code: document.code,
    project_code: projectCode,
    module_code: module?.code ?? null,
    module_name: module?.name ?? null,
    module_key: document.module_key,
    title: document.title,
    state: document.state,
    current_revision: document.current_revision,
    owner_principal_code: ownerCode ?? '',
    summary: revision.summary,
    keywords: parseKeywords(revision.keywords),
    updated_at: document.updated_at,
  };
}

function toRevision(row: RevisionRow, authorCode: string | null, document: DocumentRow): RequirementDocumentRevision {
  const title = requirementRevisionTitle(document, row);
  return {
    revision_code: row.code,
    revision: row.revision,
    ...(title === undefined ? {} : { title }),
    summary: row.summary,
    content: row.content,
    keywords: parseKeywords(row.keywords),
    change_summary: row.change_summary,
    created_by_user_code: authorCode ?? '',
    created_at: row.created_at,
  };
}

export function createRequirementDocumentUseCases(db: Db) {
  const { requirementDocuments: documents, requirementDocumentRevisions: revisions, users, projects,
    projectModules: modules, requirements, features } = schema;
  const moduleFields = { code: modules.code, name: modules.name };
  const documentModule = and(eq(modules.id, documents.module_id), eq(modules.project_id, documents.project_id));
  const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

  async function createDocument(cmd: {
    projectCode: string;
    moduleCode?: string;
    moduleKey?: string;
    title: string;
    summary?: string;
    content: string;
    keywords?: string[];
    principalCode: string;
  }): Promise<TaskResult<RequirementDocumentSummary>> {
    try {
      const [project, principal] = await Promise.all([
        findProjectByCode(db, cmd.projectCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!project) return fail(new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));

      const title = cmd.title.trim();
      const content = cmd.content.replace(/\r\n/g, '\n').trim();
      const keywords = normalizeKeywords(cmd.keywords ?? []);
      const summary = cmd.summary?.trim() || summaryOf(content, title);
      if (!title) return fail(new DomainError('requirement_document_title_required', '需求文档标题不能为空'));
      if (!summary) return fail(new DomainError('requirement_document_summary_required', '需求文档摘要不能为空'));
      if (!content) return fail(new DomainError('requirement_document_content_required', '需求文档正文不能为空'));

      const data = await db.transaction(async (tx) => {
        await lockDocumentWrite(tx, project.id, principal.id);
        const scope = { projectId: project.id, projectCode: project.code, principalId: principal.id };
        const module = await resolveCompatModule(tx, scope, cmd.moduleCode, cmd.moduleKey);
        const moduleKey = cmd.moduleKey?.trim() || module.name;
        await ensureProjectSystemFolders(tx, project.id);
        const created = await writeRequirementDocument(tx, scope, { moduleId: module.id, moduleKey, title, summary, content, keywords });
        return toSummary({ document: created.document, module, projectCode: project.code, ownerCode: principal.code }, created.revision);
      });
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  async function listDocuments(cmd: {
    projectCode: string;
    principalCode: string;
    moduleIdentifier?: string;
    state?: RequirementDocumentStatus;
    query?: string;
  }): Promise<TaskResult<RequirementDocumentSummary[]>> {
    try {
      const data = await db.transaction(async tx => {
        const project = await findProjectByCode(tx, cmd.projectCode);
        if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
        const principal = await findUserByCode(tx, cmd.principalCode);
        if (!principal || principal.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`);
        if (!await effectiveProjectMember(tx, project.id, principal.id)) {
          throw new DomainError('requirement_document_forbidden', '当前用户不是项目成员');
        }
        const query = cmd.query?.trim();
        const pattern = query ? `%${query}%` : undefined;
        const module = cmd.moduleIdentifier ? await findModuleByCompat(tx, project.id, cmd.moduleIdentifier) : undefined;
        // Search the current body in PostgreSQL without transferring it for every document.
        const rows = await tx.select({
          document: documents, module: moduleFields, ownerCode: users.code,
          revision: { summary: revisions.summary, keywords: revisions.keywords },
        }).from(documents)
          .innerJoin(revisions, and(eq(revisions.document_id, documents.id), eq(revisions.revision, documents.current_revision)))
          .leftJoin(users, eq(users.id, documents.owner_principal_id))
          .leftJoin(modules, documentModule)
          .where(and(
            eq(documents.project_id, project.id),
            module ? eq(documents.module_id, module.id)
              : (cmd.moduleIdentifier ? eq(documents.module_key, cmd.moduleIdentifier) : undefined),
            cmd.state ? eq(documents.state, cmd.state) : undefined,
            pattern ? or(ilike(documents.title, pattern), ilike(documents.module_key, pattern),
              ilike(revisions.summary, pattern), ilike(revisions.content, pattern), ilike(revisions.keywords, pattern)) : undefined,
          )).orderBy(asc(documents.module_key), asc(documents.title), asc(documents.id));
        return rows.map(row => toSummary({ ...row, projectCode: project.code }, row.revision));
      }, snapshot);
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  async function readSource(tx: AccessDb, documentCode: string, principalCode: string, expectedProjectCode?: string) {
    const target = codeCondition(documents, documentCode);
    const [source] = target ? await tx.select({
      document: documents, module: moduleFields, ownerCode: users.code,
      projectCode: projects.code, projectStatus: projects.status,
    }).from(documents)
      .innerJoin(projects, eq(projects.id, documents.project_id))
      .leftJoin(users, eq(users.id, documents.owner_principal_id))
      .leftJoin(modules, documentModule)
      .where(and(target, expectedProjectCode === undefined ? undefined : eq(projects.code, expectedProjectCode))).limit(1) : [];
    if (!source) throw new DomainError('requirement_document_not_found', `需求文档不存在：${documentCode}`);
    const { document } = source;
    const identity = codeCondition(users, principalCode);
    const [principal] = identity ? await tx.select({ id: users.id, status: users.status }).from(users).where(identity).limit(1) : [];
    if (!principal || principal.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
    const member = await effectiveProjectMember(tx, document.project_id, principal.id);
    if (!member) throw new DomainError('requirement_document_forbidden', '当前用户不是项目成员');
    return { source, principal, member };
  }

  async function readHistory(tx: AccessDb, document: DocumentRow, selectedRevision?: number, metadata = false) {
    const requested = selectedRevision ?? document.current_revision;
    if (requested > document.current_revision) throw new DomainError('requirement_document_revision_not_found', '指定的需求文档版本不存在');
    // Check the declared head without transferring its body when only an older revision was requested.
    const validHead = requested === document.current_revision ? undefined : exists(
      tx.select({ id: revisions.id }).from(revisions)
        .where(and(eq(revisions.document_id, document.id), eq(revisions.revision, document.current_revision))),
    );
    const fields = getTableColumns(revisions);
    const history = await tx.select({
      revision: metadata ? { ...fields, content: sql<string>`case when ${revisions.revision} = ${requested} then ${revisions.content} else '' end` } : fields,
      authorCode: users.code,
    }).from(revisions)
      .leftJoin(users, eq(users.id, revisions.created_by))
      .where(and(eq(revisions.document_id, document.id), validHead,
        selectedRevision === undefined ? undefined : eq(revisions.revision, selectedRevision)))
      .orderBy(desc(revisions.revision));
    const current = history.find(row => row.revision.revision === requested);
    if (!current) throw new DomainError('requirement_document_revision_not_found', selectedRevision === undefined
      ? `需求文档当前版本不存在：${document.code}` : '指定版本或当前文档版本不存在');
    return { history, current };
  }

  // Library revision links use the same authorization, scope and head checks as the source document.
  async function getLibraryRevision(tx: AccessDb, documentCode: string, principalCode: string, revision: number) {
    const { source } = await readSource(tx, documentCode, principalCode);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new DomainError('project_document_revision_invalid', '文档修订号必须是正整数');
    }
    const { document } = source;
    const { current } = await readHistory(tx, document, revision);
    return {
      documentCode: document.code, projectCode: source.projectCode, title: document.title,
      revision: toRevision(current.revision, current.authorCode, document),
    };
  }

  function getDocument(documentCode: string, principalCode: string, expectedProjectCode: string | undefined,
    selectedRevision: number, mode: 'metadata' | undefined): Promise<TaskResult<RequirementDocumentDetail>>;
  function getDocument(documentCode: string, principalCode: string, expectedProjectCode: string | undefined,
    selectedRevision: number | undefined, mode: 'metadata' | undefined): Promise<TaskResult<RequirementDocumentMetadataDetail>>;
  function getDocument(documentCode: string, principalCode: string, expectedProjectCode?: string,
    selectedRevision?: number): Promise<TaskResult<RequirementDocumentDetail>>;
  async function getDocument(documentCode: string, principalCode: string, expectedProjectCode?: string,
    selectedRevision?: number, mode?: 'metadata'): Promise<TaskResult<RequirementDocumentMetadataDetail>> {
    try {
      if (selectedRevision !== undefined && (!Number.isInteger(selectedRevision) || selectedRevision < 1 || selectedRevision > 2_147_483_647)) {
        throw new DomainError('validation_failed', '请选择有效的文档版本号。');
      }
      const data = await db.transaction(async tx => {
        const { source, principal, member } = await readSource(tx, documentCode, principalCode, expectedProjectCode);
        const { document } = source;
        const metadata = mode === 'metadata' && selectedRevision === undefined;
        const { history, current } = await readHistory(tx, document, selectedRevision, metadata);
        const selected = current.revision;
        const linked = await tx.select({
          requirement_code: requirements.code, title: requirements.title, state: requirements.state,
          current_revision: requirements.current_revision, module_code: modules.code, module_name: modules.name,
        }).from(requirements)
          .leftJoin(modules, eq(modules.id, requirements.module_id))
          .leftJoin(features, eq(features.id, requirements.feature_id))
          .where(and(eq(requirements.document_id, document.id),
            or(isNull(requirements.module_id), eq(modules.project_id, document.project_id)),
            or(isNull(requirements.feature_id), eq(features.project_id, document.project_id))))
          .orderBy(asc(requirements.id));
        return {
          ...toSummary(source, selected),
          ...(selectedRevision === undefined ? {} : { selected_revision: selectedRevision }),
          content: selected.content,
          change_summary: selected.change_summary,
          outline: outlineOf(selected.content),
          revisions: history.map(({ revision, authorCode }) => {
            const entry = toRevision(revision, authorCode, document);
            if (!metadata) return entry;
            const { content: _content, ...fields } = entry;
            return fields;
          }),
          linked_requirements: linked,
          can_edit: selectedRevision === undefined && source.projectStatus === 'active' && document.state === 'active' && canAuthor(document, member, principal.id),
        };
      }, snapshot);
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  async function reviseDocument(cmd: {
    documentCode: string;
    baseRevision?: number;
    moduleCode?: string;
    moduleKey?: string;
    title: string;
    summary: string;
    content: string;
    keywords?: string[];
    changeSummary: string;
    principalCode: string;
  }): Promise<TaskResult<RequirementDocumentSummary>> {
    try {
      if (cmd.baseRevision !== undefined && (!Number.isInteger(cmd.baseRevision) || cmd.baseRevision < 1 || cmd.baseRevision > 2_147_483_647)) {
        throw new DomainError('validation_failed', '请提供编辑时的文档版本号。');
      }
      const [observed, principal] = await Promise.all([
        findRequirementDocumentByCode(db, cmd.documentCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!observed) return fail(new DomainError('requirement_document_not_found', `需求文档不存在：${cmd.documentCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const title = cmd.title.trim();
      const summary = cmd.summary.trim();
      const content = cmd.content.replace(/\r\n/g, '\n').trim();
      const changeSummary = cmd.changeSummary.trim();
      const keywords = normalizeKeywords(cmd.keywords ?? []);
      if (!title) return fail(new DomainError('requirement_document_title_required', '需求文档标题不能为空'));
      if (!summary) return fail(new DomainError('requirement_document_summary_required', '需求文档摘要不能为空'));
      if (!content) return fail(new DomainError('requirement_document_content_required', '需求文档正文不能为空'));
      if (!changeSummary) return fail(new DomainError('requirement_document_change_summary_required', '修订时必须说明本次变更'));
      const data = await db.transaction(async tx => {
        const access = await lockDocumentWrite(tx, observed.project_id, principal.id);
        const [source] = await tx.select({ document: documents, ownerCode: users.code, projectCode: projects.code,
          head: { id: revisions.id, title: revisions.title } })
          .from(documents).innerJoin(projects, eq(projects.id, documents.project_id))
          .leftJoin(revisions, and(eq(revisions.document_id, documents.id), eq(revisions.revision, documents.current_revision)))
          .leftJoin(users, eq(users.id, documents.owner_principal_id))
          .where(and(eq(documents.id, observed.id), eq(documents.project_id, observed.project_id)))
          .for('update', { of: documents });
        if (!source) throw new DomainError('requirement_document_not_found', '需求文档已不可用');
        const { document } = source;
        if (!canAuthor(document, access, principal.id)) {
          throw new DomainError('requirement_document_forbidden', '只有文档负责人、项目负责人或管理员可以修订');
        }
        if (document.state === 'archived') throw new DomainError('requirement_document_archived', '已归档的需求文档不能继续编辑');
        if (document.current_revision !== (cmd.baseRevision ?? observed.current_revision)) {
          throw new DomainError('requirement_document_revision_conflict', '需求文档已更新，请核对最新版本后再保存。');
        }
        if (!source.head) throw new DomainError('requirement_document_revision_not_found', '需求文档当前版本不存在');
        const scope = { projectId: document.project_id, projectCode: source.projectCode, principalId: principal.id };
        const module = await resolveCompatModule(tx, scope, cmd.moduleCode, cmd.moduleKey ?? document.module_key);
        const changedAt = now();
        const nextRevision = document.current_revision + 1;
        // Old releases stored the title only on the document. Preserve that known head before it changes.
        if (source.head.title === null) {
          await tx.update(revisions).set({ title: document.title }).where(and(eq(revisions.id, source.head.id), isNull(revisions.title)));
        }
        const storedKeywords = JSON.stringify(keywords);
        await tx.insert(revisions).values({
          code: createPublicCode(),
          document_id: document.id,
          revision: nextRevision,
          title,
          summary,
          content,
          keywords: storedKeywords,
          change_summary: changeSummary,
          created_by: principal.id,
          created_at: changedAt,
        });
        const [updated] = await tx.update(documents).set({
          module_id: module.id,
          module_key: cmd.moduleKey?.trim() || module.name,
          title,
          current_revision: nextRevision,
          updated_at: changedAt,
        }).where(eq(documents.id, document.id)).returning();
        if (!updated) throw new DomainError('internal_error', '需求文档修订失败');
        const audit = {
          entity_type: 'requirement_document',
          entity_id: document.id,
          legacy_entity_code: document.legacy_code ?? undefined,
          principal_id: principal.id,
          base_snapshot: document.current_revision,
          action: 'requirement_document.revised',
          payload: { from_revision: document.current_revision, revision: nextRevision, change_summary: changeSummary, module_code: module.code },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return toSummary({ ...source, document: updated, module }, { summary, keywords: storedKeywords });
      });
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  return { createDocument, listDocuments, getDocument, getLibraryRevision, reviseDocument };
}

export type RequirementDocumentUseCases = ReturnType<typeof createRequirementDocumentUseCases>;
