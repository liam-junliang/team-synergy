import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { personalProjectLabel } from './personalMemoryApi';
import { experienceEvidenceLabel } from './experienceApi';
import { FULL_LABEL_LIMIT, GraphViewSwitcher, useGraphView, type GraphView } from './MemoryGraphControls';
import {
  getPersonalWikiGraph,
  personalWikiGraphKey,
  type PersonalWikiNode,
} from './wikiGraphApi';
import { computeTreeSeededForceLayout } from './wikiGraphLayout';
import { personalGraphNode, personalReferenceTitle } from './wikiGraphLabels';

const PERSONAL_NODE_META: Record<PersonalWikiNode['kind'], { label: string; fill: string; stroke: string; badge: string }> = {
  account_root: { label: '本人账号', fill: '#0f172a', stroke: '#334155', badge: 'bg-slate-900 text-white' },
  personal_group_global: { label: '跨项目全局', fill: '#cffafe', stroke: '#0891b2', badge: 'bg-cyan-50 text-cyan-800' },
  personal_group_project: { label: '项目分组', fill: '#e2e8f0', stroke: '#64748b', badge: 'bg-slate-100 text-slate-700' },
  personal_preference: { label: '个人偏好', fill: '#0891b2', stroke: '#0e7490', badge: 'bg-cyan-50 text-cyan-900' },
  personal_experience: { label: '个人排障经验', fill: '#ea580c', stroke: '#c2410c', badge: 'bg-orange-50 text-orange-900' },
};

function truncateLabel(text: string, maxLen = 18): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

const historicalGroup = (node: PersonalWikiNode) => node.kind === 'personal_group_project' && node.historicalProject;
const nodeTitle = (node: PersonalWikiNode) => historicalGroup(node) ? personalProjectLabel(node) : node.title;
const nodeSummary = (node: PersonalWikiNode) => historicalGroup(node)
  ? t('你已无权查看此项目，仅保留你的个人记忆。') : node.summary;

export type PersonalTreeView = { search: string; viewMode: GraphView };

