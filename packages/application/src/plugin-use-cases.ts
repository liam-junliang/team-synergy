import { createHash } from 'node:crypto';
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, ne, notExists, or } from 'drizzle-orm';
import {
  diagramDesignHosts, isPublicCode, maxPluginArtifactBytes, pluginActions, pluginHosts, pluginKinds, pluginScopes,
  type PluginAction, type PluginCatalogItem, type PluginCreateInput, type PluginDetail, type PluginHost,
  type PluginKind, type PluginList, type PluginReleaseInput, type PluginRevisionReference, type PluginScope, type PluginTarget, type PluginVersion,
} from '@team-synergy/contracts';
import { DomainError, toAuditEvent } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { platformSkillReleaseRegistry } from './platform-skill-release.js';
import { assertProjectAccess, projectCapabilities, resolveProjectAccess } from './project-access.js';
import { createPublicCode } from './public-code.js';
import { insertAudit, now } from './task-service.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Principal = typeof schema.users.$inferSelect;
type Plugin = typeof schema.agentPlugins.$inferSelect;
type Release = typeof schema.agentPluginVersions.$inferSelect;
type Target = typeof schema.agentPluginTargets.$inferInsert;
type Save = typeof schema.agentPluginSaves.$inferSelect;
type Actor = { principalCode: string };
type PluginCommand = Actor & { code: string };
type VersionCommand = PluginCommand & { revision: number };
type ArtifactInput = { host: PluginHost; filename: string; bytes: Buffer };
type ScopeAccess = { read: boolean; write: boolean; manage: boolean; projectCode: string | null };
type Source = { plugin: Plugin; release: Release };

function invalid(message: string): never { throw new DomainError('plugin_invalid', message); }
function conflict(message: string): never { throw new DomainError('plugin_conflict', message); }
function forbidden(): never { throw new DomainError('plugin_forbidden', '当前身份没有插件维护权限'); }
function notFound(): never { throw new DomainError('plugin_not_found', '插件或发布版本不存在'); }
function archived(plugin: Plugin) { if (plugin.archived_at) conflict('插件已下架'); }

function text(value: string | undefined, label: string, max: number, required = false) {
  if (value !== undefined && typeof value !== 'string') invalid(`${label}必须是文本`);
  const result = value?.trim() ?? '';
  if (result.length > max || (required && !result)) invalid(`${label}无效或超过 ${max} 个字符`);
  return result;
}
function link(value: string | undefined) {
  const url = text(value, '来源链接', 2048);
  if (!url) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return invalid('来源链接无效'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) invalid('来源链接必须是无内嵌凭据的 HTTP(S) 地址');
  return parsed.href;
}
function hostValue(host: PluginHost) {
  if (!pluginHosts.includes(host)) invalid('不支持该插件宿主');
  return host;
}
function revisionValue(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) invalid('插件修订号无效');
  return value;
}

function releaseInput(input: PluginReleaseInput, kind: PluginKind, mayVerify: boolean) {
  if (!input || !Array.isArray(input.targets) || input.targets.length > pluginHosts.length) invalid('插件交付目标无效');
  const source_url = link(input.source_url);
  const source_commit = text(input.source_commit, '来源提交', 64) || null;
  if (source_commit && !/^[a-f\d]{7,64}$/i.test(source_commit)) invalid('来源提交必须是 Git 提交摘要');
  const seen = new Set<PluginHost>();
  const targets = input.targets.map(item => {
    const host = hostValue(item.host);
    if (seen.has(host)) invalid('一个版本的宿主交付项不得重复');
    seen.add(host);
    const source = link(item.source_url);
    const host_version = text(item.host_version, '宿主验证版本', 100) || null;
    if (kind === 'hosted' && source) invalid('实体插件交付项须上传宿主安装包');
    if (mayVerify && item.verified && !host_version) invalid('已验证交付项必须声明实际宿主版本');
    return {
      host, source_url: source, host_version, artifact_id: null,
      installation_instructions: text(item.installation_instructions, '安装说明', 6000),
      verified: mayVerify && item.verified === true,
    };
  });
  if (kind === 'virtual' && !source_url && !targets.some(target => target.source_url)) invalid('虚拟插件需要一个来源链接');
  if (kind === 'hosted' && !targets.length) invalid('实体插件至少需要一个宿主交付项');
  return {
    name: text(input.name, '插件名称', 120, true), version: text(input.version, '展示版本', 100, true),
    description: text(input.description, '插件简介', 2500), source_url, source_commit,
    license: text(input.license, '许可证', 120) || null, change_summary: text(input.change_summary, '变更说明', 2500),
    targets,
  };
}

