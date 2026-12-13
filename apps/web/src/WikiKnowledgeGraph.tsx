import { useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent, type ReactNode, type WheelEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { ApiError } from './apiError';
import { useAuthorizationOnline } from './useAuthorizationOnline';
import { projectGraphNode } from './wikiGraphLabels';
import { experienceEvidenceLabel } from './experienceApi';
import { CopyCode } from './SkillShared';
import { FULL_LABEL_LIMIT, GraphViewSwitcher, useGraphView } from './MemoryGraphControls';
import {
  createProjectWikiLink,
  deleteProjectWikiLink,
  getProjectWikiGraph,
  matchesWikiNodeSource,
  projectWikiGraphKey,
  projectWikiNodeSourceKey,
  readProjectWikiNodeSource,
  updateProjectWikiLink,
  type ManualWikiLinkEndpointKind,
  type ManualWikiLinkRelationType,
  type ProjectWikiEdge,
  type ProjectWikiNode,
  type ProjectWikiNodeKind,
  type ProjectWikiRelationType,
} from './wikiGraphApi';
import {
  collectNeighborhood,
  computeTreeSeededForceLayout,
  filterProjectGraphData,
  isStructureNodeKind,
  type ProjectGraphCategoryFilter,
  type ProjectGraphFocusMode,
} from './wikiGraphLayout';
import {
  projectDocumentWorkspacePath,
  projectHomeWorkspacePath,
  requirementWorkspacePath,
  testingWorkspacePath,
} from './workspaceRouting';

const NODE_META: Record<ProjectWikiNodeKind, { label: string; fill: string; stroke: string; badge: string }> = {
  project_root: { label: '项目根', fill: '#0f172a', stroke: '#334155', badge: 'bg-slate-900 text-white' },
  folder: { label: '目录节点', fill: '#e2e8f0', stroke: '#64748b', badge: 'bg-slate-100 text-slate-700' },
  module: { label: '功能模块', fill: '#dbeafe', stroke: '#3b82f6', badge: 'bg-blue-50 text-blue-800' },
  memory_cluster: { label: '记忆分区', fill: '#fef3c7', stroke: '#d97706', badge: 'bg-amber-50 text-amber-800' },
  material_project: { label: '项目文档', fill: '#0891b2', stroke: '#0e7490', badge: 'bg-cyan-50 text-cyan-800' },
  material_requirement: { label: '需求文档', fill: '#4f46e5', stroke: '#3730a3', badge: 'bg-indigo-50 text-indigo-800' },
  material_architecture: { label: '架构资料', fill: '#7c3aed', stroke: '#5b21b6', badge: 'bg-violet-50 text-violet-800' },
  material_testing: { label: '测试资料', fill: '#059669', stroke: '#047857', badge: 'bg-emerald-50 text-emerald-800' },
  topic_decision: { label: '议题与方案', fill: '#d97706', stroke: '#b45309', badge: 'bg-amber-50 text-amber-900' },
  project_experience: { label: '排障经验', fill: '#ea580c', stroke: '#c2410c', badge: 'bg-orange-50 text-orange-900' },
  project_digest: { label: '演进摘要', fill: '#334155', stroke: '#0f172a', badge: 'bg-slate-200 text-slate-800' },
};

const STATE_LABELS: Record<ProjectWikiNode['state'], string> = {
  structure: '结构节点',
  documented: '资料记载',
  discussed: '讨论记录',
  confirmed: '已确认方案',
  clue: '经验线索',
  verified: '已验证经验',
  needs_review: '待复核',
  digest: '演进摘要',
};

const RELATION_LABELS: Record<ProjectWikiRelationType, string> = {
  contains: '包含',
  references: '双链引用',
  decides: '确认决策',
  discusses: '讨论关联',
  adopted_from: '采纳自',
  supports: '支持证据',
  contradicts: '反驳/冲突',
  summarizes: '汇总引用',
  depends_on: '依赖',
  relates_to: '关联',
  elaborates: '补充说明',
  verifies: '验证覆盖',
  supersedes: '替代',
};

const ORIGIN_LABELS = {
  hierarchy: '目录骨架',
  extracted: '自动提取',
  manual: '人工标注',
} as const;

const MANUAL_RELATIONS: ManualWikiLinkRelationType[] = [
  'depends_on',
  'relates_to',
  'elaborates',
  'verifies',
  'contradicts',
  'supersedes',
];

const CATEGORIES: Array<{ id: ProjectGraphCategoryFilter; label: string }> = [
  { id: 'all', label: '全部节点' },
  { id: 'project', label: '项目文档' },
  { id: 'requirement', label: '需求文档' },
  { id: 'architecture', label: '架构资料' },
  { id: 'testing', label: '测试资料' },
  { id: 'shared_memory', label: '决策与经验' },
];

function isLinkableEndpointKind(kind: ProjectWikiNodeKind): kind is ManualWikiLinkEndpointKind {
  return !isStructureNodeKind(kind);
}

function originalSourceHref(projectCode: string, node: ProjectWikiNode): string | undefined {
  if (node.kind === 'material_project') return projectDocumentWorkspacePath(projectCode, node.code);
  if (node.kind === 'material_requirement') return requirementWorkspacePath(projectCode, { documentCode: node.code });
  if (node.kind === 'material_architecture') return projectHomeWorkspacePath(projectCode, 'architecture', node.code);
  if (node.kind === 'material_testing') return testingWorkspacePath(projectCode, 'assets', node.code);
  if (node.kind === 'topic_decision') return requirementWorkspacePath(projectCode, { tab: 'topics' });
  return undefined;
}

function edgeStroke(edge: ProjectWikiEdge): { color: string; width: number; dash?: string } {
  if (edge.origin === 'hierarchy') return { color: '#cbd5e1', width: 1.2 };
  if (edge.relationType === 'contradicts') return { color: '#e11d48', width: edge.origin === 'manual' ? 2.4 : 1.9, dash: '5 3' };
  if (edge.origin === 'manual') return { color: '#0f766e', width: 2.3 };
  return { color: '#0284c7', width: 1.7 };
}

function truncateLabel(text: string, maxLen = 18): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function wikiGraphAccessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}

