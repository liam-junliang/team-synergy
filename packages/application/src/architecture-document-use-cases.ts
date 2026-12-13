import { lockAggregate } from './aggregate-lock.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { writeArchitecture } from './intake-entity-writers.js';
import { assertProjectAccess, isProjectManager, type AccessDb } from './project-access.js';
import { accessibleProjects, membershipAccess } from './project-membership.js';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError, toAuditEvent } from '@team-synergy/domain';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import { codeCondition, createPublicCode } from './public-code.js';
import { ensureProjectSystemFolders, lockProjectSystemFolders } from './project-document-folders.js';
import { architectureText, normalizeArchitectureContent, type ArchitectureContent, type ArchitectureContentInput, type ArchitectureContentKind } from './architecture-document-content.js';

export type { ArchitectureContentKind } from './architecture-document-content.js';
export interface ArchitectureDocumentSummary {
  document_code: string;
  project_code: string;
  title: string;
  summary: string;
  content_kind: ArchitectureContentKind;
  current_revision: number;
  owner_principal_code: string;
  updated_at: string;
  can_edit: boolean;
}
export interface ArchitectureDocumentRevision extends ArchitectureContent {
  revision_code: string;
  revision: number;
  title: string;
  summary: string;
  change_summary: string;
  created_by_user_code: string;
  created_at: string;
}
export interface ArchitectureDocumentDetail extends ArchitectureDocumentSummary, ArchitectureContent {
  revisions: ArchitectureDocumentRevision[];
}
export type ArchitectureDocumentRevisionMetadata = Omit<ArchitectureDocumentRevision, 'source_content' | 'notes_markdown' | 'preview_svg'>;
export interface ArchitectureDocumentMetadataDetail extends ArchitectureDocumentSummary, ArchitectureContent {
  revisions: ArchitectureDocumentRevisionMetadata[];
}
export interface ArchitectureDocumentRevisionDetail extends ArchitectureDocumentRevision {
  document_code: string;
  project_code: string;
}

type HistoryMode = 'metadata' | undefined;
type DetailResult<H extends HistoryMode> = Promise<TaskResult<H extends 'metadata' ? ArchitectureDocumentMetadataDetail : ArchitectureDocumentDetail>>;
type CreateDocument<H extends HistoryMode = HistoryMode> = ArchitectureContentInput & {
  projectCode: string; principalCode: string; title: string; summary?: string; history?: H;
};
type ReviseDocument<H extends HistoryMode = HistoryMode> = ArchitectureContentInput & {
  documentCode: string; principalCode: string; title?: string; summary?: string; baseRevision: number; changeSummary: string; history?: H;
};

type DocumentRow = typeof schema.architectureDocuments.$inferSelect;

const { architectureDocuments: documents, architectureDocumentRevisions: revisions, projects, users } = schema;
const owner = alias(users, 'document_owner');

function canRevise(role: string, ownerId: bigint, actorId: bigint) {
  return role !== 'viewer' && (isProjectManager(role) || ownerId === actorId);
}

function summary(document: DocumentRow, projectCode: string, ownerCode: string | null, canEdit: boolean): ArchitectureDocumentSummary {
  return {
    document_code: document.code, project_code: projectCode, title: document.title, summary: document.summary,
    content_kind: document.content_kind, current_revision: document.current_revision, owner_principal_code: ownerCode ?? '',
    updated_at: document.updated_at, can_edit: canEdit,
  };
}

// Keep the authorized project even if there are no documents matching the search.
function visibleDocuments(db: AccessDb, principalCode: string, query?: string) {
  const access = accessibleProjects(db, codeCondition(users, principalCode) ?? sql`false`);
  return db.select({
    projectCode: projects.code, projectStatus: projects.status, document: documents, ownerCode: owner.code,
    actorId: access.actorId, actorCode: users.code, ownerId: access.ownerId, policy: access.policy,
    explicitRole: access.explicitRole, teamMemberId: access.teamMemberId,
  }).from(projects).innerJoin(access, eq(access.projectId, projects.id))
    .innerJoin(users, eq(users.id, access.actorId))
    .leftJoin(documents, and(eq(documents.project_id, projects.id),
      query ? or(ilike(documents.title, `%${query}%`), ilike(documents.summary, `%${query}%`)) : undefined))
    .leftJoin(owner, eq(owner.id, documents.owner_principal_id));
}

type VisibleRow = Awaited<ReturnType<typeof visibleDocuments>>[number];

function visibleSummary(row: VisibleRow, document: DocumentRow) {
  return summary(document, row.projectCode, row.ownerCode,
    row.projectStatus === 'active' && canRevise(membershipAccess(row).role, document.owner_principal_id, row.actorId));
}

async function denied(db: AccessDb, principalCode: string): Promise<never> {
  const identity = codeCondition(users, principalCode);
  const [actor] = identity ? await db.select({ status: users.status }).from(users).where(identity).limit(1) : [];
  if (actor?.status !== 'active') throw new DomainError('user_not_found', '用户不存在或已停用');
  throw new DomainError('architecture_document_forbidden', '只有当前项目成员可以访问架构设计');
}

