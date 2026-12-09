import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { t } from './i18n';
import { useLocale } from './useLocale';
import {
  getPersonalWikiGraph,
  personalWikiGraphKey,
  type PersonalWikiNode,
} from './wikiGraphApi';
import { computeTreeSeededForceLayout } from './wikiGraphLayout';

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

export function PersonalMemoryGraph({
  ownerCode,
  onJumpToProjectNode,
}: {
  ownerCode: string;
  onJumpToProjectNode?: (projectCode: string, nodeKey: string) => void;
}) {
  useLocale();
  const query = useQuery({
    queryKey: personalWikiGraphKey(ownerCode),
    queryFn: getPersonalWikiGraph,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    retry: false,
  });

  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [viewMode, setViewMode] = useState<'graph' | 'list'>('graph');

  const graph = query.data?.ownerCode === ownerCode ? query.data : undefined;
  const layout = useMemo(
    () => computeTreeSeededForceLayout(
      graph?.nodes ?? [],
      (graph?.edges ?? []).map(edge => ({ source: edge.source, target: edge.target, origin: 'hierarchy' })),
    ),
    [graph],
  );
  const byKey = useMemo(() => new Map((graph?.nodes ?? []).map(node => [node.key, node])), [graph]);
  const selected = selectedKey ? byKey.get(selectedKey) : undefined;

  if (query.isPending || (query.isFetching && !query.isFetchedAfterMount)) {
    return <p role="status" className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">{t('正在加载个人记忆树图…')}</p>;
  }
  if (query.error || !graph) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-white p-6 text-sm text-rose-800">
        <p>{t('个人记忆树图暂时无法读取，请重试。')}</p>
        <button type="button" onClick={() => void query.refetch()} className="ui-context-action mt-3">{t('重试')}</button>
      </div>
    );
  }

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
            <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">{t('仅本人可见 · 与项目图谱物理隔离')}</span>
          </div>
          <p className="text-xs text-slate-500">
            {t('全局偏好 {global} · 项目偏好 {project} · 个人排障经验 {exp}', {
              global: graph.counts.globalPreferences,
              project: graph.counts.projectPreferences,
              exp: graph.counts.personalExperiences,
            })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div role="group" aria-label={t('个人树图展示方式')} className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
            <button
              type="button"
              aria-pressed={viewMode === 'graph'}
              onClick={() => setViewMode('graph')}
              className={`rounded-md px-2.5 py-1 font-medium ${viewMode === 'graph' ? 'bg-white text-cyan-900 shadow-sm' : 'text-slate-600'}`}
            >{t('树图')}</button>
            <button
              type="button"
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewMode('list')}
              className={`rounded-md px-2.5 py-1 font-medium ${viewMode === 'list' ? 'bg-white text-cyan-900 shadow-sm' : 'text-slate-600'}`}
            >{t('树列表')}</button>
          </div>
          <button type="button" onClick={() => void query.refetch()} className="ui-context-action">{t('刷新')}</button>
        </div>
      </div>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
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
                role="img"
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
                    return (
                      <g
                        key={node.key}
                        transform={`translate(${item.x} ${item.y})`}
                        className="cursor-pointer"
                        onClick={() => setSelectedKey(node.key)}
                      >
                        {isSelected && <circle r={item.radius + 5} fill="none" stroke="#0891b2" strokeWidth="2.5" />}
                        <circle r={item.radius} fill={meta.fill} stroke={meta.stroke} strokeWidth="1.6" />
                        <text y={item.radius + 13} textAnchor="middle" fontSize="11" fontWeight={isSelected ? '700' : '500'} fill="#1e293b">
                          {truncateLabel(node.title, 18)}
                        </text>
                      </g>
                    );
                  })}
                </g>
              </svg>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-slate-200 bg-white">
            <ul className="divide-y divide-slate-100">
              {graph.nodes.filter(n => n.kind !== 'account_root').map(node => (
                <li key={node.key}>
                  <button
                    type="button"
                    onClick={() => setSelectedKey(node.key)}
                    className={`flex w-full items-start justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50 ${selectedKey === node.key ? 'bg-cyan-50/70' : ''}`}
                  >
                    <div className="min-w-0">
                      <span className={`mr-2 rounded px-1.5 py-0.5 text-[11px] font-medium ${PERSONAL_NODE_META[node.kind].badge}`}>
                        {t(PERSONAL_NODE_META[node.kind].label)}
                      </span>
                      <span className="text-sm font-semibold text-slate-900">{node.title}</span>
                      <p className="mt-1 line-clamp-2 text-xs text-slate-500">{node.summary}</p>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <aside aria-label={t('个人记忆节点详情')} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          {!selected ? (
            <div className="space-y-2 py-8 text-center">
              <p className="text-sm font-semibold text-slate-800">{t('点击左侧树节点查看详情')}</p>
              <p className="text-xs leading-5 text-slate-500">{t('个人排障经验如引用了有权项目的资料，可在此通过单向跳板直接定位至对应项目知识图谱节点。')}</p>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${PERSONAL_NODE_META[selected.kind].badge}`}>
                    {t(PERSONAL_NODE_META[selected.kind].label)}
                  </span>
                  {selected.applicability && (
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                      {t(selected.applicability === 'account' ? '跨项目全局偏好' : '仅当前项目')}
                    </span>
                  )}
                  {selected.revision !== undefined && <span className="font-mono text-xs text-slate-500">r{selected.revision}</span>}
                </div>
                <h3 className="break-words text-base font-bold text-slate-900">{selected.title}</h3>
              </div>

              <p className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-700">{selected.summary}</p>

              {selected.projectName && (
                <p className="text-xs text-slate-500">{t('来源/归属项目')}：<span className="font-medium text-slate-700">{selected.projectName}</span></p>
              )}

              {selected.reviewNeeded && (
                <p className="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900">{t('超过 30 天未复审，可在「卡片管理」视图中确认仍然有效。')}</p>
              )}

              {/* One-way jump cards to Project Wiki Knowledge Graph for personal experience citations */}
              {selected.kind === 'personal_experience' && selected.projectRefs && selected.projectRefs.length > 0 && (
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <h4 className="text-xs font-bold text-slate-700">{t('关联项目资料引用（单向安全跳板）')}</h4>
                  <ul className="space-y-2">
                    {selected.projectRefs.map((ref, index) => (
                      <li key={`${ref.source}:${index}`} className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="font-semibold text-slate-800">{ref.readable && ref.title ? ref.title : ref.source}</span>
                          <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-600 ring-1 ring-slate-200">
                            {t(ref.outcome === 'contradict' ? '反证' : '支持证据')}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] text-slate-600">{ref.quote}</p>
                        {ref.readable && ref.nodeKey && onJumpToProjectNode ? (() => {
                          const targetNodeKey = ref.nodeKey;
                          return (
                            <button
                              type="button"
                              onClick={() => onJumpToProjectNode(ref.projectCode, targetNodeKey)}
                              className="mt-2 inline-flex items-center gap-1 font-semibold text-cyan-700 hover:underline"
                            >{t('在项目知识图谱中查看')} →</button>
                          );
                        })() : !ref.readable ? (
                          <p className="mt-1.5 text-[11px] text-slate-400">{t('来源项目当前无读取权限或目标已归档（已隔离详情）')}</p>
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