export function WikiKnowledgeGraph({
  ownerCode,
  projectCode,
  initialNodeKey,
  returnAction,
  onSelectNodeKey,
  onOpenExperiences,
  onAccessDenied,
}: {
  ownerCode: string;
  projectCode: string;
  initialNodeKey?: string | null;
  returnAction?: ReactNode;
  onSelectNodeKey?: (key: string | undefined) => void;
  onOpenExperiences?: () => void;
  onAccessDenied?: () => void;
}) {
  const locale = useLocale();
  const queryClient = useQueryClient();
  const online = useAuthorizationOnline();
  const graphQuery = useQuery({
    queryKey: projectWikiGraphKey(ownerCode, projectCode),
    queryFn: () => getProjectWikiGraph(projectCode),
    enabled: Boolean(projectCode),
    retry: false,
  });

  const [showHierarchy, setShowHierarchy] = useState(true);
  const [category, setCategory] = useState<ProjectGraphCategoryFilter>('all');
  const [search, setSearch] = useState('');
  const [requestedKey, setSelectedKey] = useState(initialNodeKey);
  const [hoveredKey, setHoveredKey] = useState<string | undefined>(undefined);
  const [focusMode, setFocusMode] = useState<ProjectGraphFocusMode>('all');

  // Viewport transform (pan + zoom) and manual dragged node offsets
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [dragOverrides, setDragOverrides] = useState<Record<string, { x: number; y: number }>>({});
  const dragState = useRef<
    | { kind: 'pan'; startX: number; startY: number; originX: number; originY: number }
    | { kind: 'node'; key: string; startX: number; startY: number; nodeX: number; nodeY: number; moved: boolean }
    | null
  >(null);

  // Manual link creation & editing state
  const [addingLink, setAddingLink] = useState(false);
  const [targetSearch, setTargetSearch] = useState('');
  const [targetKey, setTargetKey] = useState('');
  const [relationType, setRelationType] = useState<ManualWikiLinkRelationType>('depends_on');
  const [linkNote, setLinkNote] = useState('');
  const [editingLinkCode, setEditingLinkCode] = useState<string | null>(null);
  const [editLinkNote, setEditLinkNote] = useState('');
  const [showOriginalReadback, setShowOriginalReadback] = useState(false);

  const graph = useMemo(() => {
    const data = graphQuery.data;
    if (!data || data.projectCode !== projectCode) return undefined;
    return locale === 'zh-CN' ? data : { ...data, nodes: data.nodes.map(projectGraphNode) };
  }, [projectCode, graphQuery.data, locale]);
  const allNodesByKey = useMemo(() => new Map((graph?.nodes ?? []).map(node => [node.key, node])), [graph?.nodes]);
  const selectedNode = requestedKey ? allNodesByKey.get(requestedKey) : undefined;
  const selectedKey = selectedNode?.key;
  const missingNode = requestedKey !== undefined && !selectedNode;
  const { viewMode, setViewMode, detail } = useGraphView(graph?.nodes.length ?? 0, selectedKey);

  useEffect(() => {
    setDragOverrides({});
    setViewport({ x: 0, y: 0, scale: 1 });
    setAddingLink(false);
    setEditingLinkCode(null);
    setShowOriginalReadback(false);
  }, [projectCode]);

  useEffect(() => {
    setSelectedKey(initialNodeKey);
    setAddingLink(false);
    setEditingLinkCode(null);
    setShowOriginalReadback(false);
  }, [initialNodeKey]);

  const selectNode = (key: string | undefined) => {
    setSelectedKey(key);
    setAddingLink(false);
    setEditingLinkCode(null);
    setShowOriginalReadback(false);
    if (!key) setFocusMode('all');
    onSelectNodeKey?.(key);
  };

  const filtered = useMemo(() => {
    if (!graph) return { nodes: [], edges: [], matchedKeys: new Set<string>() };
    return filterProjectGraphData(graph, {
      showHierarchy,
      category,
      search,
      selectedKey,
      focusMode,
    });
  }, [graph, showHierarchy, category, search, selectedKey, focusMode]);

  const layout = useMemo(
    () => computeTreeSeededForceLayout(viewMode === 'graph' ? filtered.nodes : [], viewMode === 'graph' ? filtered.edges : []),
    [viewMode, filtered.nodes, filtered.edges],
  );

  const nodePositions = useMemo(() => {
    const map = new Map<string, { x: number; y: number; radius: number }>();
    for (const item of layout.nodes) {
      const override = dragOverrides[item.node.key];
      map.set(item.node.key, {
        x: override ? override.x : item.x,
        y: override ? override.y : item.y,
        radius: item.radius,
      });
    }
    return map;
  }, [layout.nodes, dragOverrides]);

  const activeHighlightKey = hoveredKey && nodePositions.has(hoveredKey) ? hoveredKey : selectedKey && nodePositions.has(selectedKey) ? selectedKey : undefined;
  const highlightSet = useMemo(() => {
    if (!activeHighlightKey) return null;
    return collectNeighborhood(filtered.edges, activeHighlightKey, 1);
  }, [filtered.edges, activeHighlightKey]);

  const selectedConnections = useMemo(() => {
    if (!graph || !selectedNode) return { outgoing: [] as ProjectWikiEdge[], incoming: [] as ProjectWikiEdge[] };
    const outgoing = graph.edges.filter(edge => edge.source === selectedNode.key);
    const incoming = graph.edges.filter(edge => edge.target === selectedNode.key);
    return { outgoing, incoming };
  }, [graph, selectedNode]);

  const linkableTargets = useMemo(() => {
    if (!addingLink || !graph || !selectedNode) return [];
    const needle = targetSearch.trim().toLowerCase();
    return graph.nodes
      .filter(node => node.key !== selectedNode.key && isLinkableEndpointKind(node.kind))
      .filter(node => !needle || node.title.toLowerCase().includes(needle) || node.code.toLowerCase().includes(needle))
      .slice(0, 60);
  }, [addingLink, graph, selectedNode, targetSearch]);

  const invalidateGraph = () => void queryClient.invalidateQueries({ queryKey: projectWikiGraphKey(ownerCode, projectCode) });

  const createLinkMutation = useMutation({
    mutationFn: async () => {
      if (!selectedNode || !isLinkableEndpointKind(selectedNode.kind)) throw new Error(t('请选择有效资料或共享记忆节点。'));
      const target = allNodesByKey.get(targetKey);
      if (!target || !isLinkableEndpointKind(target.kind)) throw new Error(t('请选择有效的关联目标节点。'));
      return createProjectWikiLink(projectCode, {
        sourceKind: selectedNode.kind,
        sourceCode: selectedNode.code,
        targetKind: target.kind,
        targetCode: target.code,
        relationType,
        ...(linkNote.trim() ? { note: linkNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      setAddingLink(false);
      setTargetSearch('');
      setTargetKey('');
      setLinkNote('');
      invalidateGraph();
    },
  });

  const updateLinkMutation = useMutation({
    mutationFn: ({
      linkCode,
      note,
      verifyRevisions,
      expectedSourceRevision,
      expectedTargetRevision,
    }: {
      linkCode: string;
      note?: string | null;
      verifyRevisions?: boolean;
      expectedSourceRevision?: number;
      expectedTargetRevision?: number;
    }) =>
      updateProjectWikiLink(projectCode, linkCode, {
        ...(note !== undefined ? { note } : {}),
        ...(verifyRevisions ? { verifyRevisions: true } : {}),
        ...(expectedSourceRevision !== undefined ? { expectedSourceRevision } : {}),
        ...(expectedTargetRevision !== undefined ? { expectedTargetRevision } : {}),
      }),
    onSuccess: () => {
      setEditingLinkCode(null);
      setEditLinkNote('');
      invalidateGraph();
    },
  });

  // The node key survives revisions. Never show the cached body until this selection is verified.
  const readbackQuery = useQuery({
    queryKey: projectWikiNodeSourceKey(ownerCode, projectCode, selectedKey ?? '', selectedNode),
    queryFn: () => readProjectWikiNodeSource(projectCode, selectedKey ?? ''),
    enabled: Boolean(online && graphQuery.isSuccess
      && selectedNode && !isStructureNodeKind(selectedNode.kind) && showOriginalReadback),
    staleTime: 0,
    retry: false,
  });
  const denied = wikiGraphAccessDenied(graphQuery.error) || wikiGraphAccessDenied(readbackQuery.error);
  useEffect(() => {
    if (denied) onAccessDenied?.();
  }, [denied, onAccessDenied]);
  const offline = !online || graphQuery.isPaused || readbackQuery.isPaused;
  const checking = graphQuery.isFetching || readbackQuery.isFetching || (showOriginalReadback && readbackQuery.isPending);
  const mismatch = selectedNode && readbackQuery.data && !matchesWikiNodeSource(selectedNode, readbackQuery.data);
  const unverified = checking || mismatch || readbackQuery.isError;

  async function refreshGraph() {
    const next = await graphQuery.refetch();
    if (!next.isSuccess || next.data.projectCode !== projectCode || !selectedKey || (!showOriginalReadback && !denied)) return;
    const node = next.data.nodes.find(item => item.key === selectedKey);
    if (!node) return;
    // Only an explicit refresh retries an unchanged source. A newly selected revision will load on its own.
    const queryKey = projectWikiNodeSourceKey(ownerCode, projectCode, node.key, node);
    if (showOriginalReadback) await queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
    else await queryClient.resetQueries({ queryKey, exact: true });
  }

  const deleteLinkMutation = useMutation({
    mutationFn: (linkCode: string) => deleteProjectWikiLink(projectCode, linkCode),
    onSuccess: () => invalidateGraph(),
  });

  function focusOnNode(key: string) {
    selectNode(key);
    const pos = nodePositions.get(key);
    if (pos) {
      const cx = (layout.bounds.minX + layout.bounds.maxX) / 2;
      const cy = (layout.bounds.minY + layout.bounds.maxY) / 2;
      setViewport(current => ({ ...current, x: -(pos.x - cx) * current.scale, y: -(pos.y - cy) * current.scale }));
    }
  }

  function handleCanvasPointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    if ((event.target as Element).closest('[data-wiki-node]')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragState.current = { kind: 'pan', startX: event.clientX, startY: event.clientY, originX: viewport.x, originY: viewport.y };
  }

  function handleNodePointerDown(event: PointerEvent<SVGGElement>, key: string) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const pos = nodePositions.get(key);
    if (!pos) return;
    event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId);
    dragState.current = { kind: 'node', key, startX: event.clientX, startY: event.clientY, nodeX: pos.x, nodeY: pos.y, moved: false };
  }

  function handleCanvasPointerMove(event: PointerEvent<SVGSVGElement>) {
    const state = dragState.current;
    if (!state) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (state.kind === 'pan') {
      setViewport(current => ({ ...current, x: state.originX + dx, y: state.originY + dy }));
    } else {
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) state.moved = true;
      setDragOverrides(current => ({
        ...current,
        [state.key]: { x: state.nodeX + dx / viewport.scale, y: state.nodeY + dy / viewport.scale },
      }));
    }
  }

  function handleCanvasPointerUp() {
    const state = dragState.current;
    dragState.current = null;
    if (state?.kind === 'node' && !state.moved) {
      selectNode(state.key);
    }
  }

  function handleCanvasWheel(event: WheelEvent<SVGSVGElement>) {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 0.9;
    setViewport(current => ({ ...current, scale: Math.max(0.35, Math.min(2.6, current.scale * factor)) }));
  }

  function handleCreateLinkSubmit(event: FormEvent) {
    event.preventDefault();
    if (!targetKey || createLinkMutation.isPending) return;
    createLinkMutation.mutate();
  }

  if (!offline && !denied && graphQuery.isPending) {
    return <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
      {returnAction}
      <p role="status">{t('正在构建项目资料 Wiki 知识图谱…')}</p>
    </div>;
  }
  if (offline || denied || graphQuery.error || !graph) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-white p-6 text-sm text-rose-800">
        {!denied && returnAction}
        <p>{t(offline ? '已离线，恢复连接后请重试。' : '项目资料 Wiki 知识图谱暂时无法读取，请核对当前项目权限后重试。')}</p>
        <button type="button" onClick={() => void refreshGraph()} className="ui-context-action mt-3">{t('重试')}</button>
      </div>
    );
  }

  const rows = viewMode === 'list' && search.trim()
    ? filtered.nodes.filter(node => filtered.matchedKeys.has(node.key))
    : filtered.nodes;
  const viewBoxWidth = Math.max(760, layout.bounds.width);
  const viewBoxHeight = Math.max(520, layout.bounds.height);
  const centerX = (layout.bounds.minX + layout.bounds.maxX) / 2;
  const centerY = (layout.bounds.minY + layout.bounds.maxY) / 2;

  return (
    <section aria-label={t('项目资料 Wiki 知识图谱')} className="space-y-3">
      {missingNode && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
        {returnAction}
        <p className="min-w-0 flex-1">{t(requestedKey === null ? '图谱链接无效，请重新打开原始来源。' : graph.truncated
          ? '当前图谱只显示部分资料，链接指向的条目可能不在范围内。请在项目资料中查找原文。'
          : '未找到链接指向的资料，请确认项目和读取权限。')}</p>
        <button type="button" className="ui-button ui-button-secondary" onClick={() => selectNode(undefined)}>{t('清除定位')}</button>
      </div>}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold text-slate-900">{t('项目资料 Wiki 知识图谱')}</h2>
            <span title={`PG-First · ${t('零向量化开销')}`} className="rounded-md bg-cyan-50 px-2 py-0.5 text-[11px] font-medium text-cyan-800">{t('仅当前项目')}</span>
            {graph.truncated && <span className="rounded-md bg-amber-50 px-2 py-0.5 text-[11px] text-amber-800">{t('部分条目已截断')}</span>}
          </div>
          <p className="text-xs text-slate-500">
            {t('资料 {materials} · 决策/讨论 {decisions} · 经验 {experiences} · 演进摘要 {digests} · 自动双链/证据 {extracted} · 人工连线 {manual}', {
              materials: graph.counts.materials,
              decisions: graph.counts.decisions,
              experiences: graph.counts.experiences,
              digests: graph.counts.digests,
              extracted: graph.counts.extractedEdges,
              manual: graph.counts.manualEdges,
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <GraphViewSwitcher value={viewMode} onChange={setViewMode} />
          <button
            type="button"
            disabled={graphQuery.isFetching}
            onClick={() => void refreshGraph()}
            className="ui-context-action"
          >{t('刷新图谱')}</button>
        </div>
      </div>

      {/* Filter & search controls */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs">
        <label className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <span className="sr-only">{t('搜索图谱节点')}</span>
          <input
            type="search"
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder={t('搜索资料标题、编码或摘要…')}
            className="form-control form-control-compact"
          />
        </label>

        {search.trim() && (
          <span className="text-slate-600">
            {t('匹配 {count} 个节点', { count: filtered.matchedKeys.size })}
            {filtered.matchedKeys.size > 0 && (
              <button
                type="button"
                className="ml-2 font-semibold text-cyan-700 underline underline-offset-2"
                onClick={() => {
                  const first = [...filtered.matchedKeys][0];
                  if (first) focusOnNode(first);
                }}
              >{t('定位首个')}</button>
            )}
          </span>
        )}

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700">
          <input
            type="checkbox"
            className="accent-cyan-700"
            checked={showHierarchy}
            onChange={event => setShowHierarchy(event.target.checked)}
          />
          <span>{t('显示目录与模块')}</span>
        </label>

        <div role="group" aria-label={t('按类型筛选节点')} className="flex flex-wrap gap-1">
          {CATEGORIES.map(item => (
            <button
              key={item.id}
              type="button"
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
              className={`rounded-full px-2.5 py-1 font-medium transition ${category === item.id ? 'bg-cyan-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
            >{t(item.label)}</button>
          ))}
        </div>

        <div role="group" aria-label={t('邻居聚焦范围')} className="ml-auto flex items-center gap-1">
          {([
            ['all', '全局'],
            ['hop1', '1 跳邻居'],
            ['hop2', '2 跳邻居'],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              disabled={mode !== 'all' && !selectedKey}
              aria-pressed={focusMode === mode}
              onClick={() => setFocusMode(mode)}
              className={`rounded-md px-2 py-1 font-medium disabled:opacity-40 ${focusMode === mode ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
            >{t(label)}</button>
          ))}
        </div>
      </div>

      {/* Main workspace: Graph/List + Right Knowledge Card & Backlinks Drawer */}
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        {viewMode === 'graph' ? (
          <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-slate-950/[0.02]">
            {/* Zoom controls */}
            <div className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-lg border border-slate-200 bg-white/95 p-1 text-xs shadow-sm">
              <button
                type="button"
                aria-label={t('缩小图谱')}
                onClick={() => setViewport(v => ({ ...v, scale: Math.max(0.35, v.scale * 0.85) }))}
                className="rounded px-2 py-1 font-bold text-slate-700 hover:bg-slate-100"
              >−</button>
              <span className="min-w-10 text-center tabular-nums text-slate-500">{Math.round(viewport.scale * 100)}%</span>
              <button
                type="button"
                aria-label={t('放大图谱')}
                onClick={() => setViewport(v => ({ ...v, scale: Math.min(2.6, v.scale * 1.18) }))}
                className="rounded px-2 py-1 font-bold text-slate-700 hover:bg-slate-100"
              >+</button>
              <button
                type="button"
                onClick={() => { setViewport({ x: 0, y: 0, scale: 1 }); setDragOverrides({}); }}
                className="rounded px-2 py-1 text-slate-600 hover:bg-slate-100"
              >{t('重置视角')}</button>
            </div>

            {filtered.nodes.length === 0 ? (
              <div className="grid min-h-[480px] place-items-center p-8 text-center text-sm text-slate-500">
                <div>
                  <p className="font-medium text-slate-700">{t('当前筛选条件下暂无可显示的知识图谱节点')}</p>
                  <p className="mt-1 text-xs text-slate-500">{t('添加项目文档、需求、架构、测试资料，或调整上方筛选开关后即可生成关联图谱。')}</p>
                </div>
              </div>
            ) : (
              <svg
                role="group"
                aria-label={t('项目资料 Wiki 关联网络图')}
                viewBox={`${-viewBoxWidth / 2} ${-viewBoxHeight / 2} ${viewBoxWidth} ${viewBoxHeight}`}
                className="h-[540px] w-full cursor-grab select-none active:cursor-grabbing"
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onPointerCancel={() => { dragState.current = null; }}
                onWheel={handleCanvasWheel}
              >
                <defs>
                  <marker id="wiki-arrow-hierarchy" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#cbd5e1" />
                  </marker>
                  <marker id="wiki-arrow-extracted" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#0284c7" />
                  </marker>
                  <marker id="wiki-arrow-manual" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#0f766e" />
                  </marker>
                  <marker id="wiki-arrow-contradict" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#e11d48" />
                  </marker>
                </defs>

                <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.scale}) translate(${-centerX} ${-centerY})`}>
                  {/* Edges */}
                  {filtered.edges.map(edge => {
                    const src = nodePositions.get(edge.source);
                    const dst = nodePositions.get(edge.target);
                    if (!src || !dst) return null;
                    const dx = dst.x - src.x;
                    const dy = dst.y - src.y;
                    const len = Math.sqrt(dx * dx + dy * dy) || 1;
                    const x1 = src.x + (dx / len) * (src.radius + 2);
                    const y1 = src.y + (dy / len) * (src.radius + 2);
                    const x2 = dst.x - (dx / len) * (dst.radius + 4);
                    const y2 = dst.y - (dy / len) * (dst.radius + 4);
                    const style = edgeStroke(edge);
                    const highlighted = !highlightSet || (highlightSet.has(edge.source) && highlightSet.has(edge.target));
                    const directlyConnected = activeHighlightKey && (edge.source === activeHighlightKey || edge.target === activeHighlightKey);
                    const marker = edge.relationType === 'contradicts'
                      ? 'url(#wiki-arrow-contradict)'
                      : edge.origin === 'manual'
                        ? 'url(#wiki-arrow-manual)'
                        : edge.origin === 'extracted'
                          ? 'url(#wiki-arrow-extracted)'
                          : 'url(#wiki-arrow-hierarchy)';
                    return (
                      <g key={edge.id} opacity={highlighted ? (directlyConnected ? 0.95 : 0.72) : 0.14}>
                        <line
                          x1={x1}
                          y1={y1}
                          x2={x2}
                          y2={y2}
                          stroke={style.color}
                          strokeWidth={directlyConnected ? style.width + 0.6 : style.width}
                          strokeDasharray={style.dash}
                          markerEnd={marker}
                        />
                        {directlyConnected && edge.origin !== 'hierarchy' && (
                          <text
                            x={(x1 + x2) / 2}
                            y={(y1 + y2) / 2 - 4}
                            textAnchor="middle"
                            fontSize="9"
                            fontWeight="600"
                            fill={style.color}
                            className="pointer-events-none"
                          >
                            {t(RELATION_LABELS[edge.relationType])}
                          </text>
                        )}
                      </g>
                    );
                  })}

                  {/* Nodes */}
                  {layout.nodes.map(item => {
                    const node = item.node;
                    const pos = nodePositions.get(node.key) ?? item;
                    const meta = NODE_META[node.kind];
                    const isSelected = selectedKey === node.key;
                    const isMatched = filtered.matchedKeys.has(node.key);
                    const isDimmed = Boolean(highlightSet && !highlightSet.has(node.key) && !isMatched);
                    const isConfirmed = node.state === 'confirmed';
                    const isDiscussed = node.state === 'discussed';
                    const isNeedsReview = node.state === 'needs_review';
                    return (
                      <g
                        key={node.key}
                        data-wiki-node={node.key}
                        role="button" tabIndex={0} aria-pressed={isSelected} aria-label={node.title}
                        onKeyDown={event => {
                          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectNode(node.key); }
                        }}
                        transform={`translate(${pos.x} ${pos.y})`}
                        opacity={isDimmed ? 0.2 : 1}
                        className="cursor-pointer"
                        onPointerDown={event => handleNodePointerDown(event, node.key)}
                        onPointerEnter={() => setHoveredKey(node.key)}
                        onPointerLeave={() => setHoveredKey(current => current === node.key ? undefined : current)}
                      >
                        <title>{node.title}</title>
                        {(isSelected || isMatched) && (
                          <circle
                            r={pos.radius + 6}
                            fill="none"
                            stroke={isSelected ? '#0891b2' : '#f59e0b'}
                            strokeWidth="2.5"
                            strokeDasharray={isMatched && !isSelected ? '4 2' : undefined}
                          />
                        )}
                        {isConfirmed && (
                          <circle r={pos.radius + 3} fill="none" stroke="#b45309" strokeWidth="1.5" />
                        )}
                        <circle
                          r={pos.radius}
                          fill={meta.fill}
                          stroke={isNeedsReview ? '#e11d48' : meta.stroke}
                          strokeWidth={isSelected ? 2.5 : 1.6}
                          strokeDasharray={isDiscussed ? '3 2' : undefined}
                        />
                        {(layout.nodes.length <= FULL_LABEL_LIMIT || isSelected || hoveredKey === node.key || (isMatched && filtered.matchedKeys.size < 12) || node.kind === 'project_root') && <text
                          y={pos.radius + 13}
                          textAnchor="middle"
                          fontSize={node.state === 'structure' ? '10.5' : '11'}
                          fontWeight={isSelected || node.kind === 'project_root' ? '700' : '500'}
                          fill="#1e293b"
                          className="pointer-events-none"
                        >
                          {truncateLabel(node.title, node.state === 'structure' ? 14 : 18)}
                        </text>}
                      </g>
                    );
                  })}
                </g>
              </svg>
            )}

            {/* Legend footer */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-3.5 py-2 text-[11px] text-slate-600">
              <div className="flex flex-wrap items-center gap-3">
                {(['material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest'] as const).map(kind => (
                  <span key={kind} className="inline-flex items-center gap-1">
                    <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: NODE_META[kind].fill }} />
                    {t(NODE_META[kind].label)}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3 text-slate-500">
                <span className="inline-flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-slate-300" />{t('树骨架')}</span>
                <span className="inline-flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-sky-600" />{t('正文双链/证据')}</span>
                <span className="inline-flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-teal-700" />{t('人工标注')}</span>
              </div>
            </div>
          </div>
        ) : (
          /* Accessible structured dual-link list view */
          <div className="rounded-xl border border-slate-200 bg-white">
            <ul aria-label={t('图谱节点与双链列表')} className="scroll-region max-h-[min(65vh,44rem)] divide-y divide-slate-100 overflow-y-auto overscroll-contain">
              {rows.map(node => {
                const meta = NODE_META[node.kind];
                const isSelected = selectedKey === node.key;
                return (
                  <li key={node.key}>
                    <button
                      type="button"
                      onClick={() => selectNode(node.key)}
                      aria-pressed={isSelected}
                      className={`flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 ${isSelected ? 'bg-cyan-50/70' : ''}`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${meta.badge}`}>{t(meta.label)}</span>
                          <span className="truncate text-sm font-semibold text-slate-900">{node.title}</span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs leading-5 text-slate-500">{node.summary}</p>
                      </div>
                      <div className="shrink-0 text-right text-[11px] text-slate-500">
                        {node.revision !== undefined && <div>{t('第 {version} 版', { version: node.revision })}</div>}
                        <div>{t('出 {out} · 入 {in}', { out: node.outDegree, in: node.inDegree })}</div>
                      </div>
                    </button>
                  </li>
                );
              })}
              {rows.length === 0 && (
                <li className="p-6 text-center text-sm text-slate-500">{t('当前筛选条件下暂无节点。')}</li>
              )}
            </ul>
          </div>
        )}

        {/* Right-side Wiki Knowledge Card & Backlinks Drawer */}
        <aside ref={detail} tabIndex={-1} aria-label={t('节点知识卡片与双向链接')}
          className={`space-y-3 rounded-xl border border-slate-200 bg-white p-4 ${selectedNode ? 'max-xl:order-first' : 'max-xl:hidden'}`}>
          {!selectedNode ? (
            <div className="space-y-2 py-8 text-center">
              <p className="text-sm font-semibold text-slate-800">{t('选择一项资料查看详情')}</p>
              <p className="text-xs leading-5 text-slate-500">{t('可查看原文、引用了哪些资料，以及谁引用了它。')}</p>
              <p className="pt-2 text-[11px] text-slate-400">{t('资料关联仅表示逻辑引用或证据关系，不代表方案已确认或工作已落实。')}</p>
            </div>
          ) : (
            <>
              {returnAction}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${NODE_META[selectedNode.kind].badge}`}>
                      {t(NODE_META[selectedNode.kind].label)}
                    </span>
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">{t(STATE_LABELS[selectedNode.state])}</span>
                    {selectedNode.revision !== undefined && <span className="text-xs text-slate-500">{t('第 {version} 版', { version: selectedNode.revision })}</span>}
                  </div>
                  <h3 className="break-words text-base font-bold text-slate-900">{selectedNode.title}</h3>
                </div>
                <button type="button" onClick={() => selectNode(undefined)} className="text-xs text-slate-400 hover:text-slate-700">{t('关闭')}</button>
              </div>

              {selectedNode.path && <p className="break-all font-mono text-[11px] text-slate-500">{selectedNode.path}</p>}
              {selectedNode.sourceCitation && !unverified && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs">
                  <span>{t('引用码')}</span>
                  <CopyCode value={selectedNode.sourceCitation} label={t('复制引用码')} />
                </div>
              )}

              {!mismatch && !readbackQuery.error && (
                <p className="whitespace-pre-wrap break-words rounded-lg bg-slate-50/70 p-3 text-xs leading-5 text-slate-700">
                  {selectedNode.summary}
                </p>
              )}

              {selectedNode.keywords && selectedNode.keywords.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {selectedNode.keywords.map(kw => (
                    <span key={kw} className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] text-indigo-700">#{kw}</span>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 border-y border-slate-100 py-2.5">
                {originalSourceHref(projectCode, selectedNode) && (
                  <a href={originalSourceHref(projectCode, selectedNode)} className="ui-button ui-button-secondary ui-button-compact">
                    {t('打开原资料')}
                  </a>
                )}
                {!isStructureNodeKind(selectedNode.kind) && (
                  <button
                    type="button"
                    onClick={() => setShowOriginalReadback(open => !open)}
                    className="ui-button ui-button-secondary ui-button-compact"
                  >{t(showOriginalReadback ? '收起原件内容' : '回读原件内容')}</button>
                )}
                {selectedNode.kind === 'project_experience' && onOpenExperiences && (
                  <button type="button" onClick={onOpenExperiences} className="ui-button ui-button-secondary ui-button-compact">
                    {t('在经验库查看')}
                  </button>
                )}
                {graph.canWrite && isLinkableEndpointKind(selectedNode.kind) && (
                  <button
                    type="button"
                    onClick={() => setAddingLink(open => !open)}
                    className="ui-button ui-button-primary ui-button-compact"
                  >{t(addingLink ? '取消添加关联' : '+ 添加人工关联')}</button>
                )}
              </div>

              {showOriginalReadback && !isStructureNodeKind(selectedNode.kind) && (
                <section aria-label={t('回读原件内容')} className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-xs">
                  {checking ? (
                    <p role="status" className="text-slate-500">{t('正在按当前权限回读原件…')}</p>
                  ) : mismatch || readbackQuery.error || !readbackQuery.data ? (
                    <div role="alert" className="space-y-2 text-amber-900">
                      <p>{t(mismatch && !readbackQuery.error ? '原件与图谱记录不一致，请重新同步后再引用。' : '该原件当前不可读取或已失效，请刷新图谱。')}</p>
                      <button type="button" onClick={() => void refreshGraph()} className="ui-context-action">
                        {t('重新同步图谱和原件')}
                      </button>
                    </div>
                  ) : (
                    <>
                      <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-5 text-slate-800">
                        {readbackQuery.data.body}
                      </pre>
                      {readbackQuery.data.truncated && (
                        <p className="text-[11px] text-amber-800">{t('原件正文过长，仅展示前 8,000 字。')}</p>
                      )}
                      {readbackQuery.data.citations && readbackQuery.data.citations.length > 0 && (
                        <div className="space-y-1 border-t border-slate-200 pt-2">
                          <p className="font-semibold text-slate-700">{t('引用的项目来源')}</p>
                          <div className="flex flex-wrap gap-1.5">
                            {readbackQuery.data.citations.map(code => {
                              const match = graph.nodes.find(n => n.sourceCitation === code || n.code === code);
                              return match ? (
                                <button
                                  key={code}
                                  type="button"
                                  onClick={() => focusOnNode(match.key)}
                                  className="rounded bg-white px-2 py-0.5 font-mono text-[11px] text-cyan-800 ring-1 ring-slate-200 hover:bg-cyan-50"
                                >{match.title}</button>
                              ) : (
                                <code key={code} className="rounded bg-white px-1.5 py-0.5 text-[11px] text-slate-600 ring-1 ring-slate-200">{code}</code>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      {readbackQuery.data.evidence && readbackQuery.data.evidence.length > 0 && (
                        <div className="space-y-1 border-t border-slate-200 pt-2">
                          <p className="font-semibold text-slate-700">{t('实测证据记录')}</p>
                          <ul className="space-y-1">
                            {readbackQuery.data.evidence.map((ev, idx) => (
                              <li key={`${ev.source}-${idx}`} className="rounded bg-white p-2 text-[11px] ring-1 ring-slate-200">
                                <span className="font-mono text-slate-500">{ev.source}</span> · <span>{t(experienceEvidenceLabel(ev))}</span>
                                {ev.quote && <p className="mt-1 text-slate-700">{ev.quote}</p>}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  )}
                </section>
              )}

              {/* Manual link editor form */}
              {addingLink && graph.canWrite && isLinkableEndpointKind(selectedNode.kind) && (
                <form onSubmit={handleCreateLinkSubmit} aria-label={t('添加人工关联边')} className="space-y-2.5 rounded-xl border border-cyan-200 bg-cyan-50/40 p-3 text-xs">
                  <p className="font-semibold text-slate-800">{t('建立从当前节点出发的逻辑关联（升版不断链）')}</p>
                  <label className="block space-y-1">
                    <span className="text-slate-600">{t('关系类型')}</span>
                    <select
                      value={relationType}
                      onChange={event => setRelationType(event.target.value as ManualWikiLinkRelationType)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    >
                      {MANUAL_RELATIONS.map(rel => (
                        <option key={rel} value={rel}>{t(RELATION_LABELS[rel])}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">{t('筛选目标节点')}</span>
                    <input
                      type="search"
                      value={targetSearch}
                      onChange={event => setTargetSearch(event.target.value)}
                      placeholder={t('输入目标标题或编码过滤…')}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">{t('选择目标资料或记忆')}</span>
                    <select
                      required
                      value={targetKey}
                      onChange={event => setTargetKey(event.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    >
                      <option value="">{t('请选择目标节点')}</option>
                      {linkableTargets.map(target => (
                        <option key={target.key} value={target.key}>
                          [{t(NODE_META[target.kind].label)}] {target.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-600">{t('关联说明或章节备注（可选）')}</span>
                    <textarea
                      rows={2}
                      maxLength={500}
                      value={linkNote}
                      onChange={event => setLinkNote(event.target.value)}
                      placeholder={t('例如：退款超时规则依赖第 3 节支付状态机定义')}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </label>
                  {createLinkMutation.error && (
                    <p role="alert" className="text-rose-700">{createLinkMutation.error instanceof Error ? createLinkMutation.error.message : t('保存关联失败，请重试。')}</p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setAddingLink(false)} className="ui-button ui-button-secondary ui-button-compact">{t('取消')}</button>
                    <button type="submit" disabled={!targetKey || createLinkMutation.isPending} className="ui-button ui-button-primary ui-button-compact">
                      {t(createLinkMutation.isPending ? '保存中…' : '确认关联')}
                    </button>
                  </div>
                </form>
              )}

              {/* Outgoing Links */}
              <EdgeListSection
                title={t('正向引用 ({count})', { count: selectedConnections.outgoing.length })}
                emptyText={t('暂无正向引用。')}
                edges={selectedConnections.outgoing}
                direction="out"
                allNodesByKey={allNodesByKey}
                canWrite={graph.canWrite}
                onSelectNode={focusOnNode}
                editingLinkCode={editingLinkCode}
                editLinkNote={editLinkNote}
                onStartEdit={(code, note) => { setEditingLinkCode(code); setEditLinkNote(note ?? ''); }}
                onChangeEditNote={setEditLinkNote}
                onCancelEdit={() => setEditingLinkCode(null)}
                onSaveEdit={code => updateLinkMutation.mutate({ linkCode: code, note: editLinkNote.trim() || null })}
                onVerifyDrift={edge => {
                  if (!edge.linkCode) return;
                  updateLinkMutation.mutate({
                    linkCode: edge.linkCode,
                    verifyRevisions: true,
                    ...(edge.sourceCurrentRevision !== undefined ? { expectedSourceRevision: edge.sourceCurrentRevision } : {}),
                    ...(edge.targetCurrentRevision !== undefined ? { expectedTargetRevision: edge.targetCurrentRevision } : {}),
                  });
                }}
                onDeleteLink={code => deleteLinkMutation.mutate(code)}
                busy={updateLinkMutation.isPending || deleteLinkMutation.isPending}
              />

              {/* Incoming Backlinks */}
              <EdgeListSection
                title={t('反向链接 ({count})', { count: selectedConnections.incoming.length })}
                emptyText={t('暂无其他资料或记忆引用本节点。')}
                edges={selectedConnections.incoming}
                direction="in"
                allNodesByKey={allNodesByKey}
                canWrite={graph.canWrite}
                onSelectNode={focusOnNode}
                editingLinkCode={editingLinkCode}
                editLinkNote={editLinkNote}
                onStartEdit={(code, note) => { setEditingLinkCode(code); setEditLinkNote(note ?? ''); }}
                onChangeEditNote={setEditLinkNote}
                onCancelEdit={() => setEditingLinkCode(null)}
                onSaveEdit={code => updateLinkMutation.mutate({ linkCode: code, note: editLinkNote.trim() || null })}
                onVerifyDrift={edge => {
                  if (!edge.linkCode) return;
                  updateLinkMutation.mutate({
                    linkCode: edge.linkCode,
                    verifyRevisions: true,
                    ...(edge.sourceCurrentRevision !== undefined ? { expectedSourceRevision: edge.sourceCurrentRevision } : {}),
                    ...(edge.targetCurrentRevision !== undefined ? { expectedTargetRevision: edge.targetCurrentRevision } : {}),
                  });
                }}
                onDeleteLink={code => deleteLinkMutation.mutate(code)}
                busy={updateLinkMutation.isPending || deleteLinkMutation.isPending}
              />

              <p className="text-[11px] leading-4 text-slate-400">
                {t('资料记载与关联边不代表方案已确认或已实施；已落实事实须核对原始任务、测试与发布证据。')}
              </p>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

function EdgeListSection({
  title,
  emptyText,
  edges,
  direction,
  allNodesByKey,
  canWrite,
  onSelectNode,
  editingLinkCode,
  editLinkNote,
  onStartEdit,
  onChangeEditNote,
  onCancelEdit,
  onSaveEdit,
  onVerifyDrift,
  onDeleteLink,
  busy,
}: {
  title: string;
  emptyText: string;
  edges: ProjectWikiEdge[];
  direction: 'out' | 'in';
  allNodesByKey: Map<string, ProjectWikiNode>;
  canWrite: boolean;
  onSelectNode: (key: string) => void;
  editingLinkCode: string | null;
  editLinkNote: string;
  onStartEdit: (code: string, note?: string) => void;
  onChangeEditNote: (note: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (code: string) => void;
  onVerifyDrift: (edge: ProjectWikiEdge) => void;
  onDeleteLink: (code: string) => void;
  busy: boolean;
}) {
  const sorted = useMemo(() => {
    const rank = { manual: 0, extracted: 1, hierarchy: 2 } as const;
    return [...edges].sort((a, b) => rank[a.origin] - rank[b.origin]);
  }, [edges]);

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-bold text-slate-700">{title}</h4>
      {sorted.length === 0 ? (
        <p className="text-xs text-slate-400">{emptyText}</p>
      ) : (
        <ul className="max-h-60 space-y-2 overflow-y-auto pr-0.5">
          {sorted.map(edge => {
            const peerKey = direction === 'out' ? edge.target : edge.source;
            const peer = allNodesByKey.get(peerKey);
            if (!peer) return null;
            const hasDrift = Boolean(edge.sourceRevisionDrift || edge.targetRevisionDrift);
            const manualLinkCode = edge.origin === 'manual' ? edge.linkCode : undefined;
            const isEditing = Boolean(manualLinkCode && editingLinkCode === manualLinkCode);
            return (
              <li key={edge.id} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectNode(peer.key)}
                    className="min-w-0 text-left font-semibold text-cyan-800 hover:underline"
                  >
                    {peer.title}
                  </button>
                  <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200">
                    {t(RELATION_LABELS[edge.relationType])}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
                  <span>{t(ORIGIN_LABELS[edge.origin])}</span>
                  <span>·</span>
                  <span>{t(NODE_META[peer.kind].label)}</span>
                  {edge.line !== undefined && <span>· L{edge.line}</span>}
                  {edge.anchor && <span>· #{edge.anchor}</span>}
                </div>
                {edge.excerpt && (
                  <p className="mt-1.5 border-l-2 border-slate-200 pl-2 text-[11px] text-slate-600">{edge.excerpt}</p>
                )}
                {edge.references && edge.references.length > 1 && (
                  <details className="mt-1.5 text-[11px] text-slate-600">
                    <summary className="cursor-pointer font-medium text-slate-700">
                      {t('多处引用明细 ({count})', { count: edge.references.length })}
                    </summary>
                    <ul className="mt-1 space-y-1 pl-2">
                      {edge.references.map((ref, idx) => (
                        <li key={`${edge.id}:ref:${idx}`} className="border-l-2 border-slate-200 pl-2">
                          <span>
                            {ref.line !== undefined ? `L${ref.line}` : ''}
                            {ref.anchor ? ` #${ref.anchor}` : ''}
                            {ref.targetObservedRevision !== undefined ? ` (r${ref.targetObservedRevision})` : ''}
                          </span>
                          {ref.excerpt && <p className="text-slate-500">{ref.excerpt}</p>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {edge.note && !isEditing && (
                  <p className="mt-1.5 text-[11px] text-slate-700">{edge.note}</p>
                )}
                {hasDrift && (
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-900">
                    <span>
                      {t('关联对象已升版')}
                      {edge.targetRevisionDrift && edge.targetObservedRevision && edge.targetCurrentRevision
                        ? ` (r${edge.targetObservedRevision} → r${edge.targetCurrentRevision})`
                        : edge.sourceRevisionDrift && edge.sourceObservedRevision && edge.sourceCurrentRevision
                          ? ` (r${edge.sourceObservedRevision} → r${edge.sourceCurrentRevision})`
                          : ''}
                    </span>
                    {canWrite && manualLinkCode && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onVerifyDrift(edge)}
                        className="font-semibold underline"
                      >{t('确认已核对')}</button>
                    )}
                  </div>
                )}
                {canWrite && manualLinkCode && (
                  isEditing ? (
                    <div className="mt-2 space-y-1.5">
                      <input
                        value={editLinkNote}
                        maxLength={500}
                        onChange={event => onChangeEditNote(event.target.value)}
                        placeholder={t('更新关联备注…')}
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button type="button" onClick={onCancelEdit} className="text-slate-500 hover:text-slate-800">{t('取消')}</button>
                        <button type="button" disabled={busy} onClick={() => onSaveEdit(manualLinkCode)} className="font-semibold text-cyan-700">{t('保存')}</button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-1.5 flex justify-end gap-2 text-[11px]">
                      <button type="button" disabled={busy} onClick={() => onStartEdit(manualLinkCode, edge.note)} className="text-slate-500 hover:text-slate-800">{t('编辑备注')}</button>
                      <button type="button" disabled={busy} onClick={() => onDeleteLink(manualLinkCode)} className="text-rose-600 hover:text-rose-800">{t('移除')}</button>
                    </div>
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