async function documentOf(db: AccessDb, documentCode: string, principalCode: string) {
  const target = eq(documents.code, documentCode);
  const [row] = await visibleDocuments(db, principalCode).where(target).limit(1);
  if (row?.document) return { row, document: row.document };
  const [exists] = await db.select({ id: documents.id }).from(documents).where(target).limit(1);
  if (!exists) throw new DomainError('architecture_document_not_found', '架构资料不存在');
  return denied(db, principalCode);
}

// Keep one snapshot and one history scan. PostgreSQL only returns large fields for the requested revision.
function history(db: AccessDb, id: bigint, filter: { bodyRevision?: number; revision?: number } = {}): Promise<ArchitectureDocumentRevision[]> {
  const selected = filter.bodyRevision === undefined ? undefined : eq(revisions.revision, filter.bodyRevision);
  return db.select({
    revision_code: revisions.code, revision: revisions.revision, title: revisions.title, summary: revisions.summary,
    content_kind: revisions.content_kind,
    source_content: selected ? sql<string>`case when ${selected} then ${revisions.source_content} else '' end` : revisions.source_content,
    notes_markdown: selected ? sql<string>`case when ${selected} then ${revisions.notes_markdown} else '' end` : revisions.notes_markdown,
    preview_svg: selected ? sql<string | null>`case when ${selected} then ${revisions.preview_svg} end` : revisions.preview_svg,
    change_summary: revisions.change_summary, created_by_user_code: sql<string>`coalesce(${users.code}, '')`,
    created_at: revisions.created_at,
  }).from(revisions).leftJoin(users, eq(users.id, revisions.created_by))
    .where(and(eq(revisions.document_id, id), filter.revision === undefined ? undefined : eq(revisions.revision, filter.revision)))
    .orderBy(desc(revisions.revision));
}

function currentRevision(history: ArchitectureDocumentRevision[], number: number) {
  const current = history.find(row => row.revision === number);
  if (!current) throw new DomainError('internal_error', '架构资料当前修订不存在');
  return current;
}

function detail(head: ArchitectureDocumentSummary, rows: ArchitectureDocumentRevision[], mode: HistoryMode): ArchitectureDocumentMetadataDetail {
  const current = currentRevision(rows, head.current_revision);
  return { ...head, source_content: current.source_content, notes_markdown: current.notes_markdown,
    preview_svg: current.preview_svg, revisions: mode === 'metadata'
      ? rows.map(({ source_content: _source, notes_markdown: _notes, preview_svg: _preview, ...metadata }) => metadata)
      : rows };
}

