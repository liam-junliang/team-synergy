import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { ProjectSummary } from './api';
import { formatDateTime, t } from './i18n';
import { PluginEditorDialog } from './PluginEditorDialog';
import {
  acceptedPluginExtension, actOnPlugin, archivePlugin, createPlugin, getCollabPluginBundle, getPlugin, importDiagramDesignPlugin,
  listPlugins, pluginDownloadHref, pluginHostLabels, pluginHosts, safePluginExternalUrl, savePlugin, unsavePlugin,
  uploadPluginFile, type PluginAction, type PluginCatalogItem, type PluginDetail, type PluginHost,
  type PluginRevisionReference, type PluginScope, type PluginTarget, type PluginVersion,
} from './pluginsApi';
import { CopyCommand, SkillError } from './SkillShared';
import { useLocale } from './useLocale';
import { WorkspaceDialog } from './WorkspaceDialog';
import { agentWorkspacePath, type AgentWorkspaceContext, type PluginWorkspaceView } from './workspaceRouting';
import { LibraryEmpty, LibraryIcon, LibrarySearch } from './ResourceLibrary';

const viewLabels = { market: '插件市场', my: '我的插件', project: '项目插件' } satisfies Record<PluginWorkspaceView, string>;
const scopes = { market: 'platform', my: 'personal', project: 'project' } as const satisfies Record<PluginWorkspaceView, PluginScope>;
const statusLabels = { draft: '草稿', pending: '待审核', rejected: '已退回', published: '已发布', withdrawn: '已撤下' } as const;
const scopeLabels = { platform: '平台', personal: '个人', project: '项目' } as const;
const actionLabels = { submit: '提交审核', publish: '发布版本', reject: '退回版本', withdraw: '撤下版本', archive: '下架插件' } as const;

type Selection = { code: string; revision?: number };
type Command =
  | { kind: 'version'; code: string; revision: number; action: PluginAction; reason?: string }
  | { kind: 'archive' | 'unsave'; code: string }
  | { kind: 'save'; code: string; revision: number };
type ConfirmedCommand = Extract<Command, { kind: 'version' }> | { kind: 'archive'; code: string };

interface Props {
  accountCode: string;
  libraryContext?: AgentWorkspaceContext;
  view: PluginWorkspaceView;
  administration?: boolean;
  projectCode?: string;
  project?: ProjectSummary;
  initialCode?: string;
  initialRevision?: number;
  initialSkillCode?: string;
  hrefForView?: (view: PluginWorkspaceView) => string;
  onOpenProjectDraft?: (reference: PluginRevisionReference) => void;
}