function artifactInput(input: ArtifactInput) {
  const host = hostValue(input.host);
  const filename = text(input.filename, '文件名', 160, true);
  const hasControl = [...filename].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  if (filename !== input.filename || hasControl || /[<>:"/\\|?*]/u.test(filename) ||
      !filename.toLowerCase().endsWith(host === 'dsh' ? '.tgz' : '.zip')) invalid('安装包文件名或格式与宿主不匹配');
  if (!Buffer.isBuffer(input.bytes) || !input.bytes.length || input.bytes.length > maxPluginArtifactBytes) {
    invalid('安装包须为有效文件且不超过 25 MiB');
  }
  return { host, filename, bytes: input.bytes, sha256: createHash('sha256').update(input.bytes).digest('hex'), size_bytes: input.bytes.length };
}

async function getPrincipal(tx: Tx, principalCode: string) {
  const [actor] = await tx.select().from(schema.users).where(eq(schema.users.code, principalCode)).for('share');
  if (!actor || actor.status !== 'active' || actor.deleted_at || actor.pending_deletion) forbidden();
  return actor;
}
async function getPlugin(tx: Tx, code: string) {
  const [plugin] = await tx.select().from(schema.agentPlugins).where(eq(schema.agentPlugins.code, code)).limit(1);
  if (!plugin) notFound();
  return plugin;
}
async function getRelease(tx: Tx, plugin: Plugin, revision: number) {
  const [release] = await tx.select().from(schema.agentPluginVersions)
    .where(and(eq(schema.agentPluginVersions.plugin_id, plugin.id), eq(schema.agentPluginVersions.revision, revisionValue(revision)))).limit(1);
  if (!release) notFound();
  return release;
}
async function getProject(tx: Tx, projectCode?: string) {
  if (!projectCode) invalid('请选择一个项目');
  const [project] = await tx.select().from(schema.projects).where(eq(schema.projects.code, projectCode)).limit(1);
  if (!project) throw new DomainError('project_not_found', '项目不存在');
  return project;
}
async function lockProject(tx: Tx, projectId: bigint, mode: 'share' | 'update') {
  const [project] = await tx.select({ team_id: schema.projects.team_id }).from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  if (!project) notFound();
  await tx.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.id, project.team_id)).for('share');
  await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, projectId)).for(mode);
}
async function lockPlugin(tx: Tx, initial: Plugin, mode: 'share' | 'update') {
  if (initial.project_id !== null) await lockProject(tx, initial.project_id, mode);
  const [plugin] = await tx.select().from(schema.agentPlugins).where(eq(schema.agentPlugins.id, initial.id)).for(mode);
  if (!plugin) notFound();
  return plugin;
}
async function scopeAccess(tx: Tx, plugin: Plugin, actor: Principal): Promise<ScopeAccess> {
  if (plugin.scope_type === 'platform') {
    return { read: true, write: actor.is_system_admin, manage: actor.is_system_admin, projectCode: null };
  }
  if (plugin.scope_type === 'personal') {
    const owner = plugin.principal_id === actor.id;
    return { read: owner, write: owner, manage: owner, projectCode: null };
  }
  if (plugin.project_id === null) notFound();
  const access = await resolveProjectAccess(tx, plugin.project_id, actor.id);
  const [project] = access ? await tx.select({ code: schema.projects.code, status: schema.projects.status })
    .from(schema.projects).where(eq(schema.projects.id, plugin.project_id)) : [];
  const capabilities = projectCapabilities(access?.role);
  return {
    read: capabilities.read && !!project, write: capabilities.write && project?.status === 'active',
    manage: capabilities.manage && project?.status === 'active', projectCode: project?.code ?? null,
  };
}
function canEdit(plugin: Plugin, access: ScopeAccess, actor: Principal, release?: Release) {
  return !plugin.archived_at && access.write && (access.manage || (release?.created_by ?? plugin.creator_principal_id) === actor.id);
}

