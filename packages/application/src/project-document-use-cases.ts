import { lockAggregate } from './aggregate-lock.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { outlineOf, summaryOf } from './document-text.js';
import { assertProjectAccess, effectiveProjectMember, isProjectManager, type AccessDb } from './project-access.js';
import { accessibleProjects, membershipAccess } from './project-membership.js';
import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '@team-synergy/persistence';
import { schema } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import { ensureProjectSystemFolders, PROJECT_SYSTEM_FOLDER_NAMES } from './project-document-folders.js';
import { createRequirementDocumentUseCases, type RequirementDocumentSummary } from './requirement-document-use-cases.js';
import { createArchitectureDocumentUseCases, type ArchitectureDocumentSummary } from './architecture-document-use-cases.js';
import { createTestingUseCases } from './testing-use-cases.js';
import { enqueueProjectDocumentMemory } from './project-document-memory.js';
import type { TestAssetSummary } from '@team-synergy/contracts';
import { isDocumentLibraryTestAsset } from '@team-synergy/contracts';
import { projectDocumentKindView, type ProjectDocumentInputKind } from './project-document-kinds.js';
export { PROJECT_DOCUMENT_KINDS, PROJECT_DOCUMENT_INPUT_KINDS, LEGACY_PROJECT_DOCUMENT_KINDS, projectDocumentKindView } from './project-document-kinds.js';
export type { ProjectDocumentKind, ProjectDocumentInputKind } from './project-document-kinds.js';
import {
  codeCondition,
  createPublicCode,
  findProjectByCode,
  findProjectDocumentFolderByCode,
  findUserByCode,
} from './public-code.js';

export type ProjectDocumentStatus = 'active' | 'archived';

type FolderRow = typeof schema.projectDocumentFolders.$inferSelect;
type DocumentRow = typeof schema.projectDocuments.$inferSelect;
type MemberRow = Pick<typeof schema.members.$inferSelect, 'role'>;

// Match project governance and the material fence before locking individual rows.
async function lockLibraryWrite(tx: AccessDb, projectId: bigint, principalId: bigint) {
  await lockAggregate(tx, 'project', projectId);
  await lockProjectWriteRows(tx, projectId, principalId);
}

function canManage(createdBy: bigint | null, member: MemberRow, principalId: bigint): boolean {
  return member.role !== 'viewer' && (isProjectManager(member.role) || createdBy === principalId);
}

// Follow only ordinary roots from the same list. System branches, orphans and
// pre-existing cycles stay visible without offering an invalid folder destination.
function ordinaryFolderIds(folders: FolderRow[]) {
  const children = new Map<bigint | null, bigint[]>();
  for (const folder of folders) {
    if (folder.system_role) continue;
    const siblings = children.get(folder.parent_id);
    if (siblings) siblings.push(folder.id);
    else children.set(folder.parent_id, [folder.id]);
  }
  const ordinary = new Set(children.get(null));
  for (const parent of ordinary) {
    for (const child of children.get(parent) ?? []) ordinary.add(child);
  }
  return ordinary;
}