function CollabPluginCard({ accountCode, host, administration }: { accountCode: string; host: PluginHost | ''; administration: boolean }) {
  const bundle = useQuery({
    queryKey: ['plugins', accountCode, 'collab-bundle'],
    queryFn: ({ signal }) => getCollabPluginBundle(signal),
  });
  return <section aria-labelledby="collab-plugin-title" className={administration ? 'mb-4 rounded-xl border border-slate-200 bg-white p-5' : 'resource-bundle'}>
    <div className="flex items-start gap-3.5">
      {!administration && <span className="resource-bundle-icon"><LibraryIcon name="plugin" size={24} /></span>}
      <div className="min-w-0">
        <h2 id="collab-plugin-title" className="flex flex-wrap items-center gap-2 text-lg font-semibold text-slate-950">
          {t('Team Synergy 协作插件')}
          {bundle.data && <span className={administration ? 'text-sm font-normal text-slate-600' : 'rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-medium text-slate-600'}>
            {bundle.data.manifest.version}
          </span>}
        </h2>
        <p className="mt-1 text-sm leading-6 text-slate-600">{t('通过远程 MCP 在宿主中查看协作收件箱并答复咨询。')}</p>
      </div>
    </div>
    {bundle.isPending ? <p role="status" className="ui-help mt-3">{t('正在加载…')}</p>
      : bundle.isError ? <div className="mt-3"><SkillError error={bundle.error} />
        <button type="button" className="ui-button ui-button-secondary mt-2" onClick={() => void bundle.refetch()}>{t('重试')}</button>
      </div>
        : <div className={'mt-5 grid items-start gap-3 ' + (host && !administration ? '' : 'md:grid-cols-2 xl:grid-cols-4')}>
          {bundle.data.manifest.artifacts.filter(artifact => !host || artifact.host === host).map(artifact => {
            const size = t('{size} 字节', { size: artifact.size_bytes });
            return <div key={artifact.host} className={administration ? 'min-w-0' : 'resource-install'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <a className={'ui-button ' + (administration ? 'ui-button-secondary' : 'ui-button-strong')}
                  href={'/api' + bundle.data.downloads[artifact.host]} download={artifact.filename}>
                  {!administration && <LibraryIcon name="download" size={15} />}
                  {t('下载 {host} 插件', { host: pluginHostLabels[artifact.host] })}
                </a>
                {!administration && <span className="text-xs tabular-nums text-slate-500">{size}</span>}
              </div>
              <details className="mt-3 text-sm">
                <summary className="cursor-pointer text-slate-700">{t('安装说明')}</summary>
                <p className="my-2 break-all text-xs leading-5 text-slate-600">{artifact.filename}{administration && ' · ' + size}<br />
                  SHA-256 <code>{artifact.sha256}</code>
                </p>
                <CopyCommand command={artifact.installation_instructions} copyLabel={t('复制安装说明')} />
              </details>
            </div>;
          })}
        </div>}
  </section>;
}

function TargetCard({ target, code, revision, downloadable, editable, onChange }: {
  target: PluginTarget;
  code: string;
  revision: number;
  downloadable: boolean;
  editable: boolean;
  onChange: () => Promise<unknown>;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [packageFile, setPackageFile] = useState<File>();
  const upload = useMutation({
    mutationFn: (file: File) => uploadPluginFile(code, revision, target.host, file),
    onSuccess: async () => {
      setPackageFile(undefined);
      if (field.current) field.current.value = '';
      await onChange();
    },
  });
  const source = safePluginExternalUrl(target.source_url);
  const extension = acceptedPluginExtension(target.host);
  return <section className="min-w-0 rounded-lg border border-slate-200 p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold text-slate-900">{pluginHostLabels[target.host]}</h3>
      <p className="text-xs text-slate-600">
        {t(target.verified && target.host_version ? '已验证' : '发布者标注')}{target.host_version && ' · ' + target.host_version}
      </p>
    </div>
    {target.filename && <p className="mt-2 break-all text-sm text-slate-700">
      {target.filename}{target.size_bytes != null && ' · ' + t('{size} 字节', { size: target.size_bytes })}
    </p>}
    {target.sha256 && <p className="mt-1 break-all text-xs text-slate-500">SHA-256 <code>{target.sha256}</code></p>}
    {downloadable && (target.filename || source) && <div className="mt-3 flex flex-wrap gap-2">
      {target.filename && <a className="ui-button ui-button-primary" href={pluginDownloadHref(code, revision, target.host)} download>{t('下载安装包')}</a>}
      {source && <a className="ui-button ui-button-secondary" href={source} target="_blank" rel="noreferrer">{t('打开安装链接')}</a>}
    </div>}
    {target.installation_instructions && <details className="mt-3 text-sm">
      <summary className="cursor-pointer font-medium text-slate-700">{t('安装说明')}</summary>
      <div className="mt-2"><CopyCommand command={target.installation_instructions} copyLabel={t('复制安装说明')} /></div>
    </details>}
    {editable && <form className="mt-3 space-y-2" onSubmit={event => {
      event.preventDefault();
      if (packageFile) upload.mutate(packageFile);
    }}>
      <label className="block text-sm text-slate-600">
        {t('选择 {host} 安装包（{extension}）', { host: pluginHostLabels[target.host], extension })}
        <input ref={field} type="file" accept={extension} disabled={upload.isPending} className="mt-1 block max-w-full text-sm"
          onChange={event => { upload.reset(); setPackageFile(event.target.files?.[0]); }} />
      </label>
      <button type="submit" disabled={!packageFile || upload.isPending} className="ui-button ui-button-secondary">
        {t(upload.isPending ? '正在上传…' : target.filename ? '替换草稿安装包' : '上传安装包')}
      </button>
      <SkillError error={upload.error} />
    </form>}
  </section>;
}

function CatalogRow({ item, current, onSelect }: { item: PluginCatalogItem; current: boolean; onSelect: () => void }) {
  return <button className={'block w-full rounded-lg border px-3 py-3 text-left ' + (current
    ? 'border-cyan-200 bg-cyan-50' : 'border-transparent hover:bg-slate-50')} type="button" onClick={onSelect} aria-pressed={current}>
    <span className="block break-words text-sm font-semibold text-slate-900">{item.release?.name ?? t('已失去访问权限')}</span>
    {item.release && <>
      <span className="mt-1 flex flex-wrap gap-x-2 text-xs text-slate-500">
        <span>{t(scopeLabels[item.scope_type])}</span><span>{item.release.version}</span>
        <span>{t(item.archived ? '已下架' : statusLabels[item.release.status])}</span>
      </span>
      {item.release.description && <span className="mt-1 line-clamp-2 text-xs text-slate-600">{item.release.description}</span>}
    </>}
  </button>;
}

function VersionPanel({ detail, version, versions, host, busy, canManage, maySubmitSource, activeProjectCode, libraryContext, onChange, onChoose, onRevise, onCommand, onConfirm, onSubmitSource }: {
  detail: PluginDetail;
  version: PluginVersion;
  versions: PluginVersion[];
  host: PluginHost | '';
  busy: boolean;
  canManage: boolean;
  maySubmitSource: boolean;
  activeProjectCode?: string;
  libraryContext?: AgentWorkspaceContext;
  onChange: () => Promise<unknown>;
  onChoose: (revision: number) => void;
  onRevise: () => void;
  onCommand: (command: Command) => void;
  onConfirm: (command: ConfirmedCommand) => void;
  onSubmitSource: () => void;
}) {
  const [code, revision] = [detail.code, version.revision];
  const source = safePluginExternalUrl(version.source_url);
  const targets = version.targets.filter(target => !host || target.host === host);
  const downloadable = !detail.archived && version.status === 'published';
  const editable = canManage && version.can_edit && version.status === 'draft';
  const missingPackage = detail.kind === 'hosted' && !version.source_plugin_code
    && (!version.targets.length || version.targets.some(target => !target.filename));
  const fixed = detail.saved_revision === revision;
  const reviewing = detail.scope_type === 'project' && version.status === 'pending';
  const canSubmit = detail.scope_type === 'project' && canManage && version.status === 'draft'
    && (editable || Boolean(version.source_plugin_code && detail.can_edit));
  const sourceStatus = detail.kind === 'virtual' && version.targets.length === 0 ? '宿主兼容性未知' : '没有适用于此宿主的交付';
  const skillProject = activeProjectCode ?? detail.project_code ?? undefined;
  const skillBase = agentWorkspacePath('skills', { ...libraryContext, projectCode: skillProject });
  const skillHref = detail.skill_code
    ? skillBase + (skillBase.includes('?') ? '&' : '?') + new URLSearchParams({ skill_view: 'platform', skill: detail.skill_code })
    : undefined;
  return <>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="mb-1 text-xs text-slate-600">{t(scopeLabels[detail.scope_type])} · {t(detail.kind === 'virtual' ? '虚拟插件（外链）' : '实体安装包')}</p>
        <h2 className="break-words text-xl font-bold text-slate-950">{version.name}</h2>
      </div>
      <label className="text-sm text-slate-700">
        <span className="mr-2">{t('插件版本')}</span>
        <select className="form-control" value={revision} onChange={event => onChoose(Number(event.target.value))}>
          {versions.map(item => <option key={item.revision} value={item.revision}>
            {item.version + ' · ' + t(statusLabels[item.status]) + ' · r' + item.revision}
          </option>)}
        </select>
      </label>
    </div>
    {version.description && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-600">{version.description}</p>}
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <span className="text-slate-600">{formatDateTime(version.published_at ?? version.created_at)}</span>
      {version.submitted_by_name && <span className="break-words text-slate-600">{t('提交人')} {version.submitted_by_name}</span>}
      {version.reviewed_by_name && <span className="break-words text-slate-600">{t('审核人')} {version.reviewed_by_name}</span>}
      {version.license && <span className="text-slate-600">{t('许可证')} {version.license}</span>}
      {version.source_commit && <code className="break-all text-xs text-slate-500">{version.source_commit}</code>}
      {source && <a className="ui-context-action" href={source} target="_blank" rel="noreferrer">{t('查看来源')}</a>}
      {skillHref && <a className="ui-context-action" href={skillHref}>{t('查看内置技能')}</a>}
    </div>
    {version.change_summary && <p className="mt-3 whitespace-pre-wrap break-words text-sm text-slate-600">{version.change_summary}</p>}
    {version.review_reason && <p className="mt-3 whitespace-pre-wrap break-words rounded-lg bg-slate-100 p-3 text-sm text-slate-700">{t('审核意见')} {version.review_reason}</p>}

    <div className="mt-4 flex flex-wrap gap-2">
      {downloadable && !fixed && <button type="button" className="ui-button ui-button-secondary" disabled={busy}
        onClick={() => onCommand({ kind: 'save', code, revision })}>{t('收藏此版本')}</button>}
      {detail.saved && <button type="button" className="ui-button ui-button-secondary" disabled={busy}
        onClick={() => onCommand({ kind: 'unsave', code })}>{t('移除收藏')}</button>}
      {maySubmitSource && downloadable && detail.kind && detail.scope_type !== 'project' && <button type="button"
        className="ui-button ui-button-secondary" disabled={busy} onClick={onSubmitSource}>{t('添加到项目草稿')}</button>}
      {canManage && detail.can_edit && <button type="button" className="ui-button ui-button-secondary" disabled={busy} onClick={onRevise}>{t('新建插件版本')}</button>}
      {canSubmit && <button type="button" className="ui-button ui-button-primary" disabled={busy || missingPackage}
        onClick={() => onCommand({ kind: 'version', code, revision, action: 'submit' })}>{t(actionLabels.submit)}</button>}
      {canManage && detail.can_review && (reviewing || detail.scope_type !== 'project' && editable) && <button type="button"
        className="ui-button ui-button-primary" disabled={busy || missingPackage}
        onClick={() => onCommand({ kind: 'version', code, revision, action: 'publish' })}>{t(reviewing ? '审核通过并发布' : actionLabels.publish)}</button>}
      {canManage && detail.can_review && reviewing && <button type="button" className="ui-button ui-button-secondary" disabled={busy}
        onClick={() => onConfirm({ kind: 'version', code, revision, action: 'reject' })}>{t(actionLabels.reject)}</button>}
      {canManage && detail.can_review && downloadable && <button type="button" className="ui-context-action" disabled={busy}
        onClick={() => onConfirm({ kind: 'version', code, revision, action: 'withdraw' })}>{t(actionLabels.withdraw)}</button>}
      {canManage && detail.can_archive && <button type="button" className="ui-context-action" disabled={busy}
        onClick={() => onConfirm({ kind: 'archive', code })}>{t(actionLabels.archive)}</button>}
    </div>
    {editable && missingPackage && <p className="mt-2 text-sm text-slate-600">{t('上传所有所选宿主的安装包后即可提交或发布。')}</p>}
    <div className="mt-4 grid gap-3 md:grid-cols-2">
      {targets.map(target => <TargetCard key={target.host} target={target} code={code} revision={revision}
        downloadable={downloadable} editable={editable && !version.source_plugin_code && detail.kind === 'hosted'} onChange={onChange} />)}
    </div>
    {!targets.length && <p className="mt-2 text-sm text-slate-600">{t(sourceStatus)}</p>}
  </>;
}

function Confirmation({ command, busy, error, onClose, onConfirm }: {
  command: ConfirmedCommand;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onConfirm: (command: Command) => void;
}) {
  const [reason, setReason] = useState('');
  const reject = command.kind === 'version' && command.action === 'reject';
  return <WorkspaceDialog id="plugin-confirmation" title={t(actionLabels[command.kind === 'archive' ? 'archive' : command.action])}
    description={t(reject ? '此意见会显示给提交人。' : '此操作会停用所选交付入口。')}
    dismissDisabled={busy} onClose={onClose}>
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      onConfirm(reject ? { ...command, reason: reason.trim() } : command);
    }}>
      {reject && <label className="block text-sm font-medium text-slate-700">
        {t('退回原因')}
        <textarea required maxLength={1000} rows={3} className="form-control mt-1 w-full" value={reason}
          onChange={event => setReason(event.target.value)} />
      </label>}
      <SkillError error={error} />
      <div className="flex justify-end gap-2">
        <button className="ui-button ui-button-secondary" type="button" disabled={busy} onClick={onClose}>{t('取消')}</button>
        <button className="ui-button ui-button-danger" type="submit" disabled={busy || reject && !reason.trim()}>{t('确认')}</button>
      </div>
    </form>
  </WorkspaceDialog>;
}

export function PluginWorkbench({
  accountCode, view, administration = false, projectCode, project, initialCode, initialRevision, initialSkillCode,
  hrefForView, onOpenProjectDraft, libraryContext,
}: Props) {
  useLocale();
  const queryClient = useQueryClient();
  const scope = scopes[view];
  const [host, setHost] = useState<PluginHost | ''>('');
  const [search, setSearch] = useState(initialSkillCode ? 'Diagram Design' : '');
  const [selection, setSelection] = useState<Selection | undefined>(() => initialCode ? { code: initialCode, revision: initialRevision } : undefined);
  const [editor, setEditor] = useState<'create' | 'revise'>();
  const [confirmation, setConfirmation] = useState<ConfirmedCommand>();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['plugins', accountCode] });
  const resolvedProjectCode = scope === 'project' ? projectCode : undefined;
  const queryEnabled = scope !== 'project' || Boolean(resolvedProjectCode);
  const list = useInfiniteQuery({
    queryKey: ['plugins', accountCode, 'list', scope, resolvedProjectCode, host, search.trim(), administration],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => listPlugins(scope, resolvedProjectCode, host || undefined, search, signal, administration, pageParam),
    getNextPageParam: page => page.next_cursor ?? undefined,
    enabled: queryEnabled,
  });
  const items = list.data?.pages.flatMap(page => page.items) ?? [];
  const first = initialSkillCode ? items.find(item => item.skill_code === initialSkillCode) : items[0];
  const selected = selection ?? (first ? { code: first.code, revision: first.selected_revision ?? undefined } : undefined);
  const current = items.find(item => item.code === selected?.code);
  const unavailable = Boolean(current?.saved && !current.release);
  const detail = useQuery({
    queryKey: ['plugins', accountCode, 'detail', view, resolvedProjectCode, selected?.code],
    queryFn: ({ signal }) => getPlugin(selected?.code ?? '', signal, view === 'my'),
    enabled: queryEnabled && Boolean(selected?.code) && !unavailable,
  });
  const loaded = detail.data;
  const wrongScope = Boolean(loaded && (scope === 'personal'
    ? loaded.scope_type !== 'personal' && !loaded.saved
    : loaded.scope_type !== scope || scope === 'project' && loaded.project_code !== resolvedProjectCode));
  const lost = unavailable ? current : !wrongScope && loaded?.saved && !loaded.release ? loaded : undefined;
  const record = lost || wrongScope ? undefined : loaded;
  const versions = record?.versions.filter(version => administration || scope !== 'platform' || version.status === 'published') ?? [];
  const activeVersion = selected?.revision
    ? versions.find(version => version.revision === selected.revision)
    : versions.find(version => version.revision === (record?.selected_revision ?? record?.release?.revision)) ?? versions[0];
  const canManage = Boolean(record && !record.archived && (administration || record.scope_type !== 'platform'));
  const projectRole = project?.effective_role ?? project?.role;
  const maySubmitSource = Boolean(projectCode && project?.code === projectCode && project.status === 'active'
    && (project.capabilities?.write ?? ['owner', 'admin', 'member'].includes(projectRole ?? '')));
  const onSaved = async (reference: PluginRevisionReference) => {
    setSelection(reference);
    setSearch('');
    setHost('');
    setEditor(undefined);
    await refresh();
  };

  const act = useMutation({
    mutationFn: (command: Command) => {
      if (command.kind === 'version') return actOnPlugin(command.code, command.revision, command.action, command.reason);
      if (command.kind === 'archive') return archivePlugin(command.code);
      if (command.kind === 'save') return savePlugin(command.code, command.revision);
      return unsavePlugin(command.code);
    },
    onSuccess: async (_, command) => {
      setConfirmation(undefined);
      if (command.kind === 'unsave' && scope === 'personal') setSelection(undefined);
      await refresh();
    },
  });
  const importBundled = useMutation({ mutationFn: importDiagramDesignPlugin, onSuccess: onSaved });
  const submitSource = useMutation({
    mutationFn: () => {
      if (!record?.kind || !activeVersion || !projectCode) throw new Error(t('请选择项目和插件版本。'));
      return createPlugin({
        scope_type: 'project', project_code: projectCode, kind: record.kind,
        source: { plugin_code: record.code, revision: activeVersion.revision },
      });
    },
    onSuccess: async reference => {
      await refresh();
      onOpenProjectDraft?.(reference);
    },
  });
  const busy = act.isPending || importBundled.isPending || submitSource.isPending;
  const createAllowed = list.data?.pages[0]?.can_create && (scope !== 'platform' || administration);
  const showCollab = scope === 'platform' && !initialCode && !initialSkillCode &&
    ('team-synergy-collab ' + t('Team Synergy 协作插件') + ' ' + Object.values(pluginHostLabels).join(' '))
      .toLowerCase().includes(search.trim().toLowerCase());
  const filtering = !!search.trim() || !!host;
  const noResults = !administration && list.isSuccess && !items.length && !list.hasNextPage && !selected;
  const filters = <>
    {administration ? <input type="search" className="form-control w-full" placeholder={t('搜索插件')} aria-label={t('搜索插件')} maxLength={200}
      value={search} onChange={event => { setSearch(event.target.value); setSelection(undefined); }} />
      : <LibrarySearch label={t('搜索插件')} placeholder={t('搜索插件')} value={search} maxLength={200}
        onChange={value => { setSearch(value); setSelection(undefined); }} />}
    <select className="form-control w-full" value={host} aria-label={t('按宿主筛选')}
      onChange={event => { setHost(event.target.value as PluginHost | ''); setSelection(undefined); }}>
      <option value="">{t('所有宿主')}</option>
      {pluginHosts.map(value => <option key={value} value={value}>{pluginHostLabels[value]}</option>)}
    </select>
    {!administration && list.isSuccess && !showCollab && <span className="resource-count" role="status">
      {t(list.hasNextPage ? '已加载 {count} 个插件' : '{count} 个插件', { count: items.length })}
    </span>}
    {createAllowed && <div className="flex flex-wrap gap-2 sm:ml-auto">
      <button type="button" className="ui-button ui-button-secondary" disabled={busy} onClick={() => setEditor('create')}>{t('创建插件')}</button>
      {administration && <button type="button" className="ui-button ui-button-secondary" disabled={busy}
        onClick={() => importBundled.mutate()}>{t('导入 Diagram Design')}</button>}
    </div>}
  </>;
  return <>
    {hrefForView && <nav aria-label={t('插件范围')} className="resource-nav">
      {(Object.keys(viewLabels) as PluginWorkspaceView[]).map(next => <a key={next} href={hrefForView(next)}
        aria-current={view === next ? 'page' : undefined}>{t(viewLabels[next])}</a>)}
    </nav>}
    {queryEnabled && !administration && <div className="resource-filters">{filters}</div>}
    {showCollab && <CollabPluginCard accountCode={accountCode} host={host} administration={administration} />}
    {!queryEnabled ? <LibraryEmpty icon="folder" title={t('选择项目')} detail={t('请在页首选择一个项目。')} />
      : noResults ? !showCollab && <LibraryEmpty icon={filtering ? 'search' : 'plugin'}
        title={t(filtering ? '暂无匹配插件' : view === 'my' ? '还没有收藏或创建的插件' : '当前项目暂无插件')}
        detail={t(filtering ? '尝试其他关键词，或切换宿主查看。' : view === 'my'
          ? '在插件市场收藏需要的版本，之后可以直接从这里打开。' : '你可以从插件市场查看可用版本和安装说明。')}>
        {filtering ? <button className="ui-button ui-button-secondary" type="button" onClick={() => { setHost(''); setSearch(''); setSelection(undefined); }}>
          {t('重置筛选')}
        </button> : hrefForView && <a className="ui-button ui-button-strong" href={hrefForView('market')}>{t('浏览插件市场')}</a>}
      </LibraryEmpty>
        : <div className="grid items-start gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
      <aside aria-label={t('插件列表')} className={administration ? 'min-w-0 rounded-xl border border-slate-200 bg-white' : 'resource-pane'}>
        {administration && <div className="space-y-2 border-b border-slate-100 p-4">{filters}</div>}
        <div className={administration ? 'max-h-[28rem] space-y-1 overflow-y-auto p-2' : 'space-y-1'}>
          <SkillError error={list.error || importBundled.error} />
          {list.isPending ? <p role="status" className="p-3 text-sm text-slate-600">{t('正在加载…')}</p>
            : items.length ? items.map(item => <CatalogRow key={item.code} item={item} current={item.code === selected?.code}
              onSelect={() => { act.reset(); submitSource.reset(); setSelection({ code: item.code, revision: item.selected_revision ?? undefined }); }} />)
            : list.isSuccess && !showCollab && <p className="p-3 text-sm text-slate-600">{t('暂无匹配插件')}</p>}
          {list.hasNextPage && <button type="button" className="ui-button ui-button-secondary m-2" disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}>{t(list.isFetchingNextPage ? '正在加载…' : '加载更多插件')}</button>}
        </div>
      </aside>
      <section aria-label={t('插件详情')} className="min-w-0 rounded-xl border border-slate-200 bg-white p-5">
        {!confirmation && <SkillError error={act.error || submitSource.error} />}
        {lost ? <>
          <p className="mb-3 text-sm text-slate-600">{t('此收藏的来源已失去访问权限。')}</p>
          <button type="button" className="ui-button ui-button-secondary" disabled={busy}
            onClick={() => act.mutate({ kind: 'unsave', code: lost.code })}>{t('移除收藏')}</button>
        </> : selected && detail.isPending ? <p role="status" className="text-sm text-slate-600">{t('正在加载…')}</p>
          : detail.error ? <SkillError error={detail.error} />
            : wrongScope ? <p className="text-sm text-slate-600">{t('当前范围内无法访问此插件。')}</p>
              : record && activeVersion ? <VersionPanel key={record.code + ':' + activeVersion.revision}
              detail={record} version={activeVersion} versions={versions} host={host} busy={busy}
              canManage={canManage} maySubmitSource={maySubmitSource} activeProjectCode={projectCode} libraryContext={libraryContext} onChange={refresh}
              onChoose={revision => { act.reset(); setSelection({ code: record.code, revision }); }}
              onRevise={() => setEditor('revise')} onCommand={command => act.mutate(command)}
              onConfirm={command => { act.reset(); setConfirmation(command); }} onSubmitSource={() => submitSource.mutate()} />
              : record && selected?.revision ? <div>
                <p className="text-sm text-slate-600">{t('插件版本不可用。')}</p>
                {versions.length > 0 && <button type="button" className="ui-button ui-button-secondary mt-3"
                  onClick={() => setSelection({ code: record.code })}>{t('查看可用版本')}</button>}
              </div>
                : <p className="text-sm text-slate-600">{t('从列表选择一个插件。')}</p>}
      </section>
    </div>}
    {editor && <PluginEditorDialog scope={scope} projectCode={resolvedProjectCode} onClose={() => setEditor(undefined)} onSaved={onSaved}
      existing={editor === 'revise' && record && activeVersion ? { detail: record, base: activeVersion } : undefined} />}
    {confirmation && <Confirmation command={confirmation} busy={act.isPending} error={act.error}
      onClose={() => { act.reset(); setConfirmation(undefined); }} onConfirm={command => act.mutate(command)} />}
  </>;
}
