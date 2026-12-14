import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t, formatDateTime } from './i18n';
import { personalWikiGraphKey, projectWikiGraphKey } from './wikiGraphApi';
import { personalMemoryQueryKey } from './personalMemoryApi';
import { ApiError } from './apiError';
import { useLocale } from './useLocale';
import { PersonalMemoryWorkbench } from './PersonalMemoryWorkbench';
import { PersonalMemoryGraph, type PersonalTreeView } from './PersonalMemoryGraph';
import { WikiKnowledgeGraph, wikiGraphAccessDenied } from './WikiKnowledgeGraph';
import { ExperienceWorkbench } from './ExperienceWorkbench';
import { ProjectMemorySummary } from './ProjectMemoryPanel';
import { getMemoryCenter, memoryCenterKey, type MemoryCenterView } from './memoryCenterApi';
import { setExperienceRecall, type ProjectMemoryManagementView } from './memoryManagementApi';
import { agentContextForProject, agentFleetWorkspacePath, projectWorkspacePath, requirementWorkspacePath, type AgentWorkspaceContext } from './workspaceRouting';
import { useDraftGuard } from './useDraftGuard';
import { AgentMemories, SleepStatus } from './AgentMemories';
import type { AgentMemoryView } from './workspaceRouting';
import './memoryStudio.css';

export type MemoryCenterTab = AgentMemoryView;
type TreePosition = { key: string; view?: PersonalTreeView };
type PersonalOrigin = TreePosition & { ownerCode: string; projectCode: string; target: string; node: string };
const graphReturnKey = (ownerCode: string) => ['memory-graph-return', ownerCode] as const;
const tabs: Array<{ id: MemoryCenterTab; label: string }> = [
  { id: 'overview', label: '总览' }, { id: 'episodes', label: 'Agent 经历' }, { id: 'projects', label: '项目记忆' }, { id: 'personal', label: '个人记忆' },
  { id: 'experiences', label: '经验' }, { id: 'processing', label: '采集与处理' },
];
const captureLabels = { pending: '等待整理', processing: '正在整理', completed: '处理完成', skipped: '未形成长期记忆',
  needs_clarification: '需要澄清', failed: '处理失败' } as const;
const safeErrorMessages: Record<string, string> = {
  memory_model_unavailable: '模型整理服务暂不可用，可稍后重试。', memory_no_material: '此事件仅用于当次工作。',
  memory_revoked_previously: '此内容此前已被撤回，不会重复自动记录。',
  memory_needs_clarification: '需要分别说明个人偏好和项目讨论。', memory_source_changed: '来源版本已变化，需要重新核对。',
};
const date = (value?: string) => value ? formatDateTime(value) : t('暂无记录');
const card = 'rounded-xl border border-slate-200 bg-white p-4';

export function MemoryCenterTabs({ selected, onSelect, disabled = false }: { selected: MemoryCenterTab; onSelect: (value: MemoryCenterTab) => void; disabled?: boolean }) {
  return <nav aria-label={t('记忆中心视图')} className="memory-switch">
    {tabs.map(tab => <button key={tab.id} type="button" disabled={disabled && selected !== tab.id} aria-pressed={selected === tab.id} onClick={() => onSelect(tab.id)}
      className="focus-visible:outline-indigo-600">{t(tab.label)}</button>)}
  </nav>;
}