async function sourceOf(tx: Tx, release: Release, locking = false): Promise<Source | null> {
  if (release.source_platform_version_id === null) return null;
  const [initial] = await tx.select().from(schema.agentPluginVersions)
    .where(eq(schema.agentPluginVersions.id, release.source_platform_version_id)).limit(1);
  if (!initial) return null;
  const query = tx.select().from(schema.agentPlugins).where(eq(schema.agentPlugins.id, initial.plugin_id));
  const [plugin] = locking ? await query.for('share') : await query.limit(1);
  if (!plugin || plugin.scope_type !== 'platform') return null;
  return { plugin, release: locking ? await getRelease(tx, plugin, initial.revision) : initial };
}
function isLive(source: Source | null) {
  return !!source && !source.plugin.archived_at && source.release.status === 'published';
}
function downloadable(plugin: Plugin, release: Release, source: Source | null) {
  return !plugin.archived_at && release.status === 'published' &&
    (release.source_platform_version_id === null || isLive(source));
}
async function targetsFor(tx: Tx, versionId: bigint) {
  return tx.select().from(schema.agentPluginTargets).where(eq(schema.agentPluginTargets.plugin_version_id, versionId));
}
async function targetDtos(tx: Tx, release: Release): Promise<PluginTarget[]> {
  const targets = schema.agentPluginTargets;
  const artifacts = schema.agentPluginArtifacts;
  const rows = await tx.select({
    host: targets.host, source_url: targets.source_url, installation_instructions: targets.installation_instructions,
    host_version: targets.host_version, verified: targets.verified, filename: artifacts.filename, sha256: artifacts.sha256, size_bytes: artifacts.size_bytes,
  }).from(targets).leftJoin(artifacts, eq(artifacts.id, targets.artifact_id)).where(eq(targets.plugin_version_id, release.id));
  return rows.sort((a, b) => pluginHosts.indexOf(a.host) - pluginHosts.indexOf(b.host));
}
function canReadProjectReview(plugin: Plugin, release: Release, actor: Principal, access: ScopeAccess) {
  return plugin.scope_type === 'project' && access.read && (access.manage || release.created_by === actor.id);
}
async function releaseDto(
  tx: Tx, plugin: Plugin, release: Release, actor: Principal, access: ScopeAccess, source: Source | null,
  reviewNames?: ReadonlyMap<bigint, string>,
): Promise<PluginVersion> {
  const inactive = !!plugin.archived_at || release.status === 'withdrawn' ||
    (release.source_platform_version_id !== null && !isLive(source));
  const targets = await targetDtos(tx, release);
  const canReadReview = canReadProjectReview(plugin, release, actor, access);
  const attribution = reviewNames && canReadReview ? {
    submitted_by_name: reviewNames.get(release.created_by) ?? null,
    reviewed_by_name: release.reviewed_by === null ? null : reviewNames.get(release.reviewed_by) ?? null,
  } : {};
  return {
    revision: release.revision, base_revision: release.base_revision, status: release.status, name: release.name,
    version: release.version, description: release.description, source_url: inactive ? null : release.source_url, source_commit: release.source_commit,
    license: release.license, change_summary: release.change_summary,
    review_reason: plugin.scope_type !== 'project' || canReadReview ? release.review_reason : null,
    ...attribution,
    source_plugin_code: source?.plugin.code ?? null, source_revision: source?.release.revision ?? null,
    created_at: release.created_at, published_at: release.published_at,
    can_edit: release.status === 'draft' && release.source_platform_version_id === null && canEdit(plugin, access, actor, release),
    targets: inactive ? targets.map(target => ({
      ...target, source_url: null, filename: null, sha256: null, size_bytes: null, installation_instructions: '',
    })) : targets,
  };
}
async function visibleVersions(tx: Tx, plugin: Plugin, actor: Principal, access: ScopeAccess, publishedOnly: boolean) {
  if (!access.read) return [];
  const releases = await tx.select().from(schema.agentPluginVersions).where(eq(schema.agentPluginVersions.plugin_id, plugin.id))
    .orderBy(desc(schema.agentPluginVersions.revision));
  const visible: { row: Release; source: Source | null }[] = [];
  for (const row of releases) {
    const source = await sourceOf(tx, row);
    if (downloadable(plugin, row, source) || (!publishedOnly && (access.manage || actor.id === row.created_by))) {
      visible.push({ row, source });
    }
  }
  return visible;
}

async function catalogVersion(tx: Tx, plugin: Plugin, actor: Principal, access: ScopeAccess, publishedOnly: boolean) {
  if (!access.read) return null;
  const versions = schema.agentPluginVersions;
  const latest = (authorId?: bigint) => tx.select().from(versions).where(and(
    eq(versions.plugin_id, plugin.id), authorId === undefined ? undefined : eq(versions.created_by, authorId),
  )).orderBy(desc(versions.revision)).limit(1);
  const describe = async (row: Release) => ({ row, source: await sourceOf(tx, row) });
  if (!publishedOnly && access.manage) {
    const [row] = await latest();
    return row ? describe(row) : null;
  }
  const [authored] = publishedOnly ? [] : await latest(actor.id);
  if (authored && (plugin.current_revision === null || authored.revision >= plugin.current_revision)) return describe(authored);
  if (plugin.current_revision !== null && !plugin.archived_at) {
    const [current] = await tx.select().from(versions).where(and(
      eq(versions.plugin_id, plugin.id), eq(versions.revision, plugin.current_revision),
    )).limit(1);
    if (current) {
      const selected = await describe(current);
      if (downloadable(plugin, current, selected.source)) return selected;
    }
  }
  return authored ? describe(authored) : null;
}

