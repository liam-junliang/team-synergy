import { assertProjectAccess, isProjectManager, type AccessDb } from './project-access.js';
import { accessibleProjects, membershipAccess } from './project-membership.js';
import { lockAggregate } from './aggregate-lock.js';
import { lockProjectWriteRows } from './task-write-authorization.js';
import { and, desc, eq, ilike, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { schema, type Db } from '@team-synergy/persistence';
import { DomainError, assertAuditedChange, toAuditEvent } from '@team-synergy/domain';
import { fail, insertAudit, now, type TaskResult } from './task-service.js';
import {
  designPrototypeContentMetadata,
  designPrototypeRevisionColumns,
  normalizeDesignPrototypeContent,
  type DesignPrototypeContentInput,
  type DesignPrototypeContentMetadata,
} from './design-prototype-content.js';
import { codeCondition, createPublicCode, findDesignPrototypeByCode, isLegacyIdentifier } from './public-code.js';

export const DESIGN_PROTOTYPE_STATUSES = ['draft', 'ready', 'archived'] as const;
export type DesignPrototypeStatus = (typeof DESIGN_PROTOTYPE_STATUSES)[number];

export interface DesignPrototypeRequirementLink {
  requirement_code: string;
  title: string;
  status: string;
  feature_code: string | null;
  feature_name: string | null;
}

export interface DesignPrototypeSummary {
  prototype_code: string;
  project_code: string;
  title: string;
  summary: string;
  status: DesignPrototypeStatus;
  current_revision: number;
  owner_principal_code: string;
  linked_requirements: DesignPrototypeRequirementLink[];
  updated_at: string;
}

export interface DesignPrototypeRevision extends DesignPrototypeContentMetadata {
  revision_code: string;
  revision: number;
  change_summary: string;
  has_notes: boolean;
  created_by_user_code: string;
  created_at: string;
}

export interface DesignPrototypeDetail extends DesignPrototypeSummary, DesignPrototypeContentMetadata {
  html_content: string;
  notes_markdown: string;
  change_summary: string;
  revisions: DesignPrototypeRevision[];
  can_edit: boolean;
}

type PrototypeRow = typeof schema.designPrototypes.$inferSelect;
const { projects, users, features, requirements, projectModules, requirementDocuments,
  designPrototypes: prototypes, designPrototypeRevisions: revisions, designPrototypeRequirements: links } = schema;
const readSnapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const MAX_NOTES_LENGTH = 256 * 1024;

function normalizeNotes(value: string): string {
  const notes = value.replace(/\r\n/g, '\n').trim();
  if (notes.length > MAX_NOTES_LENGTH) {
    throw new DomainError('design_prototype_notes_too_large', '原型配套说明不能超过 256 KiB');
  }
  return notes;
}

function normalizeRequirementCodes(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function normalizeStatus(value: DesignPrototypeStatus | undefined, fallback: DesignPrototypeStatus): DesignPrototypeStatus {
  const status = value ?? fallback;
  if (!DESIGN_PROTOTYPE_STATUSES.includes(status)) {
    throw new DomainError('design_prototype_status_invalid', `不支持的原型状态：${status}`);
  }
  return status;
}

function canRevise(role: string, prototype: PrototypeRow, actorId: bigint) {
  return role !== 'viewer' && (isProjectManager(role) || prototype.owner_principal_id === actorId);
}

async function activeActor(db: AccessDb, principalCode: string) {
  const condition = codeCondition(users, principalCode);
  const [actor] = condition ? await db.select({ id: users.id, status: users.status }).from(users).where(condition).limit(1) : [];
  if (actor?.status !== 'active') throw new DomainError('user_not_found', `用户不存在：${principalCode}`);
  return actor.id;
}

async function resolveRequirements(tx: AccessDb, projectId: bigint, values: string[]) {
  const codes = normalizeRequirementCodes(values);
  if (!codes.length) return [];
  const rows = await tx.select({
    id: requirements.id, code: requirements.code, legacy: requirements.legacy_code,
    featureId: requirements.feature_id, featureProject: features.project_id,
    moduleId: requirements.module_id, moduleProject: projectModules.project_id,
    documentId: requirements.document_id, documentProject: requirementDocuments.project_id,
  }).from(requirements)
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
    .where(or(sql`${requirements.code} = any(${sql.param(codes)}::text[])`,
      sql`${requirements.legacy_code} = any(${sql.param(codes)}::text[])`));
  const byCode = new Map(rows.map(row => [row.code, row]));
  const byLegacy = new Map(rows.map(row => [row.legacy, row]));
  const unique = new Map<bigint, { id: bigint; code: string }>();
  for (const code of codes) {
    const row = (isLegacyIdentifier(code) ? byLegacy : byCode).get(code);
    if (!row) throw new DomainError('requirement_not_found', `需求不存在：${code}`);
    const scopes = [row.featureProject, row.moduleProject, row.documentProject].filter(id => id !== null);
    if (scopes.some(id => id !== scopes[0])) {
      throw new DomainError('requirement_project_mismatch', `需求 ${row.code} 的项目上下文不一致`);
    }
    if (scopes[0] !== projectId || (row.featureId !== null && row.featureProject === null)
      || (row.moduleId !== null && row.moduleProject === null) || (row.documentId !== null && row.documentProject === null)) {
      throw new DomainError('design_prototype_requirement_project_mismatch', `需求 ${code} 不属于当前项目`);
    }
    unique.set(row.id, { id: row.id, code: row.code });
  }
  return [...unique.values()];
}

async function insertLinks(tx: AccessDb, prototypeId: bigint, selected: { id: bigint }[]) {
  if (!selected.length) return;
  const ids = selected.map(item => item.id);
  await tx.insert(links).select(tx.select({
    prototype_id: sql<bigint>`${prototypeId}::bigint`.as('prototype_id'),
    requirement_id: sql<bigint>`selected.id`.as('requirement_id'),
  }).from(sql`unnest(${sql.param(ids)}::bigint[]) as selected(id)`));
}

// Exclude migrated or incomplete references without hiding the prototype or its other links.
function visiblePrototypes(db: AccessDb, principalCode: string, filter?: SQL) {
  const access = accessibleProjects(db, codeCondition(users, principalCode) ?? sql`false`);
  const linked = db.select({
    items: sql<DesignPrototypeRequirementLink[]>`jsonb_agg(jsonb_build_object(
      'requirement_code', ${requirements.code}, 'title', ${requirements.title}, 'status', ${requirements.state},
      'feature_code', ${features.code}, 'feature_name', ${features.title}
    ) order by ${requirements.id})`.as('items'),
  }).from(links)
    .innerJoin(requirements, eq(links.requirement_id, requirements.id))
    .leftJoin(features, eq(features.id, requirements.feature_id))
    .leftJoin(projectModules, eq(projectModules.id, requirements.module_id))
    .leftJoin(requirementDocuments, eq(requirementDocuments.id, requirements.document_id))
    .where(and(eq(links.prototype_id, prototypes.id),
      or(isNotNull(requirements.feature_id), isNotNull(requirements.module_id), isNotNull(requirements.document_id)),
      or(isNull(requirements.feature_id), eq(features.project_id, prototypes.project_id)),
      or(isNull(requirements.module_id), eq(projectModules.project_id, prototypes.project_id)),
      or(isNull(requirements.document_id), eq(requirementDocuments.project_id, prototypes.project_id)),
    )).as('linked');
  return db.select({
    projectCode: projects.code, projectStatus: projects.status, prototype: prototypes,
    ownerCode: users.code, links: linked.items, actorId: access.actorId,
    policy: access.policy, ownerId: access.ownerId, explicitRole: access.explicitRole, teamMemberId: access.teamMemberId,
  }).from(projects)
    .innerJoin(access, eq(access.projectId, projects.id))
    .leftJoin(prototypes, and(eq(prototypes.project_id, projects.id), filter))
    .leftJoin(users, eq(users.id, prototypes.owner_principal_id))
    .leftJoinLateral(linked, sql`true`);
}

type VisibleRow = Awaited<ReturnType<typeof visiblePrototypes>>[number];

function summary(row: VisibleRow, prototype: PrototypeRow): DesignPrototypeSummary {
  return {
    prototype_code: prototype.code, project_code: row.projectCode, title: prototype.title,
    summary: prototype.summary, status: prototype.status, current_revision: prototype.current_revision,
    owner_principal_code: row.ownerCode ?? '', linked_requirements: row.links ?? [], updated_at: prototype.updated_at,
  };
}

async function denyPrototype(db: AccessDb, prototypeCode: string, principalCode: string, download = false): Promise<never> {
  const [exists] = await db.select({ id: prototypes.id }).from(prototypes).where(eq(prototypes.code, prototypeCode.trim())).limit(1);
  if (!exists) throw new DomainError('design_prototype_not_found', `设计原型不存在：${prototypeCode}`);
  await activeActor(db, principalCode);
  throw new DomainError('design_prototype_forbidden', download ? '只有当前项目成员可以下载原型文件' : '只有当前项目成员可以查看原型');
}

async function detail(db: AccessDb, prototypeCode: string, principalCode: string): Promise<DesignPrototypeDetail> {
  const [row] = await visiblePrototypes(db, principalCode).where(eq(prototypes.code, prototypeCode.trim())).limit(1);
  if (!row?.prototype) return denyPrototype(db, prototypeCode, principalCode);
  const head = row.prototype;
  const isCurrent = eq(revisions.revision, head.current_revision);
  // Older HTML revisions can represent images. Only their marker tags are needed to classify history.
  const history = await db.select({
    ...designPrototypeRevisionColumns,
    html_content: sql<string>`case when ${isCurrent} then ${revisions.html_content}
      when ${revisions.content_kind} = 'html' then coalesce((select string_agg(tag[1], '>')
        from regexp_matches(${revisions.html_content}, '<meta[^>]*acp-prototype-kind[^>]*', 'gi') tag), '')
      else '' end`,
    notes_markdown: sql<string>`case when ${isCurrent} then ${revisions.notes_markdown} else '' end`,
    hasNotes: sql<boolean>`${revisions.notes_markdown} ~ '[^[:space:]]'`,
    author: users.code,
  }).from(revisions).leftJoin(users, eq(users.id, revisions.created_by))
    .where(eq(revisions.prototype_id, head.id)).orderBy(desc(revisions.revision));
  const current = history.find(revision => revision.revision === head.current_revision);
  if (!current) throw new DomainError('design_prototype_revision_missing', '原型当前版本不存在');
  return {
    ...summary(row, head), ...designPrototypeContentMetadata(head.code, current),
    html_content: current.html_content, notes_markdown: current.notes_markdown, change_summary: current.change_summary,
    revisions: history.map(revision => ({
      ...designPrototypeContentMetadata(head.code, revision), revision_code: revision.code,
      revision: revision.revision, change_summary: revision.change_summary, has_notes: revision.hasNotes,
      created_by_user_code: revision.author ?? '', created_at: revision.created_at,
    })),
    can_edit: row.projectStatus === 'active' && head.status !== 'archived' && canRevise(membershipAccess(row).role, head, row.actorId),
  };
}

export function createDesignPrototypeUseCases(db: Db) {
  async function createPrototype(cmd: {
    projectCode: string;
    title: string;
    summary?: string;
    notesMarkdown?: string;
    requirementCodes?: string[];
    status?: DesignPrototypeStatus;
    principalCode: string;
  } & DesignPrototypeContentInput): Promise<TaskResult<DesignPrototypeDetail>> {
    try {
      const condition = codeCondition(projects, cmd.projectCode);
      const [project] = condition ? await db.select({ id: projects.id }).from(projects).where(condition).limit(1) : [];
      if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
      const actorId = await activeActor(db, cmd.principalCode);
      await assertProjectAccess(db, project.id, actorId, 'write');
      const title = cmd.title.trim();
      if (!title) throw new DomainError('design_prototype_title_required', '原型标题不能为空');
      const content = normalizeDesignPrototypeContent(cmd);
      const notesMarkdown = normalizeNotes(cmd.notesMarkdown ?? '');
      const status = normalizeStatus(cmd.status, 'draft');
      if (status === 'archived') throw new DomainError('design_prototype_initial_status_invalid', '新原型不能直接归档');
      const data = await db.transaction(async tx => {
        await lockAggregate(tx, 'project', project.id);
        await lockProjectWriteRows(tx, project.id, actorId);
        await assertProjectAccess(tx, project.id, actorId, 'write');
        const selected = await resolveRequirements(tx, project.id, cmd.requirementCodes ?? []);
        const changedAt = now();
        const [created] = await tx.insert(prototypes).values({
          code: createPublicCode(), project_id: project.id, title, summary: cmd.summary?.trim() ?? '',
          status, current_revision: 1, owner_principal_id: actorId, created_at: changedAt, updated_at: changedAt,
        }).returning({ id: prototypes.id, code: prototypes.code });
        if (!created) throw new DomainError('internal_error', '原型创建失败');
        await tx.insert(revisions).values({
          code: createPublicCode(), prototype_id: created.id, revision: 1, ...content, notes_markdown: notesMarkdown,
          change_summary: '初始原型', created_by: actorId, created_at: changedAt,
        });
        await insertLinks(tx, created.id, selected);
        const audit = {
          entity_type: 'design_prototype', entity_id: created.id, principal_id: actorId, base_snapshot: 0,
          to: status, action: 'design_prototype.created',
          payload: { prototype_code: created.code, revision: 1, requirement_codes: selected.map(item => item.code) },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return detail(tx, created.code, cmd.principalCode);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function listPrototypes(cmd: {
    projectCode: string;
    principalCode: string;
    query?: string;
    status?: DesignPrototypeStatus;
  }): Promise<TaskResult<DesignPrototypeSummary[]>> {
    try {
      const target = codeCondition(projects, cmd.projectCode);
      const query = cmd.query?.trim();
      const filter = and(
        cmd.status ? eq(prototypes.status, cmd.status) : undefined,
        query ? or(ilike(prototypes.title, `%${query}%`), ilike(prototypes.summary, `%${query}%`)) : undefined,
      );
      const rows = target ? await visiblePrototypes(db, cmd.principalCode, filter)
        .where(target).orderBy(desc(prototypes.updated_at), desc(prototypes.id)) : [];
      if (!rows.length) {
        const [project] = target ? await db.select({ id: projects.id }).from(projects).where(target).limit(1) : [];
        if (!project) throw new DomainError('project_not_found', `项目不存在：${cmd.projectCode}`);
        await activeActor(db, cmd.principalCode);
        throw new DomainError('design_prototype_forbidden', '只有当前项目成员可以查看原型');
      }
      if (cmd.status) normalizeStatus(cmd.status, 'draft');
      return { ok: true, data: rows.flatMap(row => row.prototype ? [summary(row, row.prototype)] : []) };
    } catch (error) { return fail(error); }
  }

  async function getPrototype(prototypeCode: string, principalCode: string): Promise<TaskResult<DesignPrototypeDetail>> {
    try {
      const data = await db.transaction(tx => detail(tx, prototypeCode, principalCode), readSnapshot);
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function revisePrototype(cmd: {
    prototypeCode: string;
    baseRevision?: number;
    title: string;
    summary: string;
    notesMarkdown?: string;
    requirementCodes?: string[];
    status?: DesignPrototypeStatus;
    changeSummary: string;
    principalCode: string;
  } & DesignPrototypeContentInput): Promise<TaskResult<DesignPrototypeDetail>> {
    try {
      const prototype = await findDesignPrototypeByCode(db, cmd.prototypeCode);
      if (!prototype) throw new DomainError('design_prototype_not_found', `设计原型不存在：${cmd.prototypeCode}`);
      const actorId = await activeActor(db, cmd.principalCode);
      const forbidden = () => new DomainError('design_prototype_forbidden', '只有原型负责人或项目管理者可以修订');
      const initial = await assertProjectAccess(db, prototype.project_id, actorId, 'write');
      if (!canRevise(initial.role, prototype, actorId)) throw forbidden();
      const data = await db.transaction(async tx => {
        // Revision and head triggers acquire this exclusive project lock. Take it before any row locks.
        await lockAggregate(tx, 'project', prototype.project_id);
        await lockProjectWriteRows(tx, prototype.project_id, actorId);
        const target = and(eq(prototypes.id, prototype.id), eq(prototypes.project_id, prototype.project_id));
        const [head] = await tx.select().from(prototypes).where(target).for('update');
        if (!head) throw new DomainError('design_prototype_not_found', '设计原型不存在或不属于当前项目');
        const access = await assertProjectAccess(tx, head.project_id, actorId, 'write');
        if (!canRevise(access.role, head, actorId)) throw forbidden();
        if (head.status === 'archived') throw new DomainError('design_prototype_archived', '已归档原型不能继续修订');
        if (cmd.baseRevision !== undefined) {
          if (!Number.isSafeInteger(cmd.baseRevision) || cmd.baseRevision < 1) {
            throw new DomainError('design_prototype_revision_invalid', '原型修订号必须是正整数');
          }
          if (cmd.baseRevision !== head.current_revision) {
            throw new DomainError('design_prototype_revision_conflict', '设计原型已更新，请重新加载后合并修改');
          }
        }
        const title = cmd.title.trim();
        const changeSummary = cmd.changeSummary.trim();
        if (!title) throw new DomainError('design_prototype_title_required', '原型标题不能为空');
        if (!changeSummary) throw new DomainError('design_prototype_change_summary_required', '修订时必须说明本次变更');
        const inheritHtml = cmd.htmlContent === undefined && cmd.contentKind !== 'file' && cmd.contentKind !== 'url';
        const inheritFile = cmd.fileContentBase64 === undefined &&
          (cmd.contentKind === 'file' || (cmd.contentKind === undefined && !cmd.htmlContent?.trim()));
        const [current] = await tx.select({
          ...designPrototypeRevisionColumns,
          html_content: inheritHtml ? revisions.html_content : sql<string>`''`,
          notes_markdown: cmd.notesMarkdown === undefined ? revisions.notes_markdown : sql<string>`''`,
          file_content_base64: inheritFile ? revisions.file_content_base64 : sql<null>`null`,
        }).from(revisions).where(and(eq(revisions.prototype_id, head.id), eq(revisions.revision, head.current_revision)));
        if (!current) throw new DomainError('design_prototype_revision_missing', '原型当前版本不存在');
        const content = normalizeDesignPrototypeContent(cmd, current);
        const notes = cmd.notesMarkdown === undefined ? current.notes_markdown : normalizeNotes(cmd.notesMarkdown);
        const status = normalizeStatus(cmd.status, head.status);
        const selected = await resolveRequirements(tx, head.project_id, cmd.requirementCodes ?? []);
        const changedAt = now();
        const revision = head.current_revision + 1;
        await tx.insert(revisions).values({
          code: createPublicCode(), prototype_id: head.id, revision, ...content, notes_markdown: notes,
          change_summary: changeSummary, created_by: actorId, created_at: changedAt,
        });
        await tx.delete(links).where(eq(links.prototype_id, head.id));
        await insertLinks(tx, head.id, selected);
        await tx.update(prototypes).set({ title, summary: cmd.summary.trim(), status,
          current_revision: revision, updated_at: changedAt }).where(target);
        const audit = {
          entity_type: 'design_prototype', entity_id: head.id, principal_id: actorId,
          base_snapshot: head.current_revision, from: head.status, to: status, action: 'design_prototype.revised',
          payload: { revision, change_summary: changeSummary, requirement_codes: selected.map(item => item.code) },
        };
        assertAuditedChange(audit);
        await insertAudit(tx, toAuditEvent(audit, createPublicCode(), changedAt));
        return detail(tx, head.code, cmd.principalCode);
      });
      return { ok: true, data };
    } catch (error) { return fail(error); }
  }

  async function getPrototypeFile(prototypeCode: string, principalCode: string, revision?: number): Promise<TaskResult<{
    file_name: string;
    bytes: Buffer;
  }>> {
    try {
      const data = await db.transaction(async tx => {
        const access = accessibleProjects(tx, codeCondition(users, principalCode) ?? sql`false`);
        const [prototype] = await tx.select({ id: prototypes.id, revision: prototypes.current_revision }).from(prototypes)
          .innerJoin(access, eq(access.projectId, prototypes.project_id)).where(eq(prototypes.code, prototypeCode.trim())).limit(1);
        if (!prototype) return denyPrototype(tx, prototypeCode, principalCode, true);
        const version = revision ?? prototype.revision;
        if (!Number.isSafeInteger(version) || version < 1) {
          throw new DomainError('design_prototype_revision_invalid', '原型修订号必须是正整数');
        }
        const [file] = await tx.select({ name: revisions.file_name, content: revisions.file_content_base64 })
          .from(revisions).where(and(eq(revisions.prototype_id, prototype.id), eq(revisions.revision, version),
            eq(revisions.content_kind, 'file'))).limit(1);
        if (!file?.name || file.content === null) throw new DomainError('design_prototype_file_not_found', '指定版本没有可下载的原型文件');
        return { name: file.name, content: file.content };
      }, readSnapshot);
      return { ok: true, data: { file_name: data.name, bytes: Buffer.from(data.content, 'base64') } };
    } catch (error) { return fail(error); }
  }

  return { createPrototype, listPrototypes, getPrototype, revisePrototype, getPrototypeFile };
}

export type DesignPrototypeUseCases = ReturnType<typeof createDesignPrototypeUseCases>;