export function MemoryCaptureSummary({ value, children, ...context }: AgentWorkspaceContext & {
  value: MemoryCenterView; children?: ReactNode;
}) {
  const { captures, serviceEnabled } = value;
  const empty = captures.total === 0;
  const canSetUp = serviceEnabled && value.projects.length > 0;
  return <section aria-label={t('本人的采集状态')} className={card}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h2 className="text-sm font-semibold text-slate-900">{t('服务收到的本人事件')}</h2>
        <p role="status" className="mt-1 text-sm text-slate-700">
          {serviceEnabled && <>{t('服务接收已开启')} · </>}{t(empty ? '尚未收到事件' : '已收到 {count} 个事件', { count: captures.total })}
        </p>
      </div>
      <span className="rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-600">{t('客户端接入状态：未知')}</span>
    </div>
    {!empty && <>
      <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">{Object.entries(captureLabels).map(([status, label]) => <div key={status} className="rounded-lg bg-slate-50 px-3 py-2">
        <dt className="text-xs text-slate-500">{t(label)}</dt><dd className="mt-1 text-lg font-semibold tabular-nums text-slate-800">{captures.counts[status as keyof typeof captureLabels]}</dd></div>)}</dl>
      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-500"><span>{t('最近入队')} {date(captures.lastReceivedAt)}</span><span>{t('最近处理')} {date(captures.lastProcessedAt)}</span></div>
    </>}
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
      <div className="min-w-0 flex-1 basis-80 text-sm leading-6 text-slate-700">
        <p>{t(!serviceEnabled ? '服务接收开关未开启，已有记录仍可查阅。' : !canSetUp ? '获得项目访问权限后，可接入 Agent 并核对采集记录。'
          : empty ? '在项目中接入 Agent，开启新会话，再用终端返回的采集编号核对记录。'
            : '用终端返回的采集编号核对事件。未收到新事件时，可检查本机接入状态。')}</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">{t(empty ? '服务器无法判断设备是否安装或信任 Hook。0 个事件不代表已启用，也不能据此断言未安装。'
          : '服务只显示当前有权项目中由你提交的事件。')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {canSetUp && <a className={empty ? 'ui-button ui-button-primary' : 'ui-button ui-button-secondary'}
          href={agentFleetWorkspacePath(context, { drawer: 'connect', setup: 'capture' })}>{t('查看本机接入与诊断')}</a>}
        {!value.projects.length && <a className="ui-button ui-button-secondary" href="/teams">{t('返回团队与项目')}</a>}
        {children}
      </div>
    </div>
  </section>;
}

export function MemoryModelPanel({ value }: { value: MemoryCenterView }) {
  const { model } = value, observation = model.observation;
  return <section aria-label={t('模型整理与观测')} className={card}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-sm font-semibold text-slate-900">{t('模型整理与观测')}</h2>
      {observation && <a className="ui-button ui-button-secondary" href="/admin/settings">{t('配置记忆模型')} ↗</a>}
    </div>
    <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2"><div><dt className="text-xs text-slate-500">{t('当前进程 provider')}</dt><dd className="mt-1 break-all text-slate-800">{model.provider} <span className="text-xs text-slate-500">· {t(model.providerSource === 'explicit' ? '显式配置' : '默认值')}</span></dd></div>
      <div><dt className="text-xs text-slate-500">{t('当前进程 model')}</dt><dd className="mt-1 break-all text-slate-800">{model.model || t('尚未选择模型')} <span className="text-xs text-slate-500">· {t(model.modelSource === 'explicit' ? '显式配置' : '默认值')}</span></dd></div></dl>
    <p className="mt-3 text-xs leading-5 text-slate-500">{t('这是会话整理器的运行配置，和检索引擎内部模型是不同链路。处理完成不证明模型必然被调用，调用成功也不等于形成记忆或共识。')}</p>
    {observation ? <div className="mt-3 rounded-lg border border-amber-100 bg-amber-50/60 p-3 text-xs leading-5 text-amber-950">
      <p className="font-semibold">{t('管理员服务级观测：仅当前进程')}</p>
      <p>{t('实际请求 {attempts} · 响应解析成功 {successes} · 请求错误 {errors}', { attempts: observation.attempts, successes: observation.successes, errors: observation.errors })}</p>
      <p>{t('观测始于')} {date(observation.startedAt)} · {t('最近请求')} {date(observation.lastAttemptAt)}</p>
      <p>{t('这是全服务聚合，不是当前账号的调用历史；重启前和其他进程的调用未知。')}</p>
    </div> : <p className="mt-3 rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">{t('服务级调用统计仅系统管理员可见。本人事件的真实状态以采集记录为准，服务器尚无逐事件模型调用证明。')}</p>}
  </section>;
}

function MemoryOrbit() {
  return <div className="memory-orbit" aria-hidden="true">
    <svg viewBox="0 0 400 200" fill="none">
      <g transform="rotate(-12 200 100)">
        <ellipse cx="200" cy="100" rx="178" ry="58" stroke="white" strokeWidth="1.4"/>
        <ellipse cx="200" cy="100" rx="151" ry="85" stroke="#998bd7" strokeDasharray="3 5"/>
        <circle cx="45" cy="72" r="5" fill="#fff"/><circle cx="361" cy="125" r="4" fill="#8c76ec"/>
      </g>
      <path fill="#fff" d="M125 13q1 13 13 13-12 1-13 13-1-12-13-13 12 0 13-13M296 148q1 17 17 17-16 1-17 17-1-16-17-17 16 0 17-17"/>
      <path fill="#9380e6" d="M93 149q1 10 10 10-9 1-10 10-1-9-10-10 9 0 10-10M275 18q1 8 8 8-7 1-8 8-1-7-8-8 7 0 8-8"/>
      <g transform="translate(61 63) rotate(-10 25 25)">
        <rect width="50" height="54" rx="12" fill="#fff" fillOpacity=".86"/>
        <path d="M13 17h23M13 26h20M13 35h14" stroke="#9281df" strokeWidth="3" strokeLinecap="round"/>
      </g>
      <g transform="translate(301 64) rotate(12 23 23)">
        <rect width="46" height="46" rx="12" fill="#fff" fillOpacity=".86"/>
        <path d="M35 26A12 12 0 0 1 20 11a12 12 0 1 0 15 15Z" fill="#8271df"/>
        <path d="M30 9q1 6 6 6-5 1-6 6-1-5-6-6 5 0 6-6Z" fill="#fdbe45"/>
      </g>
    </svg>
    <img width="164" height="164" src="/agent/companion-3.webp" alt="" />
  </div>;
}