function item(plugin: Plugin, actor: Principal, access: ScopeAccess, selected: PluginVersion, save?: Save, savedRevision?: number): PluginCatalogItem {
  return {
    code: plugin.code, scope_type: plugin.scope_type, project_code: access.projectCode,
    kind: plugin.kind, skill_code: plugin.skill_code, current_revision: plugin.current_revision,
    selected_revision: selected.revision, archived: plugin.archived_at !== null, saved: !!save, saved_revision: savedRevision ?? null,
    can_edit: canEdit(plugin, access, actor), can_review: !plugin.archived_at && access.manage,
    can_archive: !plugin.archived_at && access.manage, release: selected,
  };
}
function staleSave(plugin: Plugin): PluginCatalogItem {
  return {
    code: plugin.code, scope_type: plugin.scope_type, project_code: null, kind: null, skill_code: null, current_revision: null,
    selected_revision: null, archived: false, saved: true, saved_revision: null,
    can_edit: false, can_review: false, can_archive: false, release: null,
  };
}
async function lookupSave(tx: Tx, plugin: Plugin, actor: Principal) {
  const [save] = await tx.select().from(schema.agentPluginSaves)
    .where(and(eq(schema.agentPluginSaves.plugin_id, plugin.id), eq(schema.agentPluginSaves.principal_id, actor.id))).limit(1);
  return save;
}
async function savedRelease(tx: Tx, plugin: Plugin, access: ScopeAccess, save?: Save) {
  if (!save || !access.read) return null;
  const [row] = await tx.select().from(schema.agentPluginVersions).where(and(
    eq(schema.agentPluginVersions.id, save.plugin_version_id), eq(schema.agentPluginVersions.plugin_id, plugin.id),
  )).limit(1);
  const source = row ? await sourceOf(tx, row) : null;
  return row && downloadable(plugin, row, source) ? { row, source } : null;
}
async function savedItem(tx: Tx, plugin: Plugin, actor: Principal, access: ScopeAccess, save: Save) {
  const pinned = await savedRelease(tx, plugin, access, save);
  if (!pinned) return staleSave(plugin);
  const { row, source } = pinned;
  return item(plugin, actor, access, await releaseDto(tx, plugin, row, actor, access, source), save, row.revision);
}
async function detail(tx: Tx, plugin: Plugin, actor: Principal, preferSaved = false): Promise<PluginDetail> {
  const access = await scopeAccess(tx, plugin, actor);
  const visible = await visibleVersions(tx, plugin, actor, access, false);
  const save = await lookupSave(tx, plugin, actor);
  const saved = save && visible.find(({ row, source }) => row.id === save.plugin_version_id && downloadable(plugin, row, source));
  const useSaved = preferSaved && !!save;
  const selected = useSaved
    ? saved
    : (access.manage || visible[0]?.row.created_by === actor.id ? visible[0] : visible.find(({ row }) => row.revision === plugin.current_revision));
  if (!selected) {
    if (useSaved) return { ...staleSave(plugin), versions: [] };
    notFound();
  }
  const reviewIds = new Set<bigint>();
  for (const { row } of visible) {
    if (!canReadProjectReview(plugin, row, actor, access)) continue;
    reviewIds.add(row.created_by);
    if (row.reviewed_by !== null) reviewIds.add(row.reviewed_by);
  }
  const reviewers = reviewIds.size ? await tx.select({ id: schema.users.id, name: schema.users.display_name })
    .from(schema.users).where(inArray(schema.users.id, [...reviewIds])) : [];
  const reviewNames = new Map(reviewers.map(({ id, name }) => [id, name]));
  const versions: PluginVersion[] = [];
  for (const { row, source } of visible) versions.push(await releaseDto(tx, plugin, row, actor, access, source, reviewNames));
  const release = versions.find(row => row.revision === selected.row.revision);
  if (!release) notFound();
  return { ...item(plugin, actor, access, release, save, saved?.row.revision), versions };
}
async function audit(tx: Tx, plugin: Plugin, actor: Principal, action: string, payload: Record<string, unknown> = {}) {
  await insertAudit(tx, toAuditEvent({
    entity_type: 'agent_plugin', entity_id: plugin.id, principal_id: actor.id,
    base_snapshot: plugin.current_revision ?? 0, action: `agent_plugin.${action}`, payload,
  }, createPublicCode(), now()));
}

async function publicationBase(tx: Tx, plugin: Plugin) {
  if (plugin.current_revision !== null) return plugin.current_revision;
  // Withdrawing the current release does not reset the publication history.
  const versions = schema.agentPluginVersions;
  const [last] = await tx.select({ revision: versions.revision }).from(versions)
    .where(and(eq(versions.plugin_id, plugin.id), isNotNull(versions.published_at)))
    .orderBy(desc(versions.revision)).limit(1);
  return last?.revision ?? null;
}