export function createProjectDocumentUseCases(db: Db) {
  const requirementDocuments = createRequirementDocumentUseCases(db);
  const architectureDocuments = createArchitectureDocumentUseCases(db);
  const testing = createTestingUseCases(db);

  const writableSystemRoles = new Set(['standards', 'overview']);
  function assertWritableFolder(folder: FolderRow | undefined) {
    if (folder?.system_role && !writableSystemRoles.has(folder.system_role)) {
      throw new DomainError('project_document_folder_read_only', `“${folder.name}”目录自动关联原始资料，请在对应业务页面创建和编辑，不能放入其他文档或子目录`);
    }
  }

  async function systemAncestor(folder: FolderRow | undefined, tx: AccessDb, movingId?: bigint): Promise<FolderRow | undefined> {
    const visited = new Set<bigint>(movingId === undefined ? [] : [movingId]);
    let cursor = folder;
    while (cursor) {
      if (visited.has(cursor.id)) throw new DomainError('project_document_folder_cycle', '文件夹移动会形成循环目录');
      visited.add(cursor.id);
      if (cursor.system_role) return cursor;
      cursor = await folderInProject(tx, cursor.project_id, cursor.parent_id);
    }
    return undefined;
  }

  async function assertFolderParent(tx: AccessDb, parent: FolderRow | undefined, current?: FolderRow) {
    const system = await systemAncestor(parent, tx, current?.id);
    // Existing descendants can be renamed or moved out of a system tree.
    if (system && parent?.id !== current?.parent_id) {
      throw new DomainError('project_document_folder_read_only', `“${system.name}”是固定资料集合，不能新建或移入子文件夹；已有子目录和内容保持可读`);
    }
    return system;
  }

  async function projectAccess(projectCode: string, principalCode: string) {
    const [project, principal] = await Promise.all([
      findProjectByCode(db, projectCode),
      findUserByCode(db, principalCode),
    ]);
    if (!project) throw new DomainError('project_not_found', `项目不存在：${projectCode}`);
    if (!principal || principal.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
    const member = await effectiveProjectMember(db, project.id, principal.id);
    if (!member) throw new DomainError('project_document_forbidden', '当前用户不是项目成员');
    return { project, principal, member };
  }

  // A public code selects an active destination. A stored id follows an existing link.
  async function folderInProject(tx: AccessDb, projectId: bigint, ref: string | bigint | null | undefined) {
    if (!ref) return undefined;
    const folders = schema.projectDocumentFolders;
    const condition = typeof ref === 'string' ? codeCondition(folders, ref) : eq(folders.id, ref);
    const [folder] = condition ? await tx.select().from(folders)
      .where(and(eq(folders.project_id, projectId), condition)).limit(1) : [];
    if (!folder) throw new DomainError('project_document_folder_not_found', '文件夹不存在或不属于当前项目');
    if (typeof ref === 'string' && folder.status !== 'active') throw new DomainError('project_document_folder_archived', `文件夹已归档：${ref}`);
    return folder;
  }

  function folderSummary(folder: FolderRow, parentCode: string | null, principalId: bigint, member: MemberRow, ordinary: boolean) {
    return {
      folder_code: folder.code,
      parent_folder_code: parentCode,
      name: folder.name,
      sort_order: folder.sort_order,
      status: folder.status,
      system_role: folder.system_role,
      can_edit: folder.system_role === null && canManage(folder.created_by, member, principalId),
      can_create_folder: member.role !== 'viewer' && folder.status === 'active' && ordinary,
      created_at: folder.created_at,
      updated_at: folder.updated_at,
    };
  }

  async function documentSummary(document: DocumentRow, folder: FolderRow | undefined, updatedByCode: string | null, principalId: bigint, member: MemberRow) {
    return {
      document_code: document.code,
      source_kind: 'project' as const,
      folder_code: folder?.code ?? null,
      folder_name: folder?.name ?? null,
      ...projectDocumentKindView(document.kind),
      title: document.title,
      summary: document.summary ?? summaryOf(document.content, document.title),
      current_revision: document.revision,
      status: document.status,
      updated_by_user_code: updatedByCode,
      updated_at: document.updated_at,
      can_edit: canManage(document.created_by, member, principalId),
    };
  }

  function requirementSummary(document: RequirementDocumentSummary, folder: FolderRow | undefined, sourceCanEdit: boolean) {
    return {
      ...document,
      source_kind: 'requirement' as const,
      folder_code: folder?.code ?? null,
      folder_name: folder?.name ?? null,
      kind: 'doc' as const,
      status: document.state,
      updated_by_user_code: null,
      can_edit: false,
      source_can_edit: sourceCanEdit,
    };
  }

  function architectureSummary(document: ArchitectureDocumentSummary, folder: FolderRow | undefined) {
    return {
      document_code: document.document_code, project_code: document.project_code,
      title: document.title, summary: document.summary, current_revision: document.current_revision,
      content_kind: document.content_kind, owner_principal_code: document.owner_principal_code,
      updated_at: document.updated_at,
      source_kind: 'architecture' as const,
      folder_code: folder?.code ?? null,
      folder_name: folder?.name ?? null,
      kind: 'diagram' as const,
      status: 'active' as const,
      updated_by_user_code: null,
      source_can_edit: document.can_edit,
      can_edit: false,
    };
  }

  function testingSummary(asset: TestAssetSummary, folder: FolderRow | undefined) {
    return {
      document_code: asset.code, project_code: asset.project_code,
      title: asset.title, summary: asset.summary, current_revision: asset.current_revision,
      updated_at: asset.updated_at, owner_principal_code: asset.owner_user_code,
      source_kind: 'testing' as const, storage_kind: asset.storage_kind, purpose: asset.purpose,
      folder_code: folder?.code ?? null, folder_name: folder?.name ?? null, kind: 'doc' as const,
      status: 'active' as const, updated_by_user_code: null,
      source_can_edit: asset.can_edit, can_edit: false,
    };
  }

  async function listLibrary(cmd: { projectCode: string; principalCode: string; query?: string }): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const { project, principal, member } = await projectAccess(cmd.projectCode, cmd.principalCode);
      const systemFolders = await db.transaction(tx => ensureProjectSystemFolders(tx, project.id));
      const pattern = cmd.query?.trim() ? `%${cmd.query.trim()}%` : undefined;
      const [folders, documents, requirementResult, architectureResult, testingResult] = await Promise.all([
        db.select().from(schema.projectDocumentFolders)
          .where(eq(schema.projectDocumentFolders.project_id, project.id))
          .orderBy(asc(schema.projectDocumentFolders.sort_order), asc(schema.projectDocumentFolders.id)),
        db.select().from(schema.projectDocuments)
          .where(and(
            eq(schema.projectDocuments.project_id, project.id),
            pattern ? or(
              ilike(schema.projectDocuments.title, pattern),
              ilike(schema.projectDocuments.summary, pattern),
              ilike(schema.projectDocuments.content, pattern),
            ) : undefined,
          ))
          .orderBy(asc(schema.projectDocuments.title)),
        requirementDocuments.listDocuments(cmd),
        architectureDocuments.listDocuments(cmd),
        testing.listAssets(cmd),
      ]);
      if (!requirementResult.ok) return requirementResult;
      if (!architectureResult.ok) return architectureResult;
      if (!testingResult.ok) return testingResult;
      const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
      const ordinary = ordinaryFolderIds(folders);
      const userIds = [...new Set(documents.map((document) => document.updated_by))];
      const users = userIds.length ? await db.select().from(schema.users).where(inArray(schema.users.id, userIds)) : [];
      const userMap = new Map(users.map((user) => [user.id, user.code]));
      const projectSummaries = await Promise.all(documents.map((document) => documentSummary(
        document, document.folder_id ? folderMap.get(document.folder_id) : undefined,
        userMap.get(document.updated_by) ?? null, principal.id, member,
      )));
      const requirementSummaries = requirementResult.data.map(document => requirementSummary(
        document, systemFolders.requirements,
        project.status === 'active' && document.state === 'active' && (member.role !== 'viewer' && (isProjectManager(member.role) || document.owner_principal_code === principal.code)),
      ));
      const architectureSummaries = architectureResult.data.map(document => architectureSummary(document, systemFolders.architecture));
      const testingSummaries = testingResult.data.filter(isDocumentLibraryTestAsset).map(asset => testingSummary(asset, systemFolders.testing));
      const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
      return {
        ok: true,
        data: {
          project_code: project.code,
          can_create: project.status === 'active' && member.role !== 'viewer',
          folders: folders.map((folder) => ({ ...folderSummary(
            folder,
            folder.parent_id ? folderMap.get(folder.parent_id)?.code ?? null : null,
            principal.id, member, ordinary.has(folder.id),
          ), ...(project.status === 'archived' ? { can_edit: false, can_create_folder: false } : {}) })),
          documents: [...projectSummaries.map(document => ({ ...document, can_edit: project.status === 'active' && document.can_edit })), ...requirementSummaries, ...architectureSummaries, ...testingSummaries].sort((left, right) =>
            compare(left.title, right.title) || compare(left.document_code, right.document_code)),
        },
      };
    } catch (error) {
      return fail(error);
    }
  }

  async function folderSiblings(tx: AccessDb, projectId: bigint, parent: FolderRow | undefined, name: string, current?: FolderRow) {
    if (!name) throw new DomainError('project_document_folder_name_required', '文件夹名称不能为空');
    if (!parent && Object.values(PROJECT_SYSTEM_FOLDER_NAMES).some(reserved => reserved === name)) {
      throw new DomainError('project_document_folder_duplicate', `根目录名称“${name}”保留给固定目录`);
    }
    const folders = schema.projectDocumentFolders;
    const siblings = await tx.select({
      id: folders.id, name: folders.name, sort_order: folders.sort_order, system_role: folders.system_role,
    }).from(folders).where(and(eq(folders.project_id, projectId), eq(folders.status, 'active'),
      parent ? eq(folders.parent_id, parent.id) : sql`${folders.parent_id} is null`));
    if (siblings.some(row => row.id !== current?.id && row.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new DomainError('project_document_folder_duplicate', `同级文件夹已存在：${name}`);
    }
    return siblings;
  }

  async function auditFolder(tx: AccessDb, folder: FolderRow, principalId: bigint, parent?: FolderRow, previous?: FolderRow) {
    await insertAudit(tx, toAuditEvent({
      entity_type: 'project_document_folder', entity_id: folder.id, principal_id: principalId, base_snapshot: 0,
      action: previous ? 'project_document_folder.updated' : 'project_document_folder.created',
      from: previous?.status, to: folder.status,
      payload: { folder_code: folder.code, parent_folder_code: parent?.code ?? null, name: folder.name },
    }, createPublicCode(), folder.updated_at));
  }

  async function createFolder(cmd: { projectCode: string; principalCode: string; name: string; parentFolderCode?: string | null }): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const { project, principal } = await projectAccess(cmd.projectCode, cmd.principalCode);
      const data = await db.transaction(async tx => {
        await lockLibraryWrite(tx, project.id, principal.id);
        const member = await assertProjectAccess(tx, project.id, principal.id, 'write');
        await ensureProjectSystemFolders(tx, project.id);
        const parent = await folderInProject(tx, project.id, cmd.parentFolderCode);
        await assertFolderParent(tx, parent);
        const name = cmd.name.trim();
        const siblings = await folderSiblings(tx, project.id, parent, name);
        const sortOrder = siblings.filter(folder => parent || !folder.system_role)
          .reduce((maximum, folder) => Math.max(maximum, folder.sort_order), -1) + 1;
        const createdAt = now();
        const [folder] = await tx.insert(schema.projectDocumentFolders).values({
          code: createPublicCode(), project_id: project.id, parent_id: parent?.id ?? null,
          name, sort_order: sortOrder, status: 'active', created_by: principal.id,
          created_at: createdAt, updated_at: createdAt,
        }).returning();
        if (!folder) throw new DomainError('internal_error', '文件夹创建失败');
        await auditFolder(tx, folder, principal.id, parent);
        return folderSummary(folder, parent?.code ?? null, principal.id, member, true);
      });
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  function assertFolderEditor(folder: FolderRow, principalId: bigint, member?: MemberRow) {
    if (member && folder.system_role !== null) throw new DomainError('project_document_folder_system', `“${folder.name}”是固定目录，不能重命名、移动或归档`);
    if (!member || !canManage(folder.created_by, member, principalId)) {
      throw new DomainError('project_document_folder_forbidden', '只有文件夹创建者或项目管理者可以修改文件夹');
    }
  }

  async function updateFolder(cmd: {
    folderCode: string;
    principalCode: string;
    name?: string;
    parentFolderCode?: string | null;
    status?: ProjectDocumentStatus;
  }): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const [initial, principal] = await Promise.all([
        findProjectDocumentFolderByCode(db, cmd.folderCode),
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!initial) return fail(new DomainError('project_document_folder_not_found', `文件夹不存在：${cmd.folderCode}`));
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      assertFolderEditor(initial, principal.id, await effectiveProjectMember(db, initial.project_id, principal.id));
      const data = await db.transaction(async tx => {
        await lockLibraryWrite(tx, initial.project_id, principal.id);
        const folders = schema.projectDocumentFolders;
        const [folder] = await tx.select().from(folders)
          .where(and(eq(folders.id, initial.id), eq(folders.project_id, initial.project_id))).for('update');
        if (!folder) throw new DomainError('project_document_folder_not_found', '文件夹不存在或不属于当前项目');
        const member = await assertProjectAccess(tx, folder.project_id, principal.id, 'write');
        assertFolderEditor(folder, principal.id, member);
        const parent = await folderInProject(tx, folder.project_id,
          cmd.parentFolderCode === undefined ? folder.parent_id : cmd.parentFolderCode);
        const system = await assertFolderParent(tx, parent, folder);
        const name = cmd.name === undefined ? folder.name : cmd.name.trim();
        const status = cmd.status ?? folder.status;
        if (name !== folder.name || (parent?.id ?? null) !== folder.parent_id || (status === 'active' && status !== folder.status)) {
          await folderSiblings(tx, folder.project_id, parent, name, folder);
        }
        const [updated] = await tx.update(folders).set({
          name, parent_id: parent?.id ?? null, status, updated_at: now(),
        }).where(eq(folders.id, folder.id)).returning();
        if (!updated) throw new DomainError('internal_error', '文件夹更新失败');
        await auditFolder(tx, updated, principal.id, parent, folder);
        return folderSummary(updated, parent?.code ?? null, principal.id, member, !system);
      });
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  async function createDocument(cmd: {
    projectCode: string;
    principalCode: string;
    folderCode?: string | null;
    kind: ProjectDocumentInputKind;
    title: string;
    summary?: string;
    content: string;
  }): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const { project, principal } = await projectAccess(cmd.projectCode, cmd.principalCode);
      const title = cmd.title.trim();
      const content = cmd.content.replace(/\r\n/g, '\n').trim();
      if (!title) return fail(new DomainError('project_document_title_required', '交接文档标题不能为空'));
      if (!content) return fail(new DomainError('project_document_content_required', '交接文档正文不能为空'));
      const summary = cmd.summary?.trim() || summaryOf(content, title);
      const data = await db.transaction(async tx => {
        await lockLibraryWrite(tx, project.id, principal.id);
        const member = await assertProjectAccess(tx, project.id, principal.id, 'write');
        const folder = await folderInProject(tx, project.id, cmd.folderCode);
        assertWritableFolder(await systemAncestor(folder, tx));
        const createdAt = now();
        const [document] = await tx.insert(schema.projectDocuments).values({
          code: createPublicCode(),
          project_id: project.id,
          folder_id: folder?.id ?? null,
          kind: cmd.kind,
          title,
          summary,
          content,
          revision: 1,
          status: 'active',
          created_by: principal.id,
          created_at: createdAt,
          updated_by: principal.id,
          updated_at: createdAt,
        }).returning();
        if (!document) throw new DomainError('internal_error', '交接文档创建失败');
        const [revision] = await tx.insert(schema.projectDocumentRevisions).values({
          code: createPublicCode(),
          document_id: document.id,
          revision: 1,
          title,
          summary,
          content,
          change_summary: '创建交接文档',
          created_by: principal.id,
          created_at: createdAt,
        }).returning({ id: schema.projectDocumentRevisions.id });
        if (!revision) throw new DomainError('internal_error', '文档修订创建失败');
        await enqueueProjectDocumentMemory(tx, revision.id);
        const audit = {
          entity_type: 'project_document', entity_id: document.id, principal_id: principal.id,
          base_snapshot: 0, to: 'active', action: 'project_document.created',
          payload: { project_code: project.code, document_code: document.code, folder_code: folder?.code ?? null, kind: cmd.kind, revision: 1 },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), createdAt));
        return documentSummary(document, folder, principal.code, principal.id, member);
      });
      return { ok: true, data };
    } catch (error) {
      return fail(error);
    }
  }

  async function sourceFolder(projectId: bigint, role: 'requirements' | 'architecture' | 'testing', readOnly: boolean) {
    if (!readOnly) return db.transaction(async tx => (await ensureProjectSystemFolders(tx, projectId))[role]);
    const [folder] = await db.select().from(schema.projectDocumentFolders).where(and(
      eq(schema.projectDocumentFolders.project_id, projectId), eq(schema.projectDocumentFolders.system_role, role),
    )).limit(1);
    return folder;
  }

  const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

  // Resolve native identity before falling back to other document sources. An inaccessible native
  // document must never be mistaken for a matching requirement code in a different project.
  async function nativeScope(tx: AccessDb, documentCode: string, principalCode: string) {
    const { projectDocuments: docs, projects, users } = schema;
    const target = codeCondition(docs, documentCode);
    if (!target) return;
    const identity = codeCondition(users, principalCode);
    const access = accessibleProjects(tx, identity ?? sql`false`);
    const [row] = await tx.select({
      id: docs.id, code: docs.code, revision: docs.revision, projectCode: projects.code, projectStatus: projects.status,
      actorId: access.actorId, ownerId: access.ownerId, policy: access.policy,
      explicitRole: access.explicitRole, teamMemberId: access.teamMemberId,
    }).from(docs).leftJoin(projects, eq(projects.id, docs.project_id))
      .leftJoin(access, eq(access.projectId, docs.project_id)).where(target).limit(1);
    if (!row) return;
    if (!row.projectCode) throw new DomainError('project_document_not_found', '项目文档不存在');
    if (row.actorId === null || row.policy === null) {
      const [actor] = identity ? await tx.select({ status: users.status }).from(users).where(identity).limit(1) : [];
      if (actor?.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
      throw new DomainError('project_document_forbidden', '当前用户不是项目成员');
    }
    return { ...row, actorId: row.actorId, member: membershipAccess({ ...row, actorId: row.actorId, policy: row.policy }) };
  }

  function nativeHistory(tx: AccessDb, documentId: bigint, metadata: boolean, selected?: number) {
    const { projectDocumentRevisions: revisions, users } = schema;
    return tx.select({
      revision_code: revisions.code, revision: revisions.revision, title: revisions.title, summary: revisions.summary,
      ...(metadata ? {} : { content: revisions.content }), change_summary: revisions.change_summary,
      created_by_user_code: sql<string>`coalesce(${users.code}, '')`, created_at: revisions.created_at,
    }).from(revisions).leftJoin(users, eq(users.id, revisions.created_by))
      .where(and(eq(revisions.document_id, documentId), selected === undefined ? undefined : eq(revisions.revision, selected)))
      .orderBy(desc(revisions.revision));
  }

  function libraryRequirement<T extends { title?: string }>(revision: T, title: string) {
    return { ...revision, title: revision.title ?? title, ...(revision.title === undefined ? { historical_title_unknown: true } : {}) };
  }

  async function getRevision(documentCode: string, principalCode: string, revision: number): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const data = await db.transaction(async tx => {
        const scope = await nativeScope(tx, documentCode, principalCode);
        if (!scope) {
          const source = await requirementDocuments.getLibraryRevision(tx, documentCode, principalCode, revision);
          return { source_kind: 'requirement', document_code: source.documentCode, project_code: source.projectCode,
            ...libraryRequirement(source.revision, source.title) };
        }
        if (!Number.isSafeInteger(revision) || revision < 1) {
          throw new DomainError('project_document_revision_invalid', '文档修订号必须是正整数');
        }
        const [entry] = revision <= scope.revision ? await nativeHistory(tx, scope.id, false, revision) : [];
        if (!entry) throw new DomainError('project_document_revision_not_found', '指定的项目文档版本不存在');
        return { source_kind: 'project', document_code: scope.code, project_code: scope.projectCode, ...entry };
      }, snapshot);
      return { ok: true, data };
    } catch (error) {
      if (error instanceof DomainError && error.code === 'requirement_document_not_found') {
        return fail(new DomainError('project_document_not_found', `交接文档不存在：${documentCode}`));
      }
      return fail(error);
    }
  }

  async function getDocument(documentCode: string, principalCode: string, options: { readOnly?: boolean; history?: 'metadata' } = {}): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const metadata = options.history === 'metadata';
      const readOnly = options.readOnly === true || metadata;
      const native = await db.transaction(async tx => {
        const scope = await nativeScope(tx, documentCode, principalCode);
        if (!scope) return;
        const { projectDocuments: docs, projectDocumentFolders: folders, users } = schema;
        const [entry] = await tx.select({ document: docs, folderCode: folders.code, folderName: folders.name, updatedBy: users.code })
          .from(docs).leftJoin(folders, and(eq(folders.id, docs.folder_id), eq(folders.project_id, docs.project_id)))
          .leftJoin(users, eq(users.id, docs.updated_by)).where(eq(docs.id, scope.id)).limit(1);
        if (!entry) throw new DomainError('project_document_not_found', '项目文档不存在');
        const { document } = entry;
        return {
          document_code: document.code, source_kind: 'project', project_code: scope.projectCode,
          folder_code: entry.folderCode, folder_name: entry.folderName, ...projectDocumentKindView(document.kind),
          title: document.title, summary: document.summary ?? summaryOf(document.content, document.title),
          content: document.content, current_revision: document.revision, status: document.status, outline: outlineOf(document.content),
          revisions: await nativeHistory(tx, document.id, metadata),
          updated_by_user_code: entry.updatedBy, updated_at: document.updated_at,
          can_edit: scope.projectStatus === 'active' && canManage(document.created_by, scope.member, scope.actorId),
        };
      }, snapshot);
      if (native) return { ok: true, data: native };

      const source = await requirementDocuments.getDocument(documentCode, principalCode, undefined, undefined, options.history);
      if (!source.ok) {
        if (source.error.code !== 'requirement_document_not_found') return source;
        const architecture = await architectureDocuments.getDocument(documentCode, principalCode, options.history);
        if (!architecture.ok) {
          if (architecture.error.code !== 'architecture_document_not_found') return architecture;
          const asset = await testing.getAsset(documentCode, principalCode);
          if (!asset.ok) return asset.error.code === 'test_asset_not_found'
            ? fail(new DomainError('project_document_not_found', `交接文档不存在：${documentCode}`)) : asset;
          const project = await findProjectByCode(db, asset.data.project_code);
          if (!project) return fail(new DomainError('project_not_found', `项目不存在：${asset.data.project_code}`));
          const folder = await sourceFolder(project.id, 'testing', readOnly);
          return { ok: true, data: {
            ...testingSummary(asset.data, folder),
            content: asset.data.content, outline: outlineOf(asset.data.content), testing_asset: asset.data,
            revisions: asset.data.revisions.map(revision => ({
              revision_code: revision.revision_code, revision: revision.revision, title: revision.title,
              summary: revision.summary, content: revision.content, change_summary: revision.change_summary,
              created_by_user_code: revision.created_by_user_code, created_at: revision.created_at,
            })),
            updated_by_user_code: asset.data.revisions.find(revision => revision.revision === asset.data.current_revision)?.created_by_user_code ?? null,
          } };
        }
        const project = await findProjectByCode(db, architecture.data.project_code);
        if (!project) return fail(new DomainError('project_not_found', `项目不存在：${architecture.data.project_code}`));
        const folder = await sourceFolder(project.id, 'architecture', readOnly);
        return { ok: true, data: {
          ...architectureSummary(architecture.data, folder),
          content: architecture.data.notes_markdown,
          outline: outlineOf(architecture.data.notes_markdown),
          architecture_document: architecture.data,
          revisions: architecture.data.revisions.map(revision => ({
            revision_code: revision.revision_code, revision: revision.revision, title: revision.title,
            summary: revision.summary, ...('notes_markdown' in revision ? { content: revision.notes_markdown } : {}),
            change_summary: revision.change_summary,
            created_by_user_code: revision.created_by_user_code, created_at: revision.created_at,
          })),
          updated_by_user_code: architecture.data.revisions.find(revision => revision.revision === architecture.data.current_revision)?.created_by_user_code ?? null,
        } };
      }
      const project = await findProjectByCode(db, source.data.project_code);
      if (!project) return fail(new DomainError('project_not_found', `项目不存在：${source.data.project_code}`));
      const folder = await sourceFolder(project.id, 'requirements', readOnly);
      return { ok: true, data: {
        ...requirementSummary(source.data, folder, project.status === 'active' && source.data.can_edit),
        content: source.data.content,
        outline: source.data.outline,
        linked_requirements: source.data.linked_requirements,
        revisions: source.data.revisions.map(revision => libraryRequirement(revision, source.data.title)),
        updated_by_user_code: source.data.revisions.find(revision => revision.revision === source.data.current_revision)?.created_by_user_code ?? null,
      } };
    } catch (error) {
      return fail(error);
    }
  }

  async function reviseDocument(cmd: {
    documentCode: string;
    principalCode: string;
    folderCode?: string | null;
    kind?: ProjectDocumentInputKind;
    title: string;
    summary?: string;
    content: string;
    changeSummary: string;
    status?: ProjectDocumentStatus;
    baseRevision?: number;
  }): Promise<TaskResult<Record<string, unknown>>> {
    try {
      const docs = schema.projectDocuments;
      const identity = { id: docs.id, code: docs.code, project_id: docs.project_id, created_by: docs.created_by };
      const condition = codeCondition(docs, cmd.documentCode);
      const [document, principal] = await Promise.all([
        condition ? db.select(identity).from(docs).where(condition).limit(1).then(rows => rows[0]) : undefined,
        findUserByCode(db, cmd.principalCode),
      ]);
      if (!document) {
        const source = await getDocument(cmd.documentCode, cmd.principalCode);
        if (!source.ok) return source;
        return fail(new DomainError('project_document_source_read_only', '这是业务资料的关联视图，请通过原始文档的编辑入口修订'));
      }
      if (!principal || principal.status !== 'active') return fail(new DomainError('user_not_found', `用户不存在：${cmd.principalCode}`));
      const member = await effectiveProjectMember(db, document.project_id, principal.id);
      if (!member || !canManage(document.created_by, member, principal.id)) return fail(new DomainError('project_document_forbidden', '只有文档创建者或项目管理者可以修订文档'));
      const title = cmd.title.trim();
      const content = cmd.content.replace(/\r\n/g, '\n').trim();
      const changeSummary = cmd.changeSummary.trim();
      if (!title) return fail(new DomainError('project_document_title_required', '交接文档标题不能为空'));
      if (!content) return fail(new DomainError('project_document_content_required', '交接文档正文不能为空'));
      if (!changeSummary) return fail(new DomainError('project_document_change_summary_required', '修订说明不能为空'));
      const summary = cmd.summary?.trim() || summaryOf(content, title);
      if (cmd.baseRevision !== undefined && (!Number.isSafeInteger(cmd.baseRevision) || cmd.baseRevision < 1)) {
        throw new DomainError('project_document_base_revision_invalid', 'base_revision 必须是正整数');
      }
      await db.transaction(async (tx) => {
        await lockLibraryWrite(tx, document.project_id, principal.id);
        const [locked] = await tx.select({
          ...identity, folder_id: docs.folder_id, revision: docs.revision, kind: docs.kind, status: docs.status,
        }).from(docs).where(and(eq(docs.id, document.id), eq(docs.project_id, document.project_id))).for('update');
        if (!locked) throw new DomainError('project_document_not_found', '文档不存在或不属于当前项目');
        const access = await assertProjectAccess(tx, locked.project_id, principal.id, 'write');
        if (!canManage(locked.created_by, access, principal.id)) {
          throw new DomainError('project_document_forbidden', '只有文档创建者或项目管理者可以修订文档');
        }
        if (cmd.baseRevision !== undefined && locked.revision !== cmd.baseRevision) {
          throw new DomainError('project_document_revision_conflict', '文档已更新，请重新加载后合并修改');
        }
        const folder = await folderInProject(tx, locked.project_id,
          cmd.folderCode === undefined ? locked.folder_id : cmd.folderCode);
        assertWritableFolder(await systemAncestor(folder, tx));
        const updatedAt = now();
        const revision = locked.revision + 1;
        await tx.update(schema.projectDocuments).set({
          folder_id: folder?.id ?? null,
          kind: cmd.kind ?? locked.kind,
          title,
          summary,
          content,
          revision,
          status: cmd.status ?? locked.status,
          updated_by: principal.id,
          updated_at: updatedAt,
        }).where(eq(schema.projectDocuments.id, document.id));
        const [storedRevision] = await tx.insert(schema.projectDocumentRevisions).values({
          code: createPublicCode(), document_id: document.id, revision, title, summary, content,
          change_summary: changeSummary, created_by: principal.id, created_at: updatedAt,
        }).returning({ id: schema.projectDocumentRevisions.id });
        if (!storedRevision) throw new DomainError('internal_error', '文档修订创建失败');
        await enqueueProjectDocumentMemory(tx, storedRevision.id);
        const audit = {
          entity_type: 'project_document', entity_id: document.id, principal_id: principal.id,
          base_snapshot: locked.revision, action: 'project_document.revised',
          payload: { document_code: locked.code, folder_code: folder?.code ?? null, kind: cmd.kind ?? locked.kind, revision, change_summary: changeSummary },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), updatedAt));
      });
      return await getDocument(document.code, principal.code);
    } catch (error) {
      return fail(error);
    }
  }

  return { listLibrary, createFolder, updateFolder, createDocument, getDocument, getRevision, reviseDocument };
}

export type ProjectDocumentUseCases = ReturnType<typeof createProjectDocumentUseCases>;