export function MemoryCenterOverview({ value, onSelect, onOpenIndexes, ...context }: AgentWorkspaceContext & {
  value: MemoryCenterView; onSelect: (tab: MemoryCenterTab) => void; onOpenIndexes?: () => void;
}) {
  const indexes = value.projects.reduce((total, project) => total + project.indexes, 0);
  const icons = [
    'M3 6h7l2 3h9v11H3zM3 6v-2h7l2 2h9v3',
    'M6 3h9l4 4v14H6zM14 3v5h5M10 12h5m-5 4h5',
    'M12 20s-9-5.5-9-12a5 5 0 0 1 9-2 5 5 0 0 1 9 2c0 6.5-9 12-9 12Z',
    'M3 12h4l3-8 4 16 3-8h4',
  ];
  const metrics = [
    { label: '有权项目', count: value.projects.length, detail: '项目权限决定可见范围', target: 'projects' as const },
    { label: '已登记资料索引', count: indexes, detail: '每份资料只计一次', target: 'projects' as const, action: onOpenIndexes },
    { label: '本人个人记忆', count: value.personal.total, detail: '含使用中与已撤回', target: 'personal' as const },
    { label: '收到的本人事件', count: value.captures.total, detail: '当前有权项目的本人来源', target: 'processing' as const },
  ];
  return <div className="space-y-4"><section aria-label={t('可见范围与条目')} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
    {metrics.map((metric, index) => <button key={metric.label} type="button" onClick={metric.action ?? (() => onSelect(metric.target))} className="memory-metric">
      <span className="memory-figure" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7"
          strokeLinecap="round" strokeLinejoin="round"><path d={icons[index]} /></svg>
      </span>
      <h2 className="text-sm font-medium text-slate-700">{t(metric.label)}</h2><p className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">{metric.count}</p><p className="mt-1 text-xs leading-5 text-slate-500">{t(metric.detail)}</p></button>)}
  </section><p className="text-xs leading-5 text-slate-500">{t('索引是资料目录与引用，Wiki/Core 是同一条目的检索副本。同步就绪不等于方案已确认或工作已落实。')}</p>
    <SleepStatus value={value} />
    <MemoryCaptureSummary value={value} {...context}>
      <button type="button" className="ui-button ui-button-secondary" onClick={() => onSelect('processing')}>{t('查看采集与模型状态')}</button>
    </MemoryCaptureSummary>
  </div>;
}

export function ExperienceRecallPolicy({ ownerCode, policy }: { ownerCode: string; policy: ProjectMemoryManagementView }) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => setExperienceRecall(policy.projectCode, enabled),
    onSuccess: updated => {
      const key = memoryCenterKey(ownerCode, updated.projectCode);
      client.setQueryData<MemoryCenterView>(key, current => current?.ownerCode === ownerCode &&
        current.selectedProject?.materials.projectCode === updated.projectCode
        ? { ...current, selectedProject: { ...current.selectedProject, materials: updated } } : current);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  return <section className={card} aria-label={t('Agent 经验推荐')}>
    <p className="text-sm font-medium">{t(policy.experienceRecallEnabled ? '本项目已启用 Agent 经验推荐' : '本项目已暂停 Agent 经验推荐')}</p>
    <p className="mt-1 text-xs text-slate-600">{t('暂停后，Agent 仍可查阅项目原件。经验和修订历史保留在此处。')}</p>
    {policy.canManage && <button type="button" className="ui-context-action mt-2" disabled={mutation.isPending}
      onClick={() => mutation.mutate(!policy.experienceRecallEnabled)}>{t(policy.experienceRecallEnabled ? '暂停经验推荐' : '启用经验推荐')}</button>}
    {mutation.isError && <p className="mt-2 text-sm text-rose-800" role="alert">{t('更新经验推荐设置失败，请刷新后重试。')}</p>}
  </section>;
}

export function MemoryCenterWorkbench({
  ownerCode,
  initialProject,
  initialTab,
  initialNodeKey,
  initialExperienceCode,
  showSources = false,
  showTree = false,
  personalProject,
  teamCode,
  agentReturnPath,
  embeddedInAgent = false,
  onRouteChange,
}: {
  ownerCode: string;
  initialProject?: string;
  initialTab?: MemoryCenterTab;
  initialNodeKey?: string | null;
  initialExperienceCode?: string | null;
  showSources?: boolean;
  showTree?: boolean;
  personalProject?: string;
  teamCode?: string;
  agentReturnPath?: string;
  embeddedInAgent?: boolean;
  onRouteChange?: (next: { projectCode?: string; tab?: MemoryCenterTab; nodeKey?: string; experienceCode?: string; showSources?: boolean; showTree?: boolean }) => boolean | void;
}) {
  useLocale();
  const [localTab, setTab] = useState<MemoryCenterTab>(() => {
    if (initialTab) return initialTab;
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('view') === 'processing') return 'processing';
    return initialProject ? 'personal' : 'overview';
  });
  // The workspace guard has already approved any route change, including Back.
  const tab = embeddedInAgent && initialTab ? initialTab : localTab;
  const client = useQueryClient();
  const [localProject, setProject] = useState(initialProject ?? '');
  const project = embeddedInAgent ? initialProject ?? '' : localProject;
  const [localProjectMode, setProjectMode] = useState<'graph' | 'indexes'>(showSources ? 'indexes' : 'graph');
  const projectMode = embeddedInAgent && onRouteChange ? (showSources ? 'indexes' : 'graph') : localProjectMode;
  const [localPersonalMode, setPersonalMode] = useState<'cards' | 'tree'>(showTree ? 'tree' : 'cards');
  const personalMode = embeddedInAgent && onRouteChange ? (showTree ? 'tree' : 'cards') : localPersonalMode;
  const routed = Boolean(embeddedInAgent && onRouteChange);
  const experienceGuard = useRef<(() => boolean) | null>(null);
  const [localNodeKey, setSelectedNodeKey] = useState(initialNodeKey);
  const selectedNodeKey = routed ? initialNodeKey : localNodeKey;
  // A project change remounts the workspace. Private coordinates and search
  // stay in this account's in-memory client, never in a URL or query key.
  const [origin, setOrigin] = useState(() => routed && tab === 'projects' && initialNodeKey
    ? client.getQueryData<PersonalOrigin>([...graphReturnKey(ownerCode), project, initialNodeKey]) : undefined);
  const privateScope = JSON.stringify([ownerCode, initialProject, personalProject]);
  const [treeFocus, setTreeFocus] = useState<(TreePosition & { scope: string; source?: string }) | undefined>(() => {
    const position = routed && tab === 'personal' && personalMode === 'tree'
      ? client.getQueryData<TreePosition>([...graphReturnKey(ownerCode), project, null]) : undefined;
    return position ? { scope: privateScope, ...position } : undefined;
  });
  const focus = privateScope === treeFocus?.scope && personalMode === 'tree' ? treeFocus : undefined;
  const [busyScope, setBusyScope] = useState<string>();
  const privateBusy = tab === 'personal' && busyScope === privateScope;
  const onPrivateBusy = useCallback((busy: boolean) => setBusyScope(busy ? privateScope : undefined), [privateScope]);
  const [projectExpanded, setProjectExpanded] = useState(true);

  useEffect(() => {
    setSelectedNodeKey(initialNodeKey);
    if (initialNodeKey) setProjectMode('graph');
  }, [initialNodeKey]);
  useDraftGuard(privateBusy, t('当前个人记忆草稿尚未保存，确定要离开吗？'));

  const query = useQuery({ queryKey: memoryCenterKey(ownerCode), queryFn: () => getMemoryCenter(), retry: false, refetchInterval: 10000 });
  const value = !query.error && query.data?.ownerCode === ownerCode ? query.data : undefined;
  const current = value?.projects.find(item => item.code === project);
  const agentContext = agentContextForProject(embeddedInAgent ? { projectCode: initialProject, teamCode, agentReturnPath } : {}, current?.code);
  const needsDetail = Boolean(current) && (tab === 'experiences' || (tab === 'projects' && projectMode === 'indexes'));
  const detail = useQuery({ queryKey: memoryCenterKey(ownerCode, project), queryFn: () => getMemoryCenter(project),
    enabled: needsDetail, retry: false, refetchInterval: 10000 });
  const accessDenied = wikiGraphAccessDenied(detail.error) || (detail.error instanceof ApiError && detail.error.code === 'project_forbidden');
  const graphError = origin && client.getQueryState(projectWikiGraphKey(ownerCode, project))?.error;
  const denied = accessDenied || wikiGraphAccessDenied(query.error) || wikiGraphAccessDenied(graphError) || (query.isSuccess && !current);
  const personalOrigin = current && !denied && tab === 'projects' && projectMode === 'graph'
    && origin?.ownerCode === ownerCode && origin.target === project && origin.node === selectedNodeKey ? origin : undefined;
  const forgetOrigin = useCallback(() => {
    setOrigin(undefined);
    if (routed) client.removeQueries({ queryKey: graphReturnKey(ownerCode) });
  }, [client, ownerCode, routed]);
  useEffect(() => {
    if (tab !== 'personal') setTreeFocus(undefined);
    // Consume the hand-off on arrival. Revisiting a public URL later must
    // not restore a previous search after leaving the memory workspace.
    if (tab !== 'projects' || projectMode !== 'graph' || !selectedNodeKey || denied) {
      forgetOrigin();
      return;
    }
    setOrigin(previous => previous?.ownerCode === ownerCode && previous.target === project && previous.node === selectedNodeKey ? previous : undefined);
    if (routed) client.removeQueries({ queryKey: graphReturnKey(ownerCode) });
  }, [client, ownerCode, project, selectedNodeKey, tab, projectMode, denied, routed, forgetOrigin]);
  const selected = current && !detail.error && detail.data?.ownerCode === ownerCode && detail.data.selectedProject?.materials.projectCode === project
    ? detail.data.selectedProject : undefined;
  const refresh = () => {
    void query.refetch();
    if (tab === 'episodes') {
      void client.invalidateQueries({ queryKey: ['agent-work', ownerCode] });
      void client.invalidateQueries({ queryKey: ['agent-fleet', ownerCode] });
    }
    if (needsDetail) void detail.refetch();
    if (tab === 'personal') {
      void client.invalidateQueries({ queryKey: personalMode === 'tree' && !focus?.source ? personalWikiGraphKey(ownerCode) : personalMemoryQueryKey(ownerCode) });
    }
    if (current && tab === 'projects' && projectMode === 'graph') {
      void client.invalidateQueries({ queryKey: projectWikiGraphKey(ownerCode, project) });
    }
  };

  const openProjectMode = (next: 'graph' | 'indexes') => {
    if (tab === 'projects' && projectMode === next) return;
    forgetOrigin();
    setSelectedNodeKey(undefined);
    setProjectMode(next);
    setTab('projects');
    if (embeddedInAgent) onRouteChange?.({ projectCode: project || undefined, tab: 'projects', showSources: next === 'indexes' });
  };
  const openPersonalMode = (mode: 'cards' | 'tree') => {
    forgetOrigin();
    setPersonalMode(mode);
    setTreeFocus(undefined);
    if (embeddedInAgent) onRouteChange?.({ projectCode: project || undefined, tab: 'personal', showTree: mode === 'tree' });
  };
  const handleSelectTab = (next: MemoryCenterTab) => {
    if (next === tab || (!routed && experienceGuard.current?.() === false)) return;
    forgetOrigin();
    setTreeFocus(undefined);
    setTab(next);
    if (embeddedInAgent) onRouteChange?.({ projectCode: project || undefined, tab: next, showTree: next === 'personal' && localPersonalMode === 'tree', showSources: next === 'projects' && localProjectMode === 'indexes' });
  };
  const handleSelectProject = (nextProject: string) => {
    if (!routed && experienceGuard.current?.() === false) return;
    forgetOrigin();
    setTreeFocus(undefined);
    setProject(nextProject);
    setSelectedNodeKey(undefined);
    if (embeddedInAgent) onRouteChange?.({ projectCode: nextProject || undefined, tab });
  };
  const handleJumpToProjectNode = (targetProject: string, nodeKey: string, personalKey: string, view: PersonalTreeView) => {
    if (!value?.projects.some(item => item.code === targetProject) || !personalKey || nodeKey === personalKey
      || !/^(?:material:(?:project|requirement|architecture|testing)|decision):[\w-]+$/u.test(nodeKey)) return;
    const next = { ownerCode, projectCode: project, key: personalKey, view, target: targetProject, node: nodeKey };
    forgetOrigin();
    if (routed) client.setQueryData([...graphReturnKey(ownerCode), targetProject, nodeKey], next);
    setOrigin(next);
    setTreeFocus(undefined);
    setProject(targetProject);
    setTab('projects');
    setProjectMode('graph');
    setSelectedNodeKey(nodeKey);
    if (embeddedInAgent) onRouteChange?.({ projectCode: targetProject, tab: 'projects', nodeKey });
  };

  const returnToPersonal = () => {
    if (!personalOrigin) return;
    const from = value?.projects.some(item => item.code === personalOrigin.projectCode) ? personalOrigin.projectCode : '';
    forgetOrigin();
    const position = { key: personalOrigin.key, view: personalOrigin.view };
    if (routed) client.setQueryData([...graphReturnKey(ownerCode), from, null], position);
    setTreeFocus({ scope: privateScope, ...position });
    setProject(from);
    setPersonalMode('tree');
    setTab('personal');
    setSelectedNodeKey(undefined);
    if (embeddedInAgent) onRouteChange?.({ projectCode: from || undefined, tab: 'personal', showTree: true });
  };

  const selectProject = !embeddedInAgent && value && value.projects.length > 0 && <label className="flex flex-wrap items-center gap-3 text-sm text-slate-700">
    <span>{t('查看有权项目')}</span><select aria-label={t('查看有权项目')} disabled={privateBusy} value={current?.code ?? ''}
      onChange={event => handleSelectProject(event.target.value)} className="max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2">
      <option value="">{t('选择项目')}</option>{value.projects.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}
    </select>
  </label>;
  const projectPrompt = value && !current && <section className={card}>
    {project && <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm text-amber-900">
      {t('所选项目不可读取，请核对当前权限。')}
      <button type="button" className="ui-button ui-button-secondary" disabled={query.isFetching} onClick={refresh}>{t('重试')}</button>
    </div>}
    {!value.projects.length ? <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-slate-700">
      <p>{t('当前没有可读取的项目。')}</p><a href="/teams" className="ui-button ui-button-secondary">{t('返回团队与项目')}</a>
    </div> : embeddedInAgent ? <>
      <h2 className="text-sm font-semibold text-slate-900">{t(tab === 'experiences' ? '选择项目查看经验' : '选择项目查看记忆')}</h2>
      <p className="mt-1 text-xs leading-5 text-slate-500">{t('从顶部切换项目，也可以直接打开下方项目。')}</p>
      <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{value.projects.slice(0, 6).map(item =>
        <li key={item.code}><button type="button" onClick={() => handleSelectProject(item.code)}
          className="flex h-full w-full items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-left text-sm font-medium text-cyan-800 hover:border-cyan-300 hover:bg-cyan-50/40">
          <span className="break-all">{item.name}<span className="mt-1 block text-xs font-normal text-slate-500">
            {item.indexes ? t('已索引 {ready}/{total} 份资料', { ready: item.syncedIndexes, total: item.indexes }) : t('暂无资料索引')}</span></span>
          <span aria-hidden="true">→</span>
        </button></li>)}</ul>
    </> : <p className="text-sm text-slate-600">{t(tab === 'experiences' ? '选择一个有权项目查看经验。' : '选择一个有权项目查看项目资料 Wiki 知识图谱与共享来源。')}</p>}
  </section>;
  const detailState = detail.isPending ? <p role="status" className={card}>{t('正在读取项目记忆…')}</p> :
    <div role="alert" className={card}>
      <p className="text-sm text-rose-800">{t(accessDenied
        ? '所选项目不可读取，请核对当前权限。' : '项目记忆暂时无法读取，请重试。')}</p>
      <button type="button" className="ui-button ui-button-secondary mt-3" disabled={detail.isFetching} onClick={refresh}>{t('重试')}</button>
    </div>;
  return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 px-4 py-5 sm:px-6"><div className={`mx-auto space-y-4 ${tab === 'projects' || tab === 'personal' ? 'max-w-[1440px]' : 'max-w-[1232px]'}`}>
    <header className={tab === 'overview' ? 'memory-sky' : 'memory-subhead'}>
      <div className="min-w-0">
        <h1 className="ui-page-title">{t('记忆中心')}</h1>
        <p className="ui-page-description">{t('项目资料和讨论按项目权限可见。个人偏好和采集记录仅你可见。')}</p>
        {tab === 'overview' && <div className="mt-5 flex flex-wrap items-center gap-4">
          <button type="button" className="studio-primary" onClick={() => handleSelectTab('episodes')}>{t('回看 Agent 经历')}<span aria-hidden="true">→</span></button>
          <button type="button" className="text-sm font-semibold text-indigo-950 hover:underline" onClick={() => openPersonalMode('tree')}>{t('个人记忆树图')}</button>
        </div>}
      </div>
      {tab === 'overview' && <MemoryOrbit />}
      <div className="memory-actions">
        <button type="button" disabled={query.isFetching || (needsDetail && detail.isFetching)} onClick={refresh} className="ui-button ui-button-secondary">{t('刷新')}</button>
        <a href="/account" className="ui-button ui-button-secondary">{t('个人设置')}</a>
      </div>
    </header>
    <MemoryCenterTabs selected={tab} onSelect={handleSelectTab} disabled={privateBusy} />
    {tab === 'personal' ? <div className="space-y-4">
      <div role="group" aria-label={t('个人记忆视图模式')} className="ui-segmented">
        <button type="button" disabled={privateBusy} aria-pressed={personalMode === 'cards'} onClick={() => openPersonalMode('cards')}
          className="ui-segmented-item">{t('卡片管理')}</button>
        <button type="button" disabled={privateBusy} aria-pressed={personalMode === 'tree'} onClick={() => openPersonalMode('tree')}
          className="ui-segmented-item">{t('个人记忆树图')}</button>
      </div>
      {personalMode === 'tree' && !focus?.source
        ? <PersonalMemoryGraph key={privateScope} ownerCode={ownerCode} initialNodeKey={focus?.key} initialView={focus?.view}
            readableProjects={value?.projects ?? []}
            onManage={(source, key, view) => setTreeFocus({ source, key, view, scope: privateScope })}
            onJumpToProjectNode={handleJumpToProjectNode} />
        : <PersonalMemoryWorkbench key={JSON.stringify([privateScope, focus?.source])} ownerCode={ownerCode}
            fromTree={focus?.source ? { source: focus.source, onBack: () => setTreeFocus({ scope: privateScope, key: focus.key, view: focus.view }) } : undefined}
            initialProject={embeddedInAgent ? personalProject : initialProject}
            teamCode={agentContext.teamCode} agentReturnPath={agentContext.agentReturnPath}
            context={{ projectCode: current?.code, projects: value?.projects ?? [], serviceEnabled: value?.serviceEnabled }}
            embedded onBusyChange={onPrivateBusy} />}
    </div> : query.isPending ? <p role="status" className={card}>{t('正在读取记忆中心…')}</p> : query.error || !value ?
      <div role="alert" className={card}><p className="text-sm text-rose-800">{t('记忆中心暂时无法读取，请重试。')}</p><button className="ui-context-action mt-3" onClick={() => void query.refetch()}>{t('重试')}</button></div> :
      tab === 'episodes' ? (project && (!current || current.status !== 'active') ? projectPrompt :
        <AgentMemories key={project} value={value} context={agentContext} />) :
      tab === 'overview' ? <MemoryCenterOverview value={value} {...agentContext} onSelect={handleSelectTab}
        onOpenIndexes={() => openProjectMode('indexes')} /> : tab === 'experiences' ? <div className="space-y-4">
        {selectProject}
        {!current ? projectPrompt : accessDenied ? detailState :
          <ExperienceWorkbench key={`${ownerCode}:${project}`} ownerCode={ownerCode} {...agentContext} projectCode={project} writeEnabled={value.serviceEnabled}
            experienceCode={project === initialProject ? initialExperienceCode : undefined} draftGuard={experienceGuard}
            onExperienceChange={routed ? experienceCode => onRouteChange?.({ projectCode: project, tab: 'experiences', experienceCode }) : undefined}
            projectPolicy={selected ? <ExperienceRecallPolicy ownerCode={ownerCode} policy={selected.materials} /> : detailState} />}
      </div> : tab === 'projects' ? <div className="space-y-4">
        {(selectProject || current) && <div className="flex flex-wrap items-center justify-between gap-3">
          {selectProject}
          {current && (
            <div role="group" aria-label={t('项目记忆子视图')} className="ui-segmented">
              <button type="button" aria-pressed={projectMode === 'graph'} onClick={() => openProjectMode('graph')}
                className="ui-segmented-item">{t('Wiki 知识图谱')}</button>
              <button type="button" aria-pressed={projectMode === 'indexes'} onClick={() => openProjectMode('indexes')}
                className="ui-segmented-item">{t('资料索引与共享来源')}</button>
            </div>
          )}
          {current && !embeddedInAgent && <a href={projectWorkspacePath(current.code)} className="ui-button ui-button-secondary">{t('返回项目')}</a>}
          {current && embeddedInAgent && projectMode === 'graph' && <a href={projectWorkspacePath(current.code, 'documents')} className="ui-button ui-button-secondary">{t('查看项目资料')}</a>}
        </div>}
        {!current ? projectPrompt : projectMode === 'graph' ? (
          <WikiKnowledgeGraph
            key={`${ownerCode}:${project}`}
            ownerCode={ownerCode}
            projectCode={project}
            initialNodeKey={selectedNodeKey}
            returnAction={personalOrigin && <button type="button" onClick={returnToPersonal} className="ui-next-action">{t('返回个人记忆')}</button>}
            onAccessDenied={origin ? forgetOrigin : undefined}
            onSelectNodeKey={key => {
              if (key && (key === origin?.key || /^(?:personal[_-]|root:account:)/u.test(key))) return;
              if (key !== selectedNodeKey) forgetOrigin();
              setSelectedNodeKey(key);
              if (embeddedInAgent) onRouteChange?.({ projectCode: project, tab: 'projects', nodeKey: key });
            }}
            onOpenExperiences={() => handleSelectTab('experiences')}
          />
        ) : !selected ? detailState : <>
          <ProjectMemorySummary value={selected.materials} expanded={projectExpanded} pending={detail.isFetching} onToggle={() => setProjectExpanded(expanded => !expanded)} onRefresh={() => void detail.refetch()} />
          <section aria-label={t('项目共享来源')} className={card}><h2 className="text-sm font-semibold text-slate-900">{t('项目共享来源')}</h2><p className="mt-2 text-xs leading-5 text-slate-500">{t('讨论记录不是团队决定，确认方案也不证明已实施。已落实事实须核对原始任务、测试或发布证据。')}</p>
            {selected.shared.length ? <ul className="mt-3 divide-y divide-slate-100">{selected.shared.map(row => <li key={row.source} className="py-3"><details><summary className="cursor-pointer text-sm text-slate-700"><span className="mr-2 rounded bg-slate-100 px-2 py-1 text-xs">{t(row.state === 'confirmed' ? '已确认方案' : '讨论记录')}</span><span className="break-all font-mono text-xs">{row.source}</span></summary><p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{row.text}</p>{row.topicCode && <a
              className="ui-context-action mt-2 inline-block"
              href={requirementWorkspacePath(project, { topic: { code: row.topicCode, entryCode: row.source, origin: 'memory' } })}>{t('查看业务来源')}{row.sourceRevision ? ` · r${row.sourceRevision}` : ''}</a>}</details></li>)}</ul> : <p className="mt-4 text-sm text-slate-500">{t('暂无可读取的共享记忆来源。已有资料索引仍可单独查阅。')}</p>}
            {selected.sharedTruncated && <p className="mt-2 text-xs text-amber-800">{t('仅显示最近一部分来源，请到项目中核对完整记录。')}</p>}</section>
        </>}
      </div> : <div className="space-y-4">
        <MemoryCaptureSummary value={value} {...agentContext} />
        <section aria-label={t('最近本人事件')} className={card}><h2 className="text-sm font-semibold text-slate-900">{t('最近本人事件')}</h2>
          {value.captures.recent.length ? <ul className="mt-3 divide-y divide-slate-100">{value.captures.recent.map(row => <li key={row.code} className="space-y-2 py-3 text-xs text-slate-600"><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium text-slate-800">{row.projectName}</span><span>{t(captureLabels[row.status])} · {t('尝试 {count} 次', { count: row.attempts })}</span></div>
            <p>{t('采集编号')} <code className="break-all">{row.code}</code></p>
            {row.receiptCode && <p>{t('整理回执')} <code className="break-all">{row.receiptCode}</code></p>}
            <p>{t('入队')} {date(row.receivedAt)} · {t('更新')} {date(row.updatedAt)}</p>
            {row.errorCode && <p className="text-amber-800">{t(safeErrorMessages[row.errorCode] ?? '请核对来源、权限或业务对象后重试。')} <code>{row.errorCode}</code></p>}
            <details><summary className="cursor-pointer">{t('来源标识')}</summary><dl className="mt-2 space-y-1 break-all font-mono"><div><dt className="inline">session：</dt><dd className="inline">{row.sessionId}</dd></div><div><dt className="inline">event：</dt><dd className="inline">{row.eventId}</dd></div></dl></details></li>)}</ul> : <p className="mt-3 text-sm text-slate-500">{t(value.serviceEnabled && value.projects.length ? '尚无事件。请先核对设备接入，再用新会话验证。' : '尚无事件。')}</p>}
          {value.captures.truncated && <p className="mt-3 text-xs text-slate-500">{t('仅显示最近 40 个本人事件。')}</p>}</section>
        <MemoryModelPanel value={value} />
      </div>}
  </div></main>;
}