async function makeRelease(
  tx: Tx, plugin: Plugin, actor: Principal,
  input: Pick<Release, 'name' | 'version' | 'description' | 'source_url' | 'source_commit' | 'license' | 'change_summary'>,
  targets: Omit<Target, 'plugin_version_id'>[], sourceId: bigint | null = null,
) {
  const [latest] = await tx.select({ revision: schema.agentPluginVersions.revision }).from(schema.agentPluginVersions)
    .where(eq(schema.agentPluginVersions.plugin_id, plugin.id)).orderBy(desc(schema.agentPluginVersions.revision)).limit(1);
  const timestamp = now();
  const [release] = await tx.insert(schema.agentPluginVersions).values({
    plugin_id: plugin.id, revision: (latest?.revision ?? 0) + 1, base_revision: await publicationBase(tx, plugin),
    name: input.name, version: input.version, description: input.description, source_url: input.source_url,
    source_commit: input.source_commit, license: input.license, change_summary: input.change_summary,
    source_platform_version_id: sourceId, created_by: actor.id, created_at: timestamp, updated_at: timestamp,
  }).returning();
  if (!release) conflict('无法创建插件修订');
  if (targets.length) await tx.insert(schema.agentPluginTargets).values(targets.map(target => ({
    host: target.host, source_url: target.source_url, installation_instructions: target.installation_instructions,
    host_version: target.host_version, verified: target.verified, artifact_id: target.artifact_id, plugin_version_id: release.id,
  })));
  await tx.update(schema.agentPlugins).set({ updated_at: timestamp }).where(eq(schema.agentPlugins.id, plugin.id));
  return release;
}
async function storeArtifact(tx: Tx, release: Release, input: ReturnType<typeof artifactInput>, origin: 'bundled' | 'uploaded') {
  const targets = schema.agentPluginTargets;
  const artifacts = schema.agentPluginArtifacts;
  const key = and(eq(targets.plugin_version_id, release.id), eq(targets.host, input.host));
  const [target] = await tx.select({
    artifact_id: targets.artifact_id, verified: targets.verified, sha256: artifacts.sha256,
  }).from(targets).leftJoin(artifacts, eq(artifacts.id, targets.artifact_id)).where(key).limit(1);
  if (!target) invalid('该插件版本未配置此宿主');
  const [artifact] = await tx.insert(artifacts).values({
    filename: input.filename, sha256: input.sha256, size_bytes: input.size_bytes, bytes: input.bytes, created_at: now(),
  }).returning({ id: artifacts.id });
  if (!artifact) conflict('无法保存安装包');
  await tx.update(targets).set({
    artifact_id: artifact.id, verified: target.verified && (origin === 'bundled' || target.sha256 === input.sha256),
  }).where(key);
  if (target.artifact_id !== null) {
    await tx.delete(artifacts).where(and(eq(artifacts.id, target.artifact_id), notExists(
      tx.select({ id: targets.artifact_id }).from(targets).where(eq(targets.artifact_id, target.artifact_id)),
    )));
  }
}
async function validateDelivery(tx: Tx, plugin: Plugin, release: Release) {
  if (release.source_platform_version_id !== null && !isLive(await sourceOf(tx, release, true))) {
    conflict('引用的平台插件版本已不可用');
  }
  const targets = await targetsFor(tx, release.id);
  if (plugin.kind === 'hosted' && (!targets.length || targets.some(target => target.artifact_id === null))) {
    invalid('请先为所有已配置的宿主上传安装包');
  }
  if (plugin.kind === 'virtual' && !release.source_url && !targets.some(target => target.source_url)) {
    invalid('虚拟插件需要一个来源链接');
  }
}

