import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t, formatDateTime } from './i18n';
import { useLocale } from './useLocale';
import { PersonalMemoryWorkbench } from './PersonalMemoryWorkbench';
import { PersonalMemoryGraph } from './PersonalMemoryGraph';
import { WikiKnowledgeGraph } from './WikiKnowledgeGraph';
import { ExperienceWorkbench } from './ExperienceWorkbench';
import { ProjectMemorySummary } from './ProjectMemoryPanel';
import { getMemoryCenter, memoryCenterKey, type MemoryCenterView } from './memoryCenterApi';
import { setExperienceRecall, type ProjectMemoryManagementView } from './memoryManagementApi';
import { agentFleetWorkspacePath, requirementWorkspacePath } from './workspaceRouting';
import { registerWorkspaceNavigationGuard } from './workspaceNavigation';

export type MemoryCenterTab = 'overview' | 'projects' | 'personal' | 'experiences' | 'processing';
const tabs: Array<{ id: MemoryCenterTab; label: string }> = [
  { id: 'overview', label: '总览' }, { id: 'projects', label: '项目记忆' }, { id: 'personal', label: '个人记忆' },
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
  return <nav aria-label={t('记忆中心视图')} className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-white p-1">
    {tabs.map(tab => <button key={tab.id} type="button" disabled={disabled && selected !== tab.id} aria-pressed={selected === tab.id} onClick={() => onSelect(tab.id)}
      className={`min-h-10 flex-1 rounded-lg px-3 py-2 text-sm font-medium transition sm:flex-none ${selected === tab.id ? 'bg-cyan-50 text-cyan-900 ring-1 ring-inset ring-cyan-200' : 'text-slate-600 hover:bg-slate-50'}`}>{t(tab.label)}</button>)}
  </nav>;
}

export function MemoryCaptureSummary({ value }: { value: MemoryCenterView }) {
  return <section aria-label={t('本人的采集状态')} className={card}>
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-sm font-semibold text-slate-900">{t('服务收到的本人事件')}</h2>
      <p role="status" className="mt-2 text-sm font-medium text-slate-800">{t(value.captures.total === 0 ? '尚未收到事件' : '已收到 {count} 个事件', { count: value.captures.total })}</p></div>
      <span className="rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-600">{t('客户端接入状态：未知')}</span></div>
    <p className="mt-2 text-xs leading-5 text-slate-500">{t('服务器无法判断设备是否安装或信任 Hook。0 个事件不代表已启用，也不能据此断言未安装。')}</p>
    <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">{Object.entries(captureLabels).map(([status, label]) => <div key={status} className="rounded-lg bg-slate-50 px-3 py-2">
      <dt className="text-xs text-slate-500">{t(label)}</dt><dd className="mt-1 text-lg font-semibold tabular-nums text-slate-800">{value.captures.counts[status as keyof typeof captureLabels]}</dd></div>)}</dl>
    <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-500"><span>{t('最近入队')}：{date(value.captures.lastReceivedAt)}</span><span>{t('最近处理')}：{date(value.captures.lastProcessedAt)}</span></div>
  </section>;
}

