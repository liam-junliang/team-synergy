import { useProjectAccess } from './useProjectAccess';
import { EmptyHint, ErrorMessage, Field, WorkbenchError, WorkbenchLoading } from './WorkspaceFeedback';
import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { projectReadErrors, ProjectSyncBoundary, refreshFeaturePlan } from './taskRefresh';
import { useEffect, useMemo, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import {
  createFeature,
  createProjectModule,
  listFeatures,
  reorderFeatures,
  reorderProjectModules,
  updateFeature,
  updateProjectModule,
  type CreateFeatureInput,
  type CreateProjectModuleInput,
  type Feature,
  type ProjectModule,
  type UpdateFeatureInput,
  type UpdateProjectModuleInput,
} from './api';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import { projectModulesQuery } from './projectModulesQuery';
import { moveItemByCode, moveItemByOffset } from './projectManagement';
import { requirementWorkspacePath, taskBoardPath } from './workspaceRouting';

type ModuleDialogState = { mode: 'create' } | { mode: 'edit'; module: ProjectModule };
type FeatureDialogState = { mode: 'create'; moduleCode?: string | null } | { mode: 'edit'; feature: Feature };

type StructureNotice = Parameters<typeof t> | { feature: Feature } | { module: ProjectModule };

function featureRequirementsPath(projectCode: string, featureCode: string) {
  return requirementWorkspacePath(projectCode, { tab: 'checklist' }) + '&' + new URLSearchParams({ feature: featureCode });
}

// Legacy modules derived by listProjectModules use their name as the key.
function featureModuleKey(feature: Feature) {
  return feature.module_code ?? feature.module_name ?? '';
}

const FEATURE_STATUS_OPTIONS = [
  { value: 'active', get label() { return t("进行中"); } },
  { value: 'delivered', get label() { return t("已交付"); } },
] as const;

export function initializeModuleSelection(selection: string | null | undefined, modules: ProjectModule[]): string | null {
  if (selection !== undefined) return selection;
  return modules[0]?.code ?? null;
}

export function orderedStructureItems<T extends { code: string; order: number }>(previous: T[], codes: string[]): T[] {
  if (codes.length !== previous.length || new Set(codes).size !== codes.length) return previous;
  const byCode = new Map(previous.map(item => [item.code, item]));
  const reordered: T[] = [];
  for (const code of codes) {
    const item = byCode.get(code);
    if (!item) return previous;
    reordered.push({ ...item, order: reordered.length });
  }
  return reordered;
}

export function ProjectStructureWorkbench({ projectCode }: { projectCode: string }) {
  useLocale();
  const queryClient = useQueryClient();
  const { canManage, canWrite, keepManageDraft } = useProjectAccess(projectCode);
  const { projectName, moduleName } = useProjectDisplayNames();
  const [search, setSearch] = useState('');
  const [selectedModuleCode, setSelectedModuleCode] = useState<string | null | undefined>(undefined);
  const [moduleDialog, setModuleDialog] = useState<ModuleDialogState | null>(null);
  const [featureDialog, setFeatureDialog] = useState<FeatureDialogState | null>(null);
  const [notice, setNotice] = useState<StructureNotice | null>(null);
  const [draggingModuleCode, setDraggingModuleCode] = useState<string | null>(null);
  const [moduleDropTargetCode, setModuleDropTargetCode] = useState<string | null>(null);
  const [draggingFeatureCode, setDraggingFeatureCode] = useState<string | null>(null);
  const [featureDropTargetCode, setFeatureDropTargetCode] = useState<string | null>(null);

  const modulesQuery = useQuery(projectModulesQuery(projectCode));
  const featuresQuery = useQuery({
    queryKey: ['features', projectCode],
    queryFn: () => listFeatures(projectCode),
    enabled: Boolean(projectCode),
  });
  const modules = useMemo(() => modulesQuery.data ?? [], [modulesQuery.data]);
  const features = useMemo(() => featuresQuery.data ?? [], [featuresQuery.data]);
  const moduleMap = useMemo(() => new Map(modules.map((item) => [item.code, item])), [modules]);

  useEffect(() => {
    setSelectedModuleCode(undefined);
  }, [projectCode]);

  useEffect(() => {
    if (modulesQuery.isLoading || selectedModuleCode !== undefined) return;
    setSelectedModuleCode(initializeModuleSelection(selectedModuleCode, modules));
  }, [modules, modulesQuery.isLoading, selectedModuleCode]);

  const filteredFeatures = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return features.filter((feature) => {
      const matchesModule = !selectedModuleCode || featureModuleKey(feature) === selectedModuleCode;
      const matchesSearch = !needle || [
        feature.code,
        feature.title,
        feature.goal ?? '',
        feature.module_code ?? '',
        moduleMap.get(featureModuleKey(feature))?.name ?? feature.module_name ?? '',
      ].join(' ').toLocaleLowerCase().includes(needle);
      return matchesModule && matchesSearch;
    });
  }, [features, moduleMap, search, selectedModuleCode]);

  const featureSortingEnabled = canManage && search.trim().length === 0 && filteredFeatures.length > 1;
  const moduleFeatureCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const feature of features) {
      if (feature.status === 'archived') continue;
      const key = featureModuleKey(feature);
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [features]);

  const createModuleMutation = useMutation({
    mutationFn: (input: CreateProjectModuleInput) => createProjectModule(projectCode, input),
    onSuccess: (module) => {
      setSelectedModuleCode(module.code);
      setModuleDialog(null);
      setNotice({ module });
      void queryClient.invalidateQueries({ queryKey: ['project-modules', projectCode] });
    },
  });
  const updateModuleMutation = useMutation({
    mutationFn: ({ moduleCode, input }: { moduleCode: string; input: UpdateProjectModuleInput }) => updateProjectModule(projectCode, moduleCode, input),
    onSuccess: (module, { input }) => {
      setModuleDialog(null);
      if (input.status) {
        setNotice(module.status === 'archived' ? ['模块「{name}」已归档', { name: module.name }] : ['模块「{name}」已恢复', { name: module.name }]);
      } else {
        setSelectedModuleCode(module.code);
        setNotice(["模块「{p0}」已更新", { p0: module.name }]);
      }
      if (input.name !== undefined) void queryClient.invalidateQueries({ queryKey: ['features', projectCode] });
      void queryClient.invalidateQueries({ queryKey: ['project-modules', projectCode] });
    },
  });
  const createFeatureMutation = useMutation({
    mutationFn: (input: CreateFeatureInput) => createFeature(input),
    onSuccess: (feature) => {
      setFeatureDialog(null);
      setSearch('');
      setSelectedModuleCode(feature.module_code ?? null);
      setNotice({ feature });
      queryClient.setQueryData<Feature[]>(['features', projectCode], (previous = []) => [
        ...previous.filter(item => item.code !== feature.code), feature,
      ]);
      void refreshFeaturePlan(queryClient, projectCode);
      void queryClient.invalidateQueries({ queryKey: ['project-modules', projectCode] });
    },
  });
  const updateFeatureMutation = useMutation({
    mutationFn: ({ featureCode, input }: { featureCode: string; input: UpdateFeatureInput }) => updateFeature(featureCode, input, projectCode),
    onSuccess: (feature) => {
      setFeatureDialog(null);
      setNotice(["功能「{p0}」已更新", { p0: feature.title }]);
      void refreshFeaturePlan(queryClient, projectCode);
      void queryClient.invalidateQueries({ queryKey: ['project-modules', projectCode] });
    },
  });
  const reorderModulesMutation = useMutation({
    mutationFn: (moduleCodes: string[]) => reorderProjectModules(projectCode, moduleCodes),
    onMutate: async (moduleCodes) => {
      const queryKey = ['project-modules', projectCode] as const;
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ProjectModule[]>(queryKey) ?? [];
      queryClient.setQueryData(queryKey, orderedStructureItems(previous, moduleCodes));
      return { previous };
    },
    onError: (_error, _moduleCodes, context) => {
      if (context?.previous) queryClient.setQueryData(['project-modules', projectCode], context.previous);
    },
    onSuccess: () => setNotice(["模块顺序已保存"]),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['project-modules', projectCode] }),
  });
  const reorderFeaturesMutation = useMutation({
    mutationFn: (featureCodes: string[]) => reorderFeatures(projectCode, featureCodes),
    onMutate: async (featureCodes) => {
      const queryKey = ['features', projectCode] as const;
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Feature[]>(queryKey) ?? [];
      queryClient.setQueryData(queryKey, orderedStructureItems(previous, featureCodes));
      return { previous };
    },
    onError: (_error, _featureCodes, context) => {
      if (context?.previous) queryClient.setQueryData(['features', projectCode], context.previous);
    },
    onSuccess: () => setNotice(["功能顺序已保存"]),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['features', projectCode] }),
  });
  const moduleMutation = moduleDialog?.mode === 'edit' ? updateModuleMutation : createModuleMutation;
  const featureMutation = featureDialog?.mode === 'edit' ? updateFeatureMutation : createFeatureMutation;

  function openCreateModule() {
    if (!canManage) return;
    createModuleMutation.reset();
    setModuleDialog({ mode: 'create' });
  }

  function openEditModule(module: ProjectModule) {
    if (!canManage) return;
    updateModuleMutation.reset();
    setModuleDialog({ mode: 'edit', module });
  }

  function openCreateFeature(moduleCode?: string | null) {
    if (!canManage) return;
    createFeatureMutation.reset();
    const selected = moduleCode ?? selectedModuleCode;
    setFeatureDialog({ mode: 'create', moduleCode: selected && moduleMap.get(selected)?.status !== 'archived' ? selected : null });
  }

  function openEditFeature(feature: Feature) {
    if (!canManage) return;
    updateFeatureMutation.reset();
    setFeatureDialog({ mode: 'edit', feature });
  }

  function commitModuleOrder(nextModules: ProjectModule[]) {
    if (!canManage) return;
    if (reorderModulesMutation.isPending || nextModules.every((module, index) => module.code === modules[index]?.code)) return;
    reorderModulesMutation.mutate(nextModules.map((module) => module.code));
  }

  function commitFeatureOrder(nextVisibleFeatures: Feature[]) {
    if (!canManage) return;
    if (reorderFeaturesMutation.isPending || nextVisibleFeatures.every((feature, index) => feature.code === filteredFeatures[index]?.code)) return;
    const visibleCodes = new Set(nextVisibleFeatures.map((feature) => feature.code));
    let visibleIndex = 0;
    const nextFeatures = features.map((feature) => visibleCodes.has(feature.code) ? (nextVisibleFeatures[visibleIndex++] ?? feature) : feature);
    reorderFeaturesMutation.mutate(nextFeatures.map((feature) => feature.code));
  }

  function dropModule(event: ReactDragEvent, targetCode: string) {
    event.preventDefault();
    if (draggingModuleCode) commitModuleOrder(moveItemByCode(modules, draggingModuleCode, targetCode));
    setDraggingModuleCode(null);
    setModuleDropTargetCode(null);
  }

  function dropFeature(event: ReactDragEvent, targetCode: string) {
    event.preventDefault();
    if (draggingFeatureCode) commitFeatureOrder(moveItemByCode(filteredFeatures, draggingFeatureCode, targetCode));
    setDraggingFeatureCode(null);
    setFeatureDropTargetCode(null);
  }

  function moveModuleWithKeyboard(event: ReactKeyboardEvent, moduleCode: string) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    commitModuleOrder(moveItemByOffset(modules, moduleCode, event.key === 'ArrowUp' ? -1 : 1));
  }

  function moveFeatureWithKeyboard(event: ReactKeyboardEvent, featureCode: string) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    commitFeatureOrder(moveItemByOffset(filteredFeatures, featureCode, event.key === 'ArrowUp' ? -1 : 1));
  }

  if (!projectCode) return <WorkbenchError error={t("缺少项目编码")} />;
  if (modulesQuery.isLoading || featuresQuery.isLoading) return <WorkbenchLoading label={t("正在加载功能模块…")} />;
  const { failed, retry } = projectReadErrors([modulesQuery, featuresQuery]);
  if (failed) return <WorkbenchError error={failed.error} retry={failed.refetch} />;

  return (
    <ProjectSyncBoundary retry={retry}>
    <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-5 lg:p-7">
      <section className="mx-auto max-w-[1600px]">
        <header className="mb-5">
          <h1 className="ui-page-title">{projectName || t("项目")} {t("· 功能模块")}</h1>
          <p className="ui-page-description">{t("用模块归类项目功能，方便按业务领域查找。")}</p>
        </header>

        {notice && <NoticeBar notice={notice} onClose={() => setNotice(null)}>
          {canManage && 'module' in notice &&
            <button type="button" className="ui-button ui-button-primary" onClick={() => openCreateFeature(notice.module.code)}>{t("为此模块添加功能")}</button>}
          {canWrite && 'feature' in notice && notice.feature.project_code === projectCode && notice.feature.status !== 'archived' && <>
            <a className="ui-button ui-button-primary" href={featureRequirementsPath(projectCode, notice.feature.code)}>{t("为此功能录入需求")}</a>
            <a className="ui-next-action" href={taskBoardPath(projectCode, 'all', { create: 'task' })}>{t("另建临时任务")}</a>
          </>}
        </NoticeBar>}

        <section className="mb-4 grid grid-cols-3 gap-px overflow-hidden rounded-2xl border border-slate-200 bg-slate-200 shadow-sm">
          <SummaryCell label={t("模块总数")} value={modules.length} />
          <SummaryCell label={t("功能总数")} value={features.length} />
          <SummaryCell label={t("未归属功能")} value={features.filter(feature => !feature.module_code && !feature.module_name).length} tone="text-amber-700" />
        </section>

        <section className="grid gap-5 xl:grid-cols-[320px_minmax(0,1fr)]">
          <aside className="space-y-4">
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-200 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">{t("模块列表")}</h2>
                    <p className="mt-0.5 text-[11px] text-slate-400">{t("选择模块查看所属功能")}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" onClick={() => setSelectedModuleCode(null)} aria-pressed={selectedModuleCode === null} className={`ui-context-action ${selectedModuleCode === null ? 'ui-context-action-selected' : ''}`}><StructureModulesIcon />{t("全部")}</button>
                    {canManage && <button type="button" onClick={openCreateModule} className="ui-button ui-button-secondary ui-button-compact"><StructurePlusIcon />{t("新增模块")}</button>}
                  </div>
                </div>
              </div>
              <div className="space-y-2 p-3">
                {modules.map((module) => (
                  <article
                    key={module.code}
                    onDragEnter={() => setModuleDropTargetCode(module.code)}
                    onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
                    onDrop={(event) => dropModule(event, module.code)}
                    className={`group/module relative rounded-xl border transition ${selectedModuleCode === module.code ? 'border-cyan-300 bg-cyan-50/60' : 'border-slate-200 bg-white hover:bg-slate-50'} ${draggingModuleCode === module.code ? 'opacity-45' : ''} ${draggingModuleCode && moduleDropTargetCode === module.code ? 'ring-2 ring-cyan-300 ring-offset-1' : ''}`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedModuleCode(module.code)}
                      aria-pressed={selectedModuleCode === module.code}
                      aria-label={t("筛选模块：{p0}", { p0: module.name })}
                      className="block w-full rounded-xl p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-500"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="truncate text-sm font-semibold text-slate-900">{module.name}</h3>
                          <code className="mt-1 block break-all text-[11px] text-slate-400">{module.code}</code>
                        </div>
                        <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                          {moduleFeatureCounts.get(module.code) ?? 0}
                        </span>
                      </div>
                      {module.summary && <p className="mt-2 line-clamp-3 text-xs leading-5 text-slate-500">{module.summary}</p>}
                      <div className="mt-3 pr-24">
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${module.status === 'archived' ? 'bg-slate-100 text-slate-500' : 'bg-emerald-100 text-emerald-700'}`}>{module.status === 'archived' ? t("已归档") : t("启用中")}</span>
                      </div>
                    </button>
                    <div className="absolute bottom-3 right-3 flex items-center gap-1">
                      {canManage && <button type="button" draggable={modules.length > 1 && !reorderModulesMutation.isPending} disabled={modules.length < 2 || reorderModulesMutation.isPending} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', module.code); setDraggingModuleCode(module.code); }} onDragEnd={() => { setDraggingModuleCode(null); setModuleDropTargetCode(null); }} onKeyDown={(event) => moveModuleWithKeyboard(event, module.code)} aria-label={t("调整模块顺序：{p0}", { p0: module.name })} title={modules.length > 1 ? t("拖动排序；聚焦后按上下方向键移动") : t("当前只有一个模块")} className="grid h-7 w-7 cursor-grab place-items-center rounded-md text-slate-300 opacity-0 transition hover:bg-white hover:text-slate-600 hover:shadow-sm focus:cursor-grabbing focus:bg-white focus:text-cyan-700 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-cyan-400 group-hover/module:opacity-100 disabled:cursor-default disabled:opacity-0"><StructureDragHandleIcon /></button>}
                      {canManage && <button type="button" onClick={() => openEditModule(module)} aria-label={t("编辑模块：{p0}", { p0: module.name })} title={t("编辑模块")} className="ui-context-action"><StructureEditIcon />{t("编辑")}</button>}
                    </div>
                  </article>
                ))}
                {modules.length === 0 && <EmptyHint title={t("还没有模块")} description={t(canManage ? "可以先新建功能，稍后再用模块分类。" : "模块由项目负责人或管理员维护。")} />}
              </div>
              {reorderModulesMutation.error && <p role="alert" className="border-t border-red-100 bg-red-50 px-4 py-2 text-xs text-red-700">{t("模块排序保存失败：")}{reorderModulesMutation.error.message}</p>}
            </div>
          </aside>

          <section className="min-w-0 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div className="min-w-0">
                <h2 className="text-sm font-bold text-slate-900">{t("功能列表")}</h2>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {features.length > 0 && <input value={search} onChange={event => setSearch(event.target.value)} aria-label={t("搜索功能")}
                  placeholder={t("搜索功能、模块")} className="form-control form-control-compact w-full sm:!w-56" />}
                {canManage && <button type="button" onClick={() => openCreateFeature(selectedModuleCode)}
                  className="ui-button ui-button-primary"><StructurePlusIcon />{t("新增功能")}</button>}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="block w-full border-collapse text-left text-sm md:table">
                <thead className="hidden bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500 md:table-header-group">
                  <tr>
                    <th className="w-12 px-3 py-3"><span className="sr-only">{t("排序")}</span></th>
                    <th className="px-5 py-3">{t("功能")}</th>
                    <th className="px-4 py-3">{t("模块")}</th>
                    <th className="px-4 py-3">{t("状态")}</th>
                    <th className="px-5 py-3 text-right">{t("操作")}</th>
                  </tr>
                </thead>
                <tbody className="block divide-y divide-slate-100 md:table-row-group">
                  {filteredFeatures.map((feature) => {
                    const moduleLabel = moduleMap.get(featureModuleKey(feature))?.name ?? feature.module_name ?? (moduleName(feature.module_code) || feature.module_code || t("未归属模块"));
                    return (
                      <tr
                        key={feature.code}
                        onDragEnter={() => setFeatureDropTargetCode(feature.code)}
                        onDragOver={(event) => { if (featureSortingEnabled) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } }}
                        onDrop={(event) => dropFeature(event, feature.code)}
                        className={`group/feature grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-3 align-top transition hover:bg-slate-50/70 md:table-row md:p-0 ${draggingFeatureCode === feature.code ? 'opacity-45' : ''} ${draggingFeatureCode && featureDropTargetCode === feature.code ? 'bg-cyan-50 ring-2 ring-inset ring-cyan-300' : ''}`}
                      >
                        <td className="col-start-2 row-start-1 justify-self-end align-middle md:px-3 md:py-4">
                          {canManage && <button type="button" draggable={featureSortingEnabled && !reorderFeaturesMutation.isPending} disabled={!featureSortingEnabled || reorderFeaturesMutation.isPending} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', feature.code); setDraggingFeatureCode(feature.code); }} onDragEnd={() => { setDraggingFeatureCode(null); setFeatureDropTargetCode(null); }} onKeyDown={(event) => moveFeatureWithKeyboard(event, feature.code)} aria-label={t("调整功能顺序：{p0}", { p0: feature.title })} title={search.trim() ? t("清除搜索后可调整顺序") : featureSortingEnabled ? t("拖动排序；聚焦后按上下方向键移动") : t("当前列表不足两项")} className="mx-auto grid h-7 w-7 cursor-grab place-items-center rounded-md text-slate-300 opacity-50 transition hover:bg-white hover:text-slate-600 hover:shadow-sm focus:cursor-grabbing focus:text-cyan-700 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-cyan-400 group-hover/feature:opacity-100 disabled:cursor-default disabled:opacity-20"><StructureDragHandleIcon /></button>}
                        </td>
                        <td className="col-start-1 row-start-1 min-w-0 break-words md:px-5 md:py-4">
                          <div className="font-semibold text-slate-900">{feature.title}</div>
                          <code className="mt-1 block break-all text-[11px] text-slate-500">{feature.code}</code>
                          {feature.goal && <p className="mt-2 line-clamp-2 max-w-2xl text-xs leading-5 text-slate-500">{feature.goal}</p>}
                        </td>
                        <td className="col-start-1 row-start-2 min-w-0 break-words md:px-4 md:py-4">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-slate-700">{moduleLabel}</div>
                            <code className="mt-1 hidden break-all text-[11px] text-slate-500 md:block">{feature.module_code ?? '—'}</code>
                          </div>
                        </td>
                        <td className="col-start-2 row-start-2 justify-self-end md:px-4 md:py-4">
                          <span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${feature.status === 'delivered' ? 'bg-emerald-100 text-emerald-700' : feature.status === 'archived' ? 'bg-slate-100 text-slate-500' : 'bg-cyan-100 text-cyan-700'}`}>
                            {feature.status === 'archived' ? t("已归档") : FEATURE_STATUS_OPTIONS.find((option) => option.value === feature.status)?.label ?? feature.status}
                          </span>
                        </td>
                        <td className="col-span-2 text-right md:px-5 md:py-4">
                          <div className="flex flex-wrap items-center justify-start gap-3 md:justify-end">
                            {canWrite && feature.project_code === projectCode && feature.status !== 'archived' &&
                              <a className="ui-next-action" href={featureRequirementsPath(projectCode, feature.code)}
                                aria-label={t("为「{title}」录入需求", { title: feature.title })}>{t("录入需求")}</a>}
                            {canManage && <button type="button" onClick={() => openEditFeature(feature)} aria-label={t("编辑功能：{p0}", { p0: feature.title })}
                              title={t("编辑功能")} className="ui-context-action"><StructureEditIcon />{t("编辑")}</button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {reorderFeaturesMutation.error && <p role="alert" className="border-t border-red-100 bg-red-50 px-5 py-2 text-xs text-red-700">{t("功能排序保存失败：")}{reorderFeaturesMutation.error.message}</p>}

            {filteredFeatures.length === 0 && (
              <div className="px-6 py-20 text-center text-sm text-slate-400">
                <p className="font-medium text-slate-700">{features.length === 0 ? t("当前项目还没有功能。") : t("没有匹配的功能。")}</p>
                {features.length === 0 && <p className="ui-help mt-2">{t(canManage
                  ? "添加功能后，就能关联需求或创建任务。"
                  : "功能由项目负责人或管理员创建。")}</p>}
              </div>
            )}
          </section>
        </section>
      </section>

      {keepManageDraft && moduleDialog && (
        <ModuleDialog
          key={moduleDialog.mode === 'edit' ? moduleDialog.module.code : 'module-create'}
          state={moduleDialog}
          activeFeatureCount={moduleDialog.mode === 'edit' ? moduleFeatureCounts.get(moduleDialog.module.code) ?? 0 : 0}
          pending={moduleMutation.isPending}
          error={moduleMutation.error}
          onClose={() => setModuleDialog(null)}
          onLifecycleChange={() => {
            if (moduleDialog.mode === 'edit') updateModuleMutation.mutate({ moduleCode: moduleDialog.module.code, input: { status: moduleDialog.module.status === 'archived' ? 'active' : 'archived' } });
          }}
          onCreate={createModuleMutation.mutate}
          onUpdate={updateModuleMutation.mutate}
        />
      )}

      {keepManageDraft && featureDialog && (
        <FeatureDialog
          key={featureDialog.mode === 'edit' ? featureDialog.feature.code : `feature-create-${featureDialog.moduleCode ?? 'all'}`}
          state={featureDialog}
          projectCode={projectCode}
          modules={modules}
          pending={featureMutation.isPending}
          error={featureMutation.error}
          onClose={() => setFeatureDialog(null)}
          onLifecycleChange={() => {
            if (featureDialog.mode === 'edit') updateFeatureMutation.mutate({ featureCode: featureDialog.feature.code, input: { status: featureDialog.feature.status === 'archived' ? 'active' : 'archived' } });
          }}
          onCreate={createFeatureMutation.mutate}
          onUpdate={updateFeatureMutation.mutate}
        />
      )}
    </main>
    </ProjectSyncBoundary>
  );
}

function ModuleDialog({ state, activeFeatureCount, pending, error, onClose, onCreate, onUpdate, onLifecycleChange }: {
  state: ModuleDialogState;
  activeFeatureCount: number;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onCreate: (input: CreateProjectModuleInput) => void;
  onUpdate: (update: { moduleCode: string; input: UpdateProjectModuleInput }) => void;
  onLifecycleChange: () => void;
}) {
  useLocale();
  const initial = state.mode === 'edit' ? state.module : null;
  const [base] = useState(() => ({ name: initial?.name.trim() ?? '', summary: initial?.summary?.trim() ?? '' }));
  const [name, setName] = useState(base.name);
  const [summary, setSummary] = useState(base.summary);
  const changes: UpdateProjectModuleInput = {};
  if (name.trim() !== base.name) changes.name = name.trim();
  if (summary.trim() !== base.summary) changes.summary = summary.trim();
  const dirty = Object.keys(changes).length > 0;
  const submitDisabled = !name.trim() || !dirty;

  function submit() {
    if (submitDisabled) return;
    if (initial) onUpdate({ moduleCode: initial.code, input: changes });
    else onCreate({ name: name.trim(), summary: summary.trim() || undefined });
  }

  return (
    <WorkspaceFormDialog
      title={state.mode === 'create' ? t("新建模块") : t("编辑模块")} size="wide"
      description={t("用模块归类项目功能，方便按业务领域查找。")}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={state.mode === 'create' ? t("创建模块") : t("保存模块")} submitDisabled={submitDisabled}
      leading={state.mode === 'edit' ? (
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onLifecycleChange}
            disabled={pending || dirty || (state.module.status !== 'archived' && activeFeatureCount > 0)}
            className={`ui-button ${state.module.status === 'archived' ? 'ui-button-secondary' : 'ui-button-danger'}`}
          >
            {state.module.status === 'archived' ? <StructureRestoreIcon /> : <StructureArchiveIcon />}
            {state.module.status === 'archived' ? t("恢复模块") : t("归档模块")}
          </button>
          {state.module.status !== 'archived' && activeFeatureCount > 0 && <span className="truncate text-xs text-slate-500">{t("仍有 {count} 个未归档功能", { count: activeFeatureCount })}</span>}
        </div>
      ) : undefined}
    >
      <div className="space-y-5">
        <Field label={t("模块名称")}><input autoFocus required value={name} onChange={(event) => setName(event.target.value)} className="form-control" /></Field>
        <Field label={t("模块摘要")}><textarea rows={4} value={summary} onChange={(event) => setSummary(event.target.value)} className="form-control resize-y leading-6" /></Field>
        {state.mode === 'edit' && dirty && <p className="ui-help">{t("请先保存或放弃修改，再归档或恢复。")}</p>}
        {error && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function FeatureDialog({ state, projectCode, modules, pending, error, onClose, onCreate, onUpdate, onLifecycleChange }: {
  state: FeatureDialogState;
  projectCode: string;
  modules: ProjectModule[];
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onCreate: (input: CreateFeatureInput) => void;
  onUpdate: (update: { featureCode: string; input: UpdateFeatureInput }) => void;
  onLifecycleChange: () => void;
}) {
  useLocale();
  const moduleLookup = useMemo(() => new Map(modules.map((item) => [item.code, item])), [modules]);
  const initial = state.mode === 'edit' ? state.feature : null;
  const [base] = useState(() => ({
    title: initial?.title.trim() ?? '',
    goal: initial?.goal?.trim() ?? '',
    status: initial?.status ?? 'active',
    moduleCode: state.mode === 'edit' ? featureModuleKey(state.feature) : state.moduleCode ?? '',
  }));
  const [title, setTitle] = useState(base.title);
  const [goal, setGoal] = useState(base.goal);
  const [status, setStatus] = useState(base.status);
  const [moduleCode, setModuleCode] = useState(base.moduleCode);
  const selectedModule = moduleLookup.get(moduleCode) ?? null;
  const changes: UpdateFeatureInput = {};
  if (title.trim() !== base.title) changes.title = title.trim();
  if (goal.trim() !== base.goal) changes.goal = goal.trim() || null;
  if (status !== base.status) changes.status = status;
  if (moduleCode !== base.moduleCode) changes.module_code = moduleCode || null;
  const dirty = Object.keys(changes).length > 0;
  const unavailable = Boolean(moduleCode) && (!initial || moduleCode !== base.moduleCode)
    && (!selectedModule || selectedModule.status === 'archived');
  const submitDisabled = !title.trim() || !dirty || unavailable;

  function submit() {
    if (submitDisabled) return;
    if (initial) onUpdate({ featureCode: initial.code, input: changes });
    else onCreate({
      project_code: projectCode,
      title: title.trim(),
      goal: goal.trim() || undefined,
      status,
      module_code: selectedModule?.code ?? null,
      module_name: selectedModule?.name ?? null,
    });
  }

  return (
    <WorkspaceFormDialog
      title={state.mode === 'create' ? t("新建功能") : t("编辑功能")} size="wide"
      description={t("功能用于关联需求和任务。模块可以稍后再选。")}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={state.mode === 'create' ? t("创建功能") : t("保存功能")} submitDisabled={submitDisabled}
      leading={state.mode === 'edit' ? (
        <button type="button" onClick={onLifecycleChange} disabled={pending || dirty} className={`ui-button ${state.feature.status === 'archived' ? 'ui-button-secondary' : 'ui-button-danger'}`}>
          {state.feature.status === 'archived' ? <StructureRestoreIcon /> : <StructureArchiveIcon />}
          {state.feature.status === 'archived' ? t("恢复功能") : t("归档功能")}
        </button>
      ) : undefined}
    >
      <div className="space-y-5">
        <Field label={t("功能名称")}><input autoFocus required value={title} onChange={(event) => setTitle(event.target.value)} className="form-control" /></Field>
        <Field label={t("目标 / 说明")}><textarea rows={4} value={goal} onChange={(event) => setGoal(event.target.value)} className="form-control resize-y leading-6" /></Field>
        <Field label={t("所属模块")}><select value={moduleCode} onChange={(event) => setModuleCode(event.target.value)} className="form-control">
          <option value="">{t("暂不归属")}</option>
          {moduleCode && !selectedModule && <option value={moduleCode} disabled>{moduleCode}</option>}
          {modules.map(module => <option key={module.code} value={module.code} disabled={module.status === 'archived' && module.code !== initial?.module_code}>
            {module.name} · {module.code}{module.status === 'archived' && ' · ' + t('已归档')}
          </option>)}
        </select></Field>
        {selectedModule && <p className="rounded-lg bg-cyan-50 px-3 py-2 text-xs text-cyan-800">{t("当前模块：")}<strong>{selectedModule.name}</strong> · {selectedModule.code}</p>}
        {status !== 'archived' && <Field label={t("交付状态")}><select value={status} onChange={(event) => setStatus(event.target.value)} className="form-control">{FEATURE_STATUS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>}
        {state.mode === 'edit' && dirty && <p className="ui-help">{t("请先保存或放弃修改，再归档或恢复。")}</p>}
        {error && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function StructurePlusIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function StructureModulesIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0" stroke="currentColor" strokeWidth="1.6"><rect x="3.5" y="4" width="5" height="5" rx="1" /><rect x="11.5" y="4" width="5" height="5" rx="1" /><rect x="3.5" y="12" width="5" height="4" rx="1" /><rect x="11.5" y="12" width="5" height="4" rx="1" /></svg>;
}

function StructureEditIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 16h3l8.5-8.5a2.1 2.1 0 0 0-3-3L4 13v3Z" /><path d="m11.5 5.5 3 3" /></svg>;
}

function StructureDragHandleIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5 shrink-0"><circle cx="7" cy="5" r="1.2" /><circle cx="13" cy="5" r="1.2" /><circle cx="7" cy="10" r="1.2" /><circle cx="13" cy="10" r="1.2" /><circle cx="7" cy="15" r="1.2" /><circle cx="13" cy="15" r="1.2" /></svg>;
}

function StructureArchiveIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5h12v9H4z" /><path d="M3 3.5h14v3H3zM8 10h4" /></svg>;
}

function StructureRestoreIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5.2 7.2A6 6 0 1 1 4 11" /><path d="M5.2 3.8v3.4H1.8" /></svg>;
}

function SummaryCell({ label, value, tone = 'text-slate-900' }: { label: string; value: number; tone?: string }) {
  const locale = useLocale();
  return <div className="flex flex-col justify-between bg-white px-3 py-3 sm:px-5 sm:py-4">
    <div className="text-[11px] font-bold text-slate-500 sm:uppercase sm:tracking-wider">{label}</div>
    <div className={`mt-1 text-lg font-bold ${tone}`}>{value.toLocaleString(locale)}</div>
  </div>;
}

function NoticeBar({ notice, onClose, children }: { notice: StructureNotice; onClose: () => void; children: ReactNode }) {
  const message = 'feature' in notice ? t("功能「{p0}」已保存", { p0: notice.feature.title })
    : 'module' in notice ? t("模块「{p0}」已保存", { p0: notice.module.name }) : t(...notice);
  return <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
    <span className="min-w-0 basis-full break-words sm:flex-1">{message}</span>
    {children}
    <button type="button" onClick={onClose} className="ui-button ui-button-secondary ui-button-compact">{t("关闭")}</button>
  </div>;
}