export function createPluginUseCases(db: Db) {
  function list(cmd: Actor & {
    scope: PluginScope; projectCode?: string; host?: PluginHost; q?: string; includeDrafts?: boolean; publishedOnly?: boolean;
    cursor?: string; limit?: number;
  }): Promise<PluginList> {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      if (!pluginScopes.includes(cmd.scope) || (cmd.scope !== 'project' && cmd.projectCode)) invalid('插件范围无效');
      const host = cmd.host && hostValue(cmd.host);
      const q = text(cmd.q, '搜索内容', 200).toLowerCase();
      const limit = cmd.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (cmd.cursor !== undefined && !isPublicCode(cmd.cursor))) {
        invalid('插件分页参数无效');
      }
      const project = cmd.scope === 'project' ? await getProject(tx, cmd.projectCode) : null;
      const projectAccess = project ? await assertProjectAccess(tx, project.id, actor.id) : null;
      const capabilities = projectCapabilities(projectAccess?.role);
      const projectScope = project && {
        ...capabilities, write: capabilities.write && project.status === 'active', manage: capabilities.manage && project.status === 'active',
        projectCode: project.code,
      };
      const can_create = cmd.scope === 'personal' || (cmd.scope === 'platform' && actor.is_system_admin) || !!projectScope?.write;
      const plugins = schema.agentPlugins;
      const saves = schema.agentPluginSaves;
      const ownScope = and(
        eq(plugins.scope_type, cmd.scope), project ? eq(plugins.project_id, project.id) : undefined,
        cmd.scope === 'personal' ? eq(plugins.principal_id, actor.id) : undefined,
      );
      const scope = cmd.scope === 'personal' ? or(ownScope, exists(tx.select({ id: saves.plugin_id }).from(saves)
        .where(and(eq(saves.plugin_id, plugins.id), eq(saves.principal_id, actor.id))))) : ownScope;
      const publishedOnly = !!cmd.publishedOnly || (cmd.scope === 'platform' && !(cmd.includeDrafts && actor.is_system_admin));
      const items: PluginCatalogItem[] = [];
      const wanted = (candidate: PluginCatalogItem) => (!cmd.publishedOnly || candidate.release !== null) &&
        (!host || !candidate.release || candidate.release.targets.some(target => target.host === host) ||
          (candidate.kind === 'virtual' && !!candidate.release.source_url)) &&
        (!q || (!!candidate.release && `${candidate.release.name} ${candidate.release.description} ${candidate.code}`.toLowerCase().includes(q)));
      let scannedThrough = cmd.cursor;
      const batchSize = 100;
      while (items.length <= limit) {
        const rows = await tx.select().from(plugins).where(and(scope, scannedThrough ? gt(plugins.code, scannedThrough) : undefined))
          .orderBy(asc(plugins.code)).limit(batchSize);
        for (const plugin of rows) {
          const access = projectScope ?? await scopeAccess(tx, plugin, actor);
          const save = plugin.scope_type === 'personal' ? undefined : await lookupSave(tx, plugin, actor);
          if (cmd.scope === 'personal' && plugin.scope_type !== 'personal') {
            if (save) {
              const card = await savedItem(tx, plugin, actor, access, save);
              if (wanted(card)) items.push(card);
            }
          } else {
            const selected = await catalogVersion(tx, plugin, actor, access, publishedOnly);
            if (!selected) continue;
            const dto = await releaseDto(tx, plugin, selected.row, actor, access, selected.source);
            const pinned = await savedRelease(tx, plugin, access, save);
            const card = item(plugin, actor, access, dto, save, pinned?.row.revision);
            if (wanted(card)) items.push(card);
          }
          if (items.length > limit) break;
        }
        const last = rows.at(-1);
        if (!last || rows.length < batchSize) break;
        scannedThrough = last.code;
      }
      const page = items.slice(0, limit);
      return { items: page, can_create, next_cursor: items.length > limit ? page.at(-1)?.code ?? null : null };
    });
  }

  function get(cmd: PluginCommand & { preferSaved?: boolean }) {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'share');
      return detail(tx, plugin, actor, cmd.preferSaved);
    });
  }

  function create(cmd: Actor & { input: PluginCreateInput }): Promise<PluginRevisionReference> {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const { input } = cmd;
      if (!pluginScopes.includes(input.scope_type) || !pluginKinds.includes(input.kind) ||
          !!input.release === !!input.source || (input.scope_type !== 'project' && (input.project_code || input.source))) {
        invalid('插件来源或管理范围无效');
      }
      if (input.scope_type === 'platform' && !actor.is_system_admin) forbidden();
      const project = input.scope_type === 'project' ? await getProject(tx, input.project_code) : null;
      if (project) {
        await lockProject(tx, project.id, 'update');
        await assertProjectAccess(tx, project.id, actor.id, 'write');
      }
      const timestamp = now();
      const [plugin] = await tx.insert(schema.agentPlugins).values({
        code: createPublicCode(), scope_type: input.scope_type, kind: input.kind, creator_principal_id: actor.id,
        principal_id: input.scope_type === 'personal' ? actor.id : null, project_id: project?.id ?? null,
        created_at: timestamp, updated_at: timestamp,
      }).returning();
      if (!plugin) conflict('无法创建插件');
      let release: Release;
      if (input.source) {
        const original = await getPlugin(tx, input.source.plugin_code);
        if (original.kind !== plugin.kind || (original.scope_type !== 'platform' && original.principal_id !== actor.id)) notFound();
        const source = await lockPlugin(tx, original, 'share');
        const selected = await getRelease(tx, source, input.source.revision);
        if (!downloadable(source, selected, null)) notFound();
        release = await makeRelease(tx, plugin, actor, selected, await targetsFor(tx, selected.id),
          source.scope_type === 'platform' ? selected.id : null);
      } else if (input.release) {
        const normalized = releaseInput(input.release, plugin.kind, actor.is_system_admin && plugin.scope_type === 'platform');
        release = await makeRelease(tx, plugin, actor, normalized, normalized.targets);
      } else {
        return invalid('请选择插件版本内容或来源');
      }
      await audit(tx, plugin, actor, 'created', { revision: release.revision });
      return { code: plugin.code, revision: release.revision };
    });
  }

  function revise(cmd: PluginCommand & { input: PluginReleaseInput }): Promise<PluginRevisionReference> {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'update');
      const access = await scopeAccess(tx, plugin, actor);
      if (!canEdit(plugin, access, actor)) forbidden();
      const normalized = releaseInput(cmd.input, plugin.kind, actor.is_system_admin && plugin.scope_type === 'platform');
      const release = await makeRelease(tx, plugin, actor, normalized, normalized.targets);
      await audit(tx, plugin, actor, 'revision_created', { revision: release.revision });
      return { code: plugin.code, revision: release.revision };
    });
  }

  function upload(cmd: VersionCommand & ArtifactInput) {
    const artifact = artifactInput(cmd);
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'update');
      const access = await scopeAccess(tx, plugin, actor);
      if (!access.write) forbidden();
      const release = await getRelease(tx, plugin, cmd.revision);
      if (!canEdit(plugin, access, actor, release)) forbidden();
      if (release.status !== 'draft' || release.source_platform_version_id !== null || plugin.kind !== 'hosted') {
        conflict('只能为自有的实体插件草稿上传安装包');
      }
      await storeArtifact(tx, release, artifact, 'uploaded');
      await audit(tx, plugin, actor, 'artifact_uploaded', { revision: release.revision, host: artifact.host, sha256: artifact.sha256 });
      return detail(tx, plugin, actor);
    });
  }

  function transition(cmd: VersionCommand & { action: PluginAction; reason?: string }) {
    if (!pluginActions.includes(cmd.action)) invalid('插件版本操作无效');
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'update');
      const access = await scopeAccess(tx, plugin, actor);
      if (cmd.action === 'submit' ? !access.write : !access.manage) forbidden();
      archived(plugin);
      const release = await getRelease(tx, plugin, cmd.revision);
      const timestamp = now();
      const reason = text(cmd.reason, '处理原因', 2500, cmd.action === 'reject') || null;
      const next = ({ submit: 'pending', publish: 'published', reject: 'rejected', withdraw: 'withdrawn' } as const)[cmd.action];
      if (cmd.action === 'submit' && (plugin.scope_type !== 'project' || !canEdit(plugin, access, actor, release))) forbidden();
      if (release.status === next) return detail(tx, plugin, actor);
      const expected = ({ submit: 'draft', publish: plugin.scope_type === 'project' ? 'pending' : 'draft', reject: 'pending', withdraw: 'published' } as const)[cmd.action];
      if (release.status !== expected || (cmd.action === 'reject' && plugin.scope_type !== 'project')) conflict('插件版本状态已变化，请刷新后重试');
      if (cmd.action === 'publish' && await publicationBase(tx, plugin) !== release.base_revision) {
        conflict('插件发布基线已变化，请创建新修订');
      }
      if (cmd.action === 'submit' || cmd.action === 'publish') await validateDelivery(tx, plugin, release);
      await tx.update(schema.agentPluginVersions).set({
        status: next, updated_at: timestamp, ...(cmd.action !== 'submit' ? { reviewed_by: actor.id, review_reason: reason } : {}),
        ...(cmd.action === 'publish' ? { published_at: timestamp } : {}),
      }).where(eq(schema.agentPluginVersions.id, release.id));
      await tx.update(schema.agentPlugins).set({
        updated_at: timestamp, ...(cmd.action === 'publish' ? { current_revision: release.revision }
          : cmd.action === 'withdraw' && plugin.current_revision === release.revision ? { current_revision: null } : {}),
      }).where(eq(schema.agentPlugins.id, plugin.id));
      await audit(tx, plugin, actor, cmd.action, { revision: release.revision, status: next, ...(reason ? { reason } : {}) });
      return detail(tx, await getPlugin(tx, cmd.code), actor);
    });
  }

  function archive(cmd: PluginCommand) {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'update');
      if (!(await scopeAccess(tx, plugin, actor)).manage) forbidden();
      if (plugin.archived_at) return;
      const timestamp = now();
      await tx.update(schema.agentPlugins).set({ archived_at: timestamp, current_revision: null, updated_at: timestamp })
        .where(eq(schema.agentPlugins.id, plugin.id));
      await audit(tx, plugin, actor, 'archived');
    });
  }

  function save(cmd: VersionCommand) {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'share');
      if (plugin.scope_type === 'personal' || !(await scopeAccess(tx, plugin, actor)).read) notFound();
      const release = await getRelease(tx, plugin, cmd.revision);
      if (!downloadable(plugin, release, await sourceOf(tx, release, true))) notFound();
      const timestamp = now();
      const [saved] = await tx.insert(schema.agentPluginSaves).values({
        principal_id: actor.id, plugin_id: plugin.id, plugin_version_id: release.id, created_at: timestamp,
      }).onConflictDoUpdate({ target: [schema.agentPluginSaves.principal_id, schema.agentPluginSaves.plugin_id],
        set: { plugin_version_id: release.id, created_at: timestamp },
        setWhere: ne(schema.agentPluginSaves.plugin_version_id, release.id) }).returning({ plugin_id: schema.agentPluginSaves.plugin_id });
      if (saved) await audit(tx, plugin, actor, 'saved', { revision: release.revision });
      return detail(tx, plugin, actor, true);
    });
  }

  function unsave(cmd: PluginCommand) {
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await getPlugin(tx, cmd.code);
      const [removed] = await tx.delete(schema.agentPluginSaves).where(and(
        eq(schema.agentPluginSaves.plugin_id, plugin.id), eq(schema.agentPluginSaves.principal_id, actor.id),
      )).returning({ plugin_id: schema.agentPluginSaves.plugin_id });
      if (removed) await audit(tx, plugin, actor, 'unsaved');
    });
  }

  function download(cmd: VersionCommand & { host: PluginHost }) {
    const host = hostValue(cmd.host);
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      const plugin = await lockPlugin(tx, await getPlugin(tx, cmd.code), 'share');
      if (plugin.kind !== 'hosted' || !(await scopeAccess(tx, plugin, actor)).read) notFound();
      const release = await getRelease(tx, plugin, cmd.revision);
      if (!downloadable(plugin, release, await sourceOf(tx, release, true))) notFound();
      const targets = schema.agentPluginTargets;
      const artifacts = schema.agentPluginArtifacts;
      const [packageFile] = await tx.select({ filename: artifacts.filename, sha256: artifacts.sha256, bytes: artifacts.bytes })
        .from(targets).innerJoin(artifacts, eq(artifacts.id, targets.artifact_id))
        .where(and(eq(targets.plugin_version_id, release.id), eq(targets.host, host))).limit(1);
      if (!packageFile) notFound();
      if (createHash('sha256').update(packageFile.bytes).digest('hex') !== packageFile.sha256) conflict('安装包摘要校验失败');
      await audit(tx, plugin, actor, 'download_authorized', { revision: release.revision, host, sha256: packageFile.sha256 });
      return packageFile;
    });
  }

  function importDiagramDesign(cmd: Actor & { release: PluginReleaseInput; artifacts: ArtifactInput[] }): Promise<PluginRevisionReference> {
    const normalized = releaseInput(cmd.release, 'hosted', true);
    const artifacts = cmd.artifacts.map(artifactInput);
    if (artifacts.length !== diagramDesignHosts.length || normalized.targets.length !== diagramDesignHosts.length ||
        !diagramDesignHosts.every(host => artifacts.some(item => item.host === host) && normalized.targets.some(item => item.host === host))) {
      invalid('Diagram Design 必须提供三个宿主的完整安装包');
    }
    return db.transaction(async tx => {
      const actor = await getPrincipal(tx, cmd.principalCode);
      if (!actor.is_system_admin) forbidden();
      const skillCode = platformSkillReleaseRegistry.find(skill => skill.name === 'diagram-design')?.code;
      if (!skillCode) conflict('Diagram Design 内置技能尚未登记');
      const timestamp = now();
      await tx.insert(schema.agentPlugins).values({
        code: createPublicCode(), scope_type: 'platform', kind: 'hosted', skill_code: skillCode,
        creator_principal_id: actor.id, created_at: timestamp, updated_at: timestamp,
      }).onConflictDoNothing({ target: schema.agentPlugins.skill_code });
      const [plugin] = await tx.select().from(schema.agentPlugins).where(eq(schema.agentPlugins.skill_code, skillCode)).for('update');
      if (!plugin || plugin.scope_type !== 'platform' || plugin.kind !== 'hosted') conflict('Diagram Design 内置技能关联异常');
      archived(plugin);
      const [existing] = await tx.select().from(schema.agentPluginVersions).where(and(
        eq(schema.agentPluginVersions.plugin_id, plugin.id), eq(schema.agentPluginVersions.version, normalized.version),
      )).orderBy(desc(schema.agentPluginVersions.revision)).limit(1);
      if (existing) {
        const targets = await targetDtos(tx, existing);
        const unchangedMetadata = (['name', 'description', 'source_url', 'source_commit', 'license', 'change_summary'] as const)
          .every(field => existing[field] === normalized[field]);
        const unchangedTargets = normalized.targets.every(expected => targets.some(target => target.host === expected.host &&
          target.host_version === expected.host_version && target.verified === expected.verified &&
          target.installation_instructions === expected.installation_instructions));
        if (!unchangedMetadata || !unchangedTargets || artifacts.some(artifact => !targets.some(target =>
          target.host === artifact.host && target.filename === artifact.filename && target.sha256 === artifact.sha256))) {
          conflict('同一 Diagram Design 发行版本的安装包已改变');
        }
        return { code: plugin.code, revision: existing.revision };
      }
      const release = await makeRelease(tx, plugin, actor, normalized, normalized.targets);
      for (const artifact of artifacts) await storeArtifact(tx, release, artifact, 'bundled');
      await audit(tx, plugin, actor, 'bundled_import', { revision: release.revision, source_commit: normalized.source_commit });
      return { code: plugin.code, revision: release.revision };
    });
  }

  return { list, get, create, revise, upload, transition, archive, save, unsave, download, importDiagramDesign };
}