export function MemoryModelPanel({ value }: { value: MemoryCenterView }) {
  const { model } = value, observation = model.observation;
  return <section aria-label={t('模型整理与观测')} className={card}>
    <h2 className="text-sm font-semibold text-slate-900">{t('模型整理与观测')}</h2>
    <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2"><div><dt className="text-xs text-slate-500">{t('当前进程 provider')}</dt><dd className="mt-1 break-all text-slate-800">{model.provider} <span className="text-xs text-slate-500">· {t(model.providerSource === 'explicit' ? '显式配置' : '默认值')}</span></dd></div>
      <div><dt className="text-xs text-slate-500">{t('当前进程 model')}</dt><dd className="mt-1 break-all text-slate-800">{model.model} <span className="text-xs text-slate-500">· {t(model.modelSource === 'explicit' ? '显式配置' : '默认值')}</span></dd></div></dl>
    <p className="mt-3 text-xs leading-5 text-slate-500">{t('这是会话整理器的运行配置，和检索引擎内部模型是不同链路。处理完成不证明模型必然被调用，调用成功也不等于形成记忆或共识。')}</p>
    {observation ? <div className="mt-3 rounded-lg border border-amber-100 bg-amber-50/60 p-3 text-xs leading-5 text-amber-950">
      <p className="font-semibold">{t('管理员服务级观测：仅当前进程')}</p>
      <p>{t('实际请求 {attempts} · 响应解析成功 {successes} · 请求错误 {errors}', { attempts: observation.attempts, successes: observation.successes, errors: observation.errors })}</p>
      <p>{t('观测始于')} {date(observation.startedAt)} · {t('最近请求')} {date(observation.lastAttemptAt)}</p>
      <p>{t('这是全服务聚合，不是当前账号的调用历史；重启前和其他进程的调用未知。')}</p>
    </div> : <p className="mt-3 rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">{t('服务级调用统计仅系统管理员可见。本人事件的真实状态以采集记录为准，服务器尚无逐事件模型调用证明。')}</p>}
  </section>;
}