export function createArchitectureDocumentUseCases(db: Db) {
  async function listDocuments(cmd: { projectCode: string; principalCode: string; query?: string }): Promise<TaskResult<ArchitectureDocumentSummary[]>> {
    try {
      const target = codeCondition(projects, cmd.projectCode);
      const rows = target ? await visibleDocuments(db, cmd.principalCode, cmd.query?.trim())
        .where(target).orderBy(desc(documents.updated_at), desc(documents.id)) : [];
      if (!rows.length) {
        const [exists] = target ? await db.select({ id: projects.id }).from(projects).where(target).limit(1) : [];
        if (!exists) throw new DomainError('project_not_found', '项目不存在');
        return await denied(db, cmd.principalCode);
      }
      return { ok: true, data: rows.flatMap(row => row.document ? [visibleSummary(row, row.document)] : []) };
    } catch (error) { return fail(error); }
  }

  function getDocument<H extends HistoryMode = undefined>(documentCode: string, principalCode: string, mode?: H): DetailResult<H>;
  async function getDocument(documentCode: string, principalCode: string, mode?: HistoryMode): DetailResult<'metadata'> {
    try {
      const data = await db.transaction(async tx => {
        const { row, document } = await documentOf(tx, documentCode, principalCode);
        const rows = await history(tx, document.id, { bodyRevision: mode === 'metadata' ? document.current_revision : undefined });
        return detail(visibleSummary(row, document), rows, mode);
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function getRevision(documentCode: string, principalCode: string, revision: number): Promise<TaskResult<ArchitectureDocumentRevisionDetail>> {
    try {
      const data = await db.transaction(async tx => {
        const { row, document } = await documentOf(tx, documentCode, principalCode);
        if (!Number.isSafeInteger(revision) || revision < 1) {
          throw new DomainError('architecture_document_revision_invalid', '架构资料修订号必须是正整数');
        }
        const [entry] = revision <= document.current_revision ? await history(tx, document.id, { revision }) : [];
        if (!entry) throw new DomainError('architecture_document_revision_not_found', '架构资料修订不存在');
        return { document_code: document.code, project_code: row.projectCode, ...entry };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  function createDocument<H extends HistoryMode = undefined>(cmd: CreateDocument<H>): DetailResult<H>;
  async function createDocument(cmd: CreateDocument): DetailResult<'metadata'> {
    try {
      const target = codeCondition(projects, cmd.projectCode);
      const [project] = target ? await db.select({ id: projects.id, code: projects.code }).from(projects).where(target).limit(1) : [];
      if (!project) throw new DomainError('project_not_found', '项目不存在');
      const access = accessibleProjects(db, codeCondition(users, cmd.principalCode) ?? sql`false`);
      const [actor] = await db.select({ id: users.id, code: users.code }).from(access)
        .innerJoin(users, eq(users.id, access.actorId)).where(eq(access.projectId, project.id)).limit(1);
      if (!actor) return await denied(db, cmd.principalCode);
      await assertProjectAccess(db, project.id, actor.id, 'write');
      const title = architectureText(cmd.title, '标题', 512, true);
      const description = architectureText(cmd.summary ?? '', '摘要', 4096);
      const content = normalizeArchitectureContent(cmd);
      const data = await db.transaction(async tx => {
        await lockProjectSystemFolders(tx, project.id);
        await lockProjectWriteRows(tx, project.id, actor.id);
        await assertProjectAccess(tx, project.id, actor.id, 'write');
        await ensureProjectSystemFolders(tx, project.id);
        const saved = await writeArchitecture(tx, { projectId: project.id, projectCode: project.code, principalId: actor.id },
          { title, summary: description, content });
        return detail(summary(saved, project.code, actor.code, true), await history(tx, saved.id), cmd.history);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  function reviseDocument<H extends HistoryMode = undefined>(cmd: ReviseDocument<H>): DetailResult<H>;
  async function reviseDocument(cmd: ReviseDocument): DetailResult<'metadata'> {
    try {
      const { row, document } = await documentOf(db, cmd.documentCode, cmd.principalCode);
      const forbidden = () => new DomainError('architecture_document_forbidden', '只有架构资料作者或项目管理者可以修订');
      const initial = await assertProjectAccess(db, document.project_id, row.actorId, 'write');
      if (!canRevise(initial.role, document.owner_principal_id, row.actorId)) throw forbidden();
      if (!Number.isSafeInteger(cmd.baseRevision) || cmd.baseRevision < 1) {
        throw new DomainError('architecture_document_base_revision_invalid', '修订必须提供正整数 base_revision');
      }
      const changeSummary = architectureText(cmd.changeSummary, '变更说明', 4096, true);
      const data = await db.transaction(async tx => {
        await lockAggregate(tx, 'project', document.project_id, true);
        await lockProjectWriteRows(tx, document.project_id, row.actorId);
        const target = and(eq(documents.id, document.id), eq(documents.project_id, document.project_id));
        const [locked] = await tx.select({ ownerId: documents.owner_principal_id, ownerCode: owner.code,
          revision: documents.current_revision }).from(documents).leftJoin(owner, eq(owner.id, documents.owner_principal_id))
          .where(target).for('update', { of: documents });
        if (!locked) throw new DomainError('architecture_document_not_found', '架构资料不存在或不属于当前项目');
        const access = await assertProjectAccess(tx, document.project_id, row.actorId, 'write');
        if (!canRevise(access.role, locked.ownerId, row.actorId)) throw forbidden();
        if (locked.revision !== cmd.baseRevision) {
          throw new DomainError('architecture_document_revision_conflict', '架构资料已更新，请重新加载后合并修改');
        }
        const previous = await history(tx, document.id, { bodyRevision: cmd.history === 'metadata' ? locked.revision : undefined });
        const current = currentRevision(previous, locked.revision);
        const fields = {
          revision: locked.revision + 1,
          title: architectureText(cmd.title ?? current.title, '标题', 512, true),
          summary: architectureText(cmd.summary ?? current.summary, '摘要', 4096),
          ...normalizeArchitectureContent(cmd, current),
          change_summary: changeSummary, created_at: now(),
        };
        const next = { ...fields, revision_code: createPublicCode(), created_by_user_code: row.actorCode };
        await tx.insert(revisions).values({ ...fields, code: next.revision_code, document_id: document.id, created_by: row.actorId });
        const [saved] = await tx.update(documents).set({ title: next.title, summary: next.summary, content_kind: next.content_kind,
          current_revision: next.revision, updated_at: next.created_at }).where(target).returning();
        if (!saved) throw new DomainError('internal_error', '架构资料修订失败');
        await insertAudit(tx, toAuditEvent({ entity_type: 'architecture_document', entity_id: document.id,
          principal_id: row.actorId, base_snapshot: locked.revision, action: 'architecture_document.revised',
          payload: { revision: next.revision, content_kind: next.content_kind, change_summary: changeSummary },
        }, createPublicCode(), next.created_at));
        return detail(summary(saved, row.projectCode, locked.ownerCode, true), [next, ...previous], cmd.history);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  return { createDocument, listDocuments, getDocument, getRevision, reviseDocument };
}
export type ArchitectureDocumentUseCases = ReturnType<typeof createArchitectureDocumentUseCases>;