export function PersonalMemoryGraph({
  ownerCode,
  initialNodeKey,
  initialView,
  readableProjects,
  onManage,
  onJumpToProjectNode,
}: {
  ownerCode: string;
  initialNodeKey?: string;
  initialView?: PersonalTreeView;
  readableProjects?: readonly { code: string }[];
  onManage?: (source: string, key: string, view: PersonalTreeView) => void;
  onJumpToProjectNode?: (projectCode: string, nodeKey: string, personalKey: string, view: PersonalTreeView) => void;
}) {
  const locale = useLocale();
  const query = useQuery({
    queryKey: personalWikiGraphKey(ownerCode),
    queryFn: getPersonalWikiGraph,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    retry: false,
  });

  const [selectedKey, setSelectedKey] = useState(initialNodeKey);
  const [search, setSearch] = useState(initialView?.search ?? '');
  const graph = useMemo(() => {
    const data = query.data;
    if (!data || data.ownerCode !== ownerCode) return undefined;
    // The access list may refresh before this tree. Never revive a historical
    // label or a hidden quote from an older graph, even after access returns.
    const allowed = readableProjects && new Set(readableProjects.map(item => item.code));
    const nodes = data.nodes.map(node => {
      const hidden = node.historicalProject || (allowed && node.projectCode && !allowed.has(node.projectCode));
      const visible = hidden ? { ...node, historicalProject: true } : node;
      const localized = locale === 'zh-CN' ? visible : personalGraphNode(visible);
      if (!node.projectRefs) return localized;
      return { ...localized, projectRefs: node.projectRefs.map(ref =>
        ref.historicalProject || (hidden && node.projectCode === ref.projectCode) || (allowed && !allowed.has(ref.projectCode))
          ? { ...ref, historicalProject: true, readable: false } : ref) };
    });
    return { ...data, nodes };
  }, [ownerCode, query.data, locale, readableProjects]);
  const selected = graph?.nodes.find(node => node.key === selectedKey);
  const { viewMode, setViewMode, detail } = useGraphView(graph?.nodes.length ?? 0, selected?.key, initialView?.viewMode);
  const layout = useMemo(() => computeTreeSeededForceLayout(
    viewMode === 'graph' ? graph?.nodes ?? [] : [],
    viewMode === 'graph' ? (graph?.edges ?? []).map(edge => ({ source: edge.source, target: edge.target, origin: 'hierarchy' })) : [],
  ), [graph, viewMode]);

  if (!query.isPaused && (query.isPending || (query.isFetching && !query.isFetchedAfterMount))) {
    return <p role="status" className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">{t('正在加载个人记忆树图…')}</p>;
  }
  if (query.isPaused || query.error || !graph) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-white p-6 text-sm text-rose-800">
        <p>{t('个人记忆树图暂时无法读取，请重试。')}</p>
        <button type="button" onClick={() => void query.refetch()} className="ui-context-action mt-3">{t('重试')}</button>
      </div>
    );
  }

  const needle = search.trim().toLocaleLowerCase();
  const projectScope = selected?.applicability === 'project' && !selected.historicalProject && personalProjectLabel(selected);
  const rows = graph.nodes.filter(node => node.kind !== 'account_root' &&
    (!needle || [nodeTitle(node), nodeSummary(node), node.code ?? ''].some(value => value.toLocaleLowerCase().includes(needle))));
  const dense = graph.nodes.length > FULL_LABEL_LIMIT;
  const viewBoxWidth = Math.max(720, layout.bounds.width);
  const viewBoxHeight = Math.max(460, layout.bounds.height);
  const centerX = (layout.bounds.minX + layout.bounds.maxX) / 2;
  const centerY = (layout.bounds.minY + layout.bounds.maxY) / 2;

  return (
    <section aria-label={t('个人记忆树图')} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold text-slate-900">{t('个人记忆树图')}</h2>
            <span title={t('仅本人可见 · 与项目图谱物理隔离')} className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">{t('仅本人可见')}</span>
          </div>
          <p className="text-xs text-slate-500">
            {t('全局偏好 {global} · 项目偏好 {project} · 个人排障经验 {exp}', {
              global: graph.counts.globalPreferences,
              project: graph.counts.projectPreferences,
              exp: graph.counts.personalExperiences,
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <GraphViewSwitcher personal value={viewMode} onChange={setViewMode} />
          <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()} className="ui-context-action">{t('刷新')}</button>
        </div>
        {viewMode === 'list' && <div className="flex w-full flex-wrap items-center gap-2">
          <input type="search" autoComplete="off" aria-label={t('搜索树图中的个人记忆')} value={search} onChange={event => setSearch(event.target.value)}
            placeholder={t('搜索记忆标题、编码或摘要')} className="form-control form-control-compact max-w-lg" />
          {needle && <span role="status" className="text-xs text-slate-600">{t('匹配 {count} 个节点', { count: rows.length })}</span>}
          {search && <button type="button" className="ui-next-action" onClick={() => setSearch('')}>{t('清空搜索')}</button>}
        </div>}
        {graph.truncated && <p role="status" className="w-full text-xs text-amber-800">{t('仅显示部分记忆，请在卡片管理中查找其他条目。')}</p>}
        {selectedKey && !selected && <p role="alert" className="w-full text-sm text-amber-800">
          {t('当前树图中未找到之前的记忆。')}{' '}
          <button type="button" className="ui-next-action" onClick={() => { setSelectedKey(undefined); setSearch(''); }}>{t('清除定位')}</button>
        </p>}
      </div>

      <div className="grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        {viewMode === 'graph' ? (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-950/[0.02]">
            {graph.nodes.length <= 1 ? (
              <div className="grid min-h-[400px] place-items-center p-8 text-center text-sm text-slate-500">
                <div>
                  <p className="font-medium text-slate-700">{t('暂无有效个人偏好或个人排障经验')}</p>
                  <p className="mt-1 text-xs text-slate-500">{t('个人记忆与项目知识图谱严格隔离，不会自动混合展示。')}</p>
                </div>
              </div>
            ) : (
              <svg
                role="group"
                aria-label={t('个人记忆树关系图')}
                viewBox={`${-viewBoxWidth / 2} ${-viewBoxHeight / 2} ${viewBoxWidth} ${viewBoxHeight}`}
                className="h-[460px] w-full select-none"
              >
                <g transform={`translate(${-centerX} ${-centerY})`}>
                  {graph.edges.map(edge => {
                    const src = layout.byKey.get(edge.source);
                    const dst = layout.byKey.get(edge.target);
                    if (!src || !dst) return null;
                    return (
                      <line
                        key={edge.id}
                        x1={src.x}
                        y1={src.y}
                        x2={dst.x}
                        y2={dst.y}
                        stroke="#cbd5e1"
                        strokeWidth="1.5"
                      />
                    );
                  })}
                  {layout.nodes.map(item => {
                    const node = item.node;
                    const meta = PERSONAL_NODE_META[node.kind];
                    const isSelected = selectedKey === node.key;
                    const historicalCode = historicalGroup(node) && node.projectCode;
                    return (
                      <g
                        key={node.key}
                        transform={`translate(${item.x} ${item.y})`}
                        role="button" tabIndex={0} aria-label={nodeTitle(node)} aria-pressed={isSelected}
                        className="cursor-pointer"
                        onKeyDown={event => {
                          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedKey(node.key); }
                        }}
                        onClick={() => setSelectedKey(node.key)}
                      >
                        <title>{nodeTitle(node)}</title>
                        {isSelected && <circle r={item.radius + 5} fill="none" stroke="#0891b2" strokeWidth="2.5" />}
                        <circle r={item.radius} fill={meta.fill} stroke={meta.stroke} strokeWidth="1.6" />
                        {(!dense || isSelected || node.kind === 'account_root') && <text y={item.radius + 13} textAnchor="middle" fontSize="11" fontWeight={isSelected ? '700' : '500'} fill="#1e293b">
                          {historicalCode ? t('历史项目') : truncateLabel(nodeTitle(node))}
                          {historicalCode && <tspan x="0" dy="13">{historicalCode.length > 8 ? '…' + historicalCode.slice(-8) : historicalCode}</tspan>}
                        </text>}
                      </g>
                    );
                  })}
                </g>
              </svg>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-slate-200 bg-white">
            <ul className="scroll-region max-h-[min(65vh,44rem)] divide-y divide-slate-100 overflow-y-auto overscroll-contain">
              {rows.length === 0 && <li className="p-6 text-center text-sm text-slate-600">
                {needle ? t('没有匹配结果') : t('暂无有效个人偏好或个人排障经验')}
              </li>}
              {rows.map(node => (
                <li key={node.key}>
                  <button
                    type="button" aria-pressed={selectedKey === node.key}
                    onClick={() => setSelectedKey(node.key)}
                    className={`flex w-full items-start justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50 ${selectedKey === node.key ? 'bg-cyan-50/70' : ''}`}
                  >
                    <div className="min-w-0">
                      <span className={`mr-2 rounded px-1.5 py-0.5 text-[11px] font-medium ${PERSONAL_NODE_META[node.kind].badge}`}>
                        {t(PERSONAL_NODE_META[node.kind].label)}
                      </span>
                      <span className="break-words text-sm font-semibold text-slate-900">{nodeTitle(node)}</span>
                      {nodeSummary(node) !== nodeTitle(node) && <p className="mt-1 line-clamp-2 text-xs text-slate-500">{nodeSummary(node)}</p>}
                      {node.historicalProject && !historicalGroup(node) && <p className="mt-1 break-words text-xs text-slate-500">{personalProjectLabel(node)}</p>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <aside ref={detail} tabIndex={-1} aria-label={t('个人记忆节点详情')}
          className={`space-y-3 rounded-xl border border-slate-200 bg-white p-4 ${selected ? 'max-xl:order-first' : 'max-xl:hidden'}`}>
          {!selected ? (
            <div className="space-y-2 py-8 text-center">
              <p className="text-sm font-semibold text-slate-800">{t('选择一条记忆查看详情')}</p>
              <p className="text-xs leading-5 text-slate-500">{t('如果经验引用了项目资料，你可以在这里打开有权查看的来源。')}</p>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${PERSONAL_NODE_META[selected.kind].badge}`}>
                    {t(PERSONAL_NODE_META[selected.kind].label)}
                  </span>
                  {selected.applicability && (
                    <span className="min-w-0 break-all rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                      {projectScope ? t('仅适用于「{name}」', { name: projectScope })
                        : t(selected.applicability === 'account' ? '跨项目全局偏好' : selected.historicalProject ? '仅限原项目' : '仅限所属项目')}
                    </span>
                  )}
                  {selected.revision !== undefined && <span className="text-xs text-slate-500">{t('第 {version} 版', { version: selected.revision })}</span>}
                  <button type="button" className="ui-next-action ml-auto" onClick={() => setSelectedKey(undefined)}>{t('关闭')}</button>
                </div>
                <h3 className="break-words text-base font-bold text-slate-900">{nodeTitle(selected)}</h3>
              </div>

              {nodeSummary(selected) !== nodeTitle(selected) && <p className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-700">{nodeSummary(selected)}</p>}

              {!projectScope && !historicalGroup(selected) && (selected.projectName || selected.historicalProject) && (
                <p className="break-words text-xs text-slate-500">{t('来源/归属项目')} · <span className="font-medium text-slate-700">{personalProjectLabel(selected)}</span></p>
              )}

              {selected.kind === 'personal_preference' && selected.code && onManage && (
                <button type="button" className="ui-button ui-button-secondary" onClick={() => onManage(selected.code, selected.key, { search, viewMode })}>
                  {t('管理这条偏好')}
                </button>
              )}

              {selected.reviewNeeded && (
                <p className="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900">{t('超过 30 天未复审，可在「卡片管理」视图中确认仍然有效。')}</p>
              )}

              {selected.kind === 'personal_experience' && selected.projectRefs && selected.projectRefs.length > 0 && (
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <h4 className="text-xs font-bold text-slate-700">{t('引用的项目来源')}</h4>
                  <ul className="space-y-2">
                    {selected.projectRefs.map((ref, index) => (
                      <li key={`${ref.source}:${index}`} className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="min-w-0 break-words font-semibold text-slate-800">{personalReferenceTitle(ref)}</span>
                          <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-600 ring-1 ring-slate-200">
                            {t(experienceEvidenceLabel(ref))}
                          </span>
                        </div>
                        {ref.historicalProject && <p className="mt-1 break-words text-xs text-slate-500">{personalProjectLabel(ref)}</p>}
                        {ref.readable && ref.quote && <p className="mt-1 line-clamp-2 text-[11px] text-slate-600">{ref.quote}</p>}
                        {ref.readable && ref.nodeKey && onJumpToProjectNode ? (() => {
                          const targetNodeKey = ref.nodeKey;
                          return (
                            <button
                              type="button"
                              onClick={() => onJumpToProjectNode(ref.projectCode, targetNodeKey, selected.key, { search, viewMode })}
                              className="mt-2 inline-flex items-center gap-1 font-semibold text-cyan-700 hover:underline"
                            >{t('在项目知识图谱中查看')} →</button>
                          );
                        })() : !ref.readable ? (
                          <p className="mt-1.5 text-[11px] text-slate-600">{t('资料已归档或你已无权查看，原文和引用已隐藏。')}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