export function MemoryCenterOverview({ value, onSelect }: { value: MemoryCenterView; onSelect: (tab: MemoryCenterTab) => void }) {
  const indexes = value.projects.reduce((total, project) => total + project.indexes, 0);
  const metrics = [
    { label: '有权项目', count: value.projects.length, detail: '项目权限决定可见范围', target: 'projects' as const },
    { label: '已登记资料索引', count: indexes, detail: '每份资料只计一次', target: 'projects' as const },
    { label: '本人个人记忆', count: value.personal.total, detail: '含使用中与已撤回', target: 'personal' as const },
    { label: '收到的本人事件', count: value.captures.total, detail: '当前有权项目的本人来源', target: 'processing' as const },
  ];
  return <div className="space-y-4"><section aria-label={t('可见范围与条目')} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
    {metrics.map(metric => <button key={metric.label} type="button" onClick={() => onSelect(metric.target)} className={`${card} text-left hover:border-cyan-300 focus-visible:outline-2 focus-visible:outline-cyan-600`}>
      <h2 className="text-xs font-medium text-slate-500">{t(metric.label)}</h2><p className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">{metric.count}</p><p className="mt-1 text-xs leading-5 text-slate-500">{t(metric.detail)}</p></button>)}
  </section><p className="text-xs leading-5 text-slate-500">{t('索引是资料目录与引用，Wiki/Core 是同一条目的检索副本。同步就绪不等于方案已确认或工作已落实。')}</p>
    <MemoryCaptureSummary value={value} />
    <div className="flex justify-end"><button type="button" className="ui-context-action" onClick={() => onSelect('processing')}>{t('查看采集与模型状态')}</button></div>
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
  personalProject,
  embeddedInAgent = false,
  onRouteChange,
}: {
  ownerCode: string;
  initialProject?: string;
  initialTab?: MemoryCenterTab;
  initialNodeKey?: string;
  personalProject?: string;
  embeddedInAgent?: boolean;
  onRouteChange?: (next: { projectCode?: string; tab?: MemoryCenterTab; nodeKey?: string }) => void;
}) {
  useLocale();
  const [tab, setTab] = useState<MemoryCenterTab>(() => {
    if (initialTab) return initialTab;
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('view') === 'processing') return 'processing';
    return initialProject ? 'personal' : 'overview';
  });
  const [project, setProject] = useState(initialProject ?? '');
  const [projectMode, setProjectMode] = useState<'graph' | 'indexes'>('graph');
  const [personalMode, setPersonalMode] = useState<'cards' | 'tree'>('cards');
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | undefined>(initialNodeKey);
  const [privateBusy, setPrivateBusy] = useState(false);
  const [projectExpanded, setProjectExpanded] = useState(true);

  useEffect(() => {
    if (privateBusy) return;
    if (embeddedInAgent && initialProject !== undefined) setProject(initialProject);
  }, [embeddedInAgent, initialProject, privateBusy]);
  useEffect(() => {
    if (privateBusy) return;
    if (initialTab) setTab(initialTab);
  }, [initialTab, privateBusy]);
  useEffect(() => {
    if (privateBusy) return;
    setSelectedNodeKey(initialNodeKey);
  }, [initialNodeKey, privateBusy]);
  useEffect(() => {
    if (!privateBusy || typeof window === 'undefined') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const unregister = registerWorkspaceNavigationGuard(() => window.confirm(t('当前个人记忆草稿尚未保存，确定要离开吗？')));
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      unregister();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [privateBusy]);

  const query = useQuery({ queryKey: memoryCenterKey(ownerCode), queryFn: () => getMemoryCenter(), retry: false, refetchInterval: 10000 });
  const detail = useQuery({ queryKey: memoryCenterKey(ownerCode, project), queryFn: () => getMemoryCenter(project),
    enabled: Boolean(project) && (tab === 'projects' || tab === 'experiences'), retry: false, refetchInterval: 10000 });
  const value = query.data?.ownerCode === ownerCode ? query.data : undefined;
  const selected = detail.data?.ownerCode === ownerCode && detail.data.selectedProject?.materials.projectCode === project ? detail.data.selectedProject : undefined;

  const handleSelectTab = (next: MemoryCenterTab) => {
    setTab(next);
    if (embeddedInAgent) onRouteChange?.({ projectCode: project || undefined, tab: next });
  };
  const handleSelectProject = (nextProject: string) => {
    setProject(nextProject);
    setSelectedNodeKey(undefined);
    if (embeddedInAgent) onRouteChange?.({ projectCode: nextProject || undefined, tab });
  };
  const handleJumpToProjectNode = (targetProject: string, nodeKey: string) => {
    setProject(targetProject);
    setTab('projects');
    setProjectMode('graph');
    setSelectedNodeKey(nodeKey);
    if (embeddedInAgent) onRouteChange?.({ projectCode: targetProject, tab: 'projects', nodeKey });
  };

  const selectProject = value && <label className="flex flex-wrap items-center gap-3 text-sm text-slate-700"><span>{t('查看有权项目')}</span><select aria-label={t('查看有权项目')} disabled={privateBusy} value={project} onChange={event => handleSelectProject(event.target.value)} className="max-w-full rounded-lg border border-slate-300 bg-white px-3 py-2"><option value="">{t('选择项目')}</option>{value.projects.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}</select></label>;
  return <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 lg:p-8"><div className={`mx-auto space-y-4 ${embeddedInAgent ? 'max-w-[1440px]' : 'max-w-6xl'}`}>
    <header className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-semibold text-cyan-700">{t(embeddedInAgent ? 'Agent 中心 · 记忆与知识图谱' : '个人与项目空间')}</p><h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">{t('记忆中心')}</h1>
      <p className="mt-1 text-sm leading-6 text-slate-500">{t('项目资料 Wiki 知识图谱与共享来源按项目权限可见，个人记忆树与采集事件仅本人可见。')}</p></div>
      <div className="flex gap-3"><button type="button" disabled={query.isFetching} onClick={() => { void query.refetch(); if (project) void detail.refetch(); }} className="ui-context-action">{t('刷新')}</button><a href="/account" className="ui-context-action">{t('个人设置')}</a></div></header>
    <MemoryCenterTabs selected={tab} onSelect={handleSelectTab} disabled={privateBusy} />
    {tab === 'personal' ? <div className="space-y-4">
      <div role="group" aria-label={t('个人记忆视图模式')} className="inline-flex rounded-xl border border-slate-200 bg-white p-1 text-xs">
        <button type="button" disabled={privateBusy} aria-pressed={personalMode === 'cards'} onClick={() => setPersonalMode('cards')}
          className={`rounded-lg px-3 py-1.5 font-medium ${personalMode === 'cards' ? 'bg-cyan-50 text-cyan-900 ring-1 ring-inset ring-cyan-200' : 'text-slate-600 hover:bg-slate-50'}`}>{t('卡片管理')}</button>
        <button type="button" disabled={privateBusy} aria-pressed={personalMode === 'tree'} onClick={() => setPersonalMode('tree')}
          className={`rounded-lg px-3 py-1.5 font-medium ${personalMode === 'tree' ? 'bg-cyan-50 text-cyan-900 ring-1 ring-inset ring-cyan-200' : 'text-slate-600 hover:bg-slate-50'}`}>{t('个人记忆树图')}</button>
      </div>
      {personalMode === 'tree'
        ? <PersonalMemoryGraph ownerCode={ownerCode} onJumpToProjectNode={handleJumpToProjectNode} />
        : <PersonalMemoryWorkbench ownerCode={ownerCode} initialProject={embeddedInAgent ? personalProject : initialProject} embedded onBusyChange={setPrivateBusy} />}
    </div> : query.isPending ? <p role="status" className={card}>{t('正在读取记忆中心…')}</p> : query.error || !value ?
      <div role="alert" className={card}><p className="text-sm text-rose-800">{t('记忆中心暂时无法读取，请重试。')}</p><button className="ui-context-action mt-3" onClick={() => void query.refetch()}>{t('重试')}</button></div> :
      tab === 'overview' ? <MemoryCenterOverview value={value} onSelect={handleSelectTab} /> : tab === 'experiences' ? <div className="space-y-4">
        {selectProject}
        {selected && !detail.error && <ExperienceRecallPolicy key={`${ownerCode}:${project}:recall`} ownerCode={ownerCode} policy={selected.materials} />}
        {value.projects.some(item => item.code === project) ? <ExperienceWorkbench key={`${ownerCode}:${project}`} ownerCode={ownerCode} projectCode={project} writeEnabled={value.serviceEnabled} />
          : <p className={card}>{t('选择一个有权项目查看经验。')}</p>}
      </div> : tab === 'projects' ? <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {selectProject}
          {project && (
            <div role="group" aria-label={t('项目记忆子视图')} className="inline-flex rounded-xl border border-slate-200 bg-white p-1 text-xs">
              <button type="button" aria-pressed={projectMode === 'graph'} onClick={() => setProjectMode('graph')}
                className={`rounded-lg px-3 py-1.5 font-medium ${projectMode === 'graph' ? 'bg-cyan-50 text-cyan-900 ring-1 ring-inset ring-cyan-200' : 'text-slate-600 hover:bg-slate-50'}`}>{t('Wiki 知识图谱')}</button>
              <button type="button" aria-pressed={projectMode === 'indexes'} onClick={() => setProjectMode('indexes')}
                className={`rounded-lg px-3 py-1.5 font-medium ${projectMode === 'indexes' ? 'bg-cyan-50 text-cyan-900 ring-1 ring-inset ring-cyan-200' : 'text-slate-600 hover:bg-slate-50'}`}>{t('资料索引与共享来源')}</button>
            </div>
          )}
        </div>
        {!project ? <p className={card}>{t(value.projects.length ? '选择一个有权项目查看项目资料 Wiki 知识图谱与共享来源。' : '当前没有可读取的项目。')}</p> : projectMode === 'graph' ? (
          <WikiKnowledgeGraph
            key={`${ownerCode}:${project}`}
            ownerCode={ownerCode}
            projectCode={project}
            initialNodeKey={selectedNodeKey}
            onSelectNodeKey={key => {
              setSelectedNodeKey(key);
              if (embeddedInAgent) onRouteChange?.({ projectCode: project, tab: 'projects', nodeKey: key });
            }}
            onOpenExperiences={() => handleSelectTab('experiences')}
          />
        ) : detail.isPending ? <p role="status" className={card}>{t('正在读取项目记忆…')}</p> : detail.error || !selected ? <p role="alert" className={card}>{t('所选项目不可读取，请核对当前权限。')}</p> : <>
          <ProjectMemorySummary value={selected.materials} expanded={projectExpanded} pending={detail.isFetching} onToggle={() => setProjectExpanded(expanded => !expanded)} onRefresh={() => void detail.refetch()} />
          <section aria-label={t('项目共享来源')} className={card}><h2 className="text-sm font-semibold text-slate-900">{t('项目共享来源')}</h2><p className="mt-2 text-xs leading-5 text-slate-500">{t('讨论记录不是团队决定，确认方案也不证明已实施。已落实事实须核对原始任务、测试或发布证据。')}</p>
            {selected.shared.length ? <ul className="mt-3 divide-y divide-slate-100">{selected.shared.map(row => <li key={row.source} className="py-3"><details><summary className="cursor-pointer text-sm text-slate-700"><span className="mr-2 rounded bg-slate-100 px-2 py-1 text-xs">{t(row.state === 'confirmed' ? '已确认方案' : '讨论记录')}</span><span className="break-all font-mono text-xs">{row.source}</span></summary><p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{row.text}</p>{row.requirementCode && <a className="ui-context-action mt-2 inline-block" href={requirementWorkspacePath(project, { tab: 'topics' })}>{t('查看业务来源')}{row.sourceRevision ? ` · r${row.sourceRevision}` : ''}</a>}</details></li>)}</ul> : <p className="mt-4 text-sm text-slate-500">{t('暂无可读取的共享记忆来源。已有资料索引仍可单独查阅。')}</p>}
            {selected.sharedTruncated && <p className="mt-2 text-xs text-amber-800">{t('仅显示最近一部分来源，请到项目中核对完整记录。')}</p>}</section>
        </>}
      </div> : <div className="space-y-4"><MemoryCaptureSummary value={value} />
        <section className={card} aria-label={t('接入与诊断')}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div><h2 className="text-sm font-semibold text-slate-900">{t('接入与诊断')}</h2>
              <p className="mt-2 text-xs leading-5 text-slate-600">{t(value.serviceEnabled ? '服务接收开关已开启，客户端是否安装、信任或启动仍未知。' : '服务接收开关未开启，已有记录仍可查阅。')}</p>
              <p className="mt-1 text-xs leading-5 text-slate-600">{t('在 Agent 接入查看本机诊断命令，再用终端返回的采集编号核对下方记录。')}</p>
            </div>
            <a className="ui-context-action" href={agentFleetWorkspacePath({ projectCode: project || undefined }, { drawer: 'connect', setup: 'capture' })}>{t('查看本机接入与诊断')}</a>
          </div>
        </section>
        <MemoryModelPanel value={value} />
        <section aria-label={t('最近本人事件')} className={card}><h2 className="text-sm font-semibold text-slate-900">{t('最近本人事件')}</h2>
          {value.captures.recent.length ? <ul className="mt-3 divide-y divide-slate-100">{value.captures.recent.map(row => <li key={row.code} className="space-y-2 py-3 text-xs text-slate-600"><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium text-slate-800">{row.projectName}</span><span>{t(captureLabels[row.status])} · {t('尝试 {count} 次', { count: row.attempts })}</span></div>
            <p>{t('采集编号')} <code className="break-all">{row.code}</code></p>
            {row.receiptCode && <p>{t('整理回执')} <code className="break-all">{row.receiptCode}</code></p>}
            <p>{t('入队')} {date(row.receivedAt)} · {t('更新')} {date(row.updatedAt)}</p>
            {row.errorCode && <p className="text-amber-800">{t(safeErrorMessages[row.errorCode] ?? '请核对来源、权限或业务对象后重试。')} <code>{row.errorCode}</code></p>}
            <details><summary className="cursor-pointer">{t('来源标识')}</summary><dl className="mt-2 space-y-1 break-all font-mono"><div><dt className="inline">session：</dt><dd className="inline">{row.sessionId}</dd></div><div><dt className="inline">event：</dt><dd className="inline">{row.eventId}</dd></div></dl></details></li>)}</ul> : <p className="mt-3 text-sm text-slate-500">{t('尚无事件。请先核对设备接入，再用新会话验证。')}</p>}
          {value.captures.truncated && <p className="mt-3 text-xs text-slate-500">{t('仅显示最近 40 个本人事件。')}</p>}</section>
      </div>}
  </div></main>;
}
