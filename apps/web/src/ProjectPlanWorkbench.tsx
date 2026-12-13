import { useProjectAccess } from './useProjectAccess';
import { projectHomeWorkspacePath, projectWorkspacePath, taskBoardPath } from './workspaceRouting';
import { EmptyHint, ErrorMessage, Field, WorkbenchError, WorkbenchLoading } from './WorkspaceFeedback';
import { useLocale } from './useLocale';
import { t, translate, formatDate, formatNumber, getLocale, type Locale } from './i18n.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { projectReadErrors, ProjectSyncBoundary, refreshFeaturePlan } from './taskRefresh';
import { Gantt, Willow, type IColumnConfig, type ITask } from '@svar-ui/react-gantt';
import { useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { DialogLayer } from './DialogLayer';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import '@svar-ui/react-gantt/all.css';
import {
  createProjectMilestone,
  createProjectPhase,
  listFeatures,
  listProjectMilestones,
  listProjectPhases,
  updateFeature,
  updateProjectMilestone,
  updateProjectPhase,
  type CreateProjectMilestoneInput,
  type CreateProjectPhaseInput,
  type Feature,
  type ProjectMilestone,
  type ProjectPhase,
  type UpdateProjectMilestoneInput,
  type UpdateProjectPhaseInput,
  type UpdateFeatureInput,
} from './api';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import {
  deriveTimelineRange,
  formatTimelineSpan,
} from './projectPlanTimeline';
import { buildPlanGanttTasks, decodeGanttDomTaskId, parseGanttTaskId, type PlanGanttTask } from './projectPlanGantt';
import './project-plan-gantt.css';

type PhaseDialogState = { mode: 'create'; continueToMilestone: boolean } | { mode: 'edit'; phase: ProjectPhase };
type MilestoneDialogState = { mode: 'create'; phaseCode?: string | null } | { mode: 'edit'; milestone: ProjectMilestone };
type AssignmentDialogState = { feature: Feature; suggestedMilestone?: string };

const PHASE_STATUS_OPTIONS = [
  { value: 'planned', get label() { return t("规划中"); } },
  { value: 'active', get label() { return t("进行中"); } },
  { value: 'completed', get label() { return t("已完成"); } },
  { value: 'archived', get label() { return t("已归档"); } },
] as const;

const MILESTONE_STATUS_OPTIONS = [
  { value: 'planned', get label() { return t("规划中"); } },
  { value: 'active', get label() { return t("进行中"); } },
  { value: 'at_risk', get label() { return t("有风险"); } },
  { value: 'completed', get label() { return t("已完成"); } },
  { value: 'cancelled', get label() { return t("已取消"); } },
] as const;

type TimelineScale = 'day' | 'week' | 'month';

export function milestoneBacklog(milestone: ProjectMilestone | undefined, unplanned: Feature[]) {
  if (!milestone?.start_at || !milestone.target_at || milestone.start_at > milestone.target_at ||
    milestone.status === 'cancelled' || milestone.status === 'completed') return [];
  return unplanned.filter(feature => feature.project_code === milestone.project_code &&
    (!feature.milestone_code || feature.milestone_code === milestone.code));
}

export function ProjectPlanWorkbench({ projectCode }: { projectCode: string }) {
  const locale = useLocale();
  const queryClient = useQueryClient();
  const { canManage, keepManageDraft } = useProjectAccess(projectCode);
  const { projectName } = useProjectDisplayNames();
  const [search, setSearch] = useState('');
  const [selectedPhaseCode, setSelectedPhaseCode] = useState<string | null>(null);
  const [timelineScale, setTimelineScale] = useState<TimelineScale>('week');
  const [listView, setListView] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 767px)').matches));
  const [backlog, setBacklog] = useState<'all' | 'saved' | null>(null);
  const [backlogSearch, setBacklogSearch] = useState('');
  const [phaseDialog, setPhaseDialog] = useState<PhaseDialogState | null>(null);
  const [milestoneDialog, setMilestoneDialog] = useState<MilestoneDialogState | null>(null);
  const [assignmentDialog, setAssignmentDialog] = useState<AssignmentDialogState | null>(null);
  const [notice, setNotice] = useState<{ message: Parameters<typeof t>; feature?: string; milestone?: string } | null>(null);

  const phasesQuery = useQuery({
    queryKey: ['project-phases', projectCode],
    queryFn: () => listProjectPhases(projectCode),
    enabled: Boolean(projectCode),
  });
  const milestonesQuery = useQuery({
    queryKey: ['project-milestones', projectCode],
    queryFn: () => listProjectMilestones(projectCode),
    enabled: Boolean(projectCode),
  });
  const featuresQuery = useQuery({
    queryKey: ['features', projectCode],
    queryFn: () => listFeatures(projectCode),
    enabled: Boolean(projectCode),
  });

  const phases = useMemo(() => phasesQuery.data ?? [], [phasesQuery.data]);
  const milestones = useMemo(() => milestonesQuery.data ?? [], [milestonesQuery.data]);
  const features = useMemo(() => (featuresQuery.data ?? []).filter(feature => feature.status !== 'archived'), [featuresQuery.data]);
  const phaseMap = useMemo(() => new Map(phases.map((phase) => [phase.code, phase])), [phases]);
  const milestoneMap = useMemo(() => new Map(milestones.map((milestone) => [milestone.code, milestone])), [milestones]);
  const timeline = useMemo(() => deriveTimelineRange(phases, milestones, undefined, locale), [phases, milestones, locale]);
  const unplannedFeatures = useMemo(() => features.filter((feature) => (
    !feature.milestone_code
    || !milestoneMap.has(feature.milestone_code)
    || !feature.start_at
    || !feature.end_at
  )), [features, milestoneMap]);
  const savedMilestone = canManage && notice?.milestone ? milestoneMap.get(notice.milestone) : undefined;
  const readyForScheduling = useMemo(() => milestoneBacklog(savedMilestone, unplannedFeatures), [savedMilestone, unplannedFeatures]);
  const backlogFeatures = backlog === 'saved' ? readyForScheduling : unplannedFeatures;
  const filteredUnplannedFeatures = useMemo(() => {
    const needle = backlogSearch.trim().toLocaleLowerCase();
    if (!needle) return backlogFeatures;
    return backlogFeatures.filter((feature) => [feature.title, feature.goal ?? '', feature.code, feature.module_name ?? '', feature.module_code ?? ''].join(' ').toLocaleLowerCase().includes(needle));
  }, [backlogSearch, backlogFeatures]);
  const ganttTasks = useMemo(() => buildPlanGanttTasks(phases, milestones, features, {
    phaseCode: selectedPhaseCode,
    search,
    locale,
  }), [features, milestones, phases, search, selectedPhaseCode, locale]);
  const plannedFeatureCount = features.length - unplannedFeatures.length;
  const firstPlan = !phases.length && !milestones.length;
  const needsDates = milestones.find(item => item.status !== 'cancelled' && item.status !== 'completed' && (!item.start_at || !item.target_at));
  const hasInferredDates = ganttTasks.some(item => item.derivedSchedule);
  const scales = useMemo(() => ganttScales(timelineScale, timeline.start, locale), [timeline.start, timelineScale, locale]);
  const spansYears = timeline.start.getFullYear() !== timeline.end.getFullYear();
  const columns = useMemo<IColumnConfig[]>(() => [
    { id: 'text', header: translate(locale, '计划结构'), flexgrow: 1 },
    { id: 'scheduleLabel', header: translate(locale, '排期'), width: spansYears ? 198 : 132, align: 'center' },
    { id: 'statusLabel', header: translate(locale, '状态'), width: 82, align: 'center' },
  ], [locale, spansYears]);
  const createPhaseMutation = useMutation({
    mutationFn: (input: CreateProjectPhaseInput) => createProjectPhase(projectCode, input),
    onSuccess: (phase) => {
      queryClient.setQueryData<ProjectPhase[]>(['project-phases', projectCode], current =>
        [...(current ?? []).filter(item => item.code !== phase.code), phase]);
      if (phaseDialog?.mode === 'create' && phaseDialog.continueToMilestone) openCreateMilestone(phase.code);
      setPhaseDialog(null);
      clearFilters();
      setNotice({ message: ["阶段「{p0}」已保存", { p0: phase.name }] });
      void queryClient.invalidateQueries({ queryKey: ['project-phases', projectCode] });
    },
  });
  const updatePhaseMutation = useMutation({
    mutationFn: ({ phaseCode, input }: { phaseCode: string; input: UpdateProjectPhaseInput }) => updateProjectPhase(projectCode, phaseCode, input),
    onSuccess: (phase) => {
      setPhaseDialog(null);
      setNotice({ message: ["阶段「{p0}」已更新", { p0: phase.name }] });
      void queryClient.invalidateQueries({ queryKey: ['project-phases', projectCode] });
    },
  });
  const createMilestoneMutation = useMutation({
    mutationFn: (input: CreateProjectMilestoneInput) => createProjectMilestone(projectCode, input),
    onSuccess: (milestone) => {
      setMilestoneDialog(null);
      clearFilters();
      setNotice({ milestone: milestone.code, message: ["里程碑「{p0}」已保存", { p0: milestone.name }] });
      void queryClient.invalidateQueries({ queryKey: ['project-milestones', projectCode] });
    },
  });
  const updateMilestoneMutation = useMutation({
    mutationFn: ({ milestoneCode, input }: { milestoneCode: string; input: UpdateProjectMilestoneInput }) => updateProjectMilestone(projectCode, milestoneCode, input),
    onSuccess: (milestone) => {
      setMilestoneDialog(null);
      setNotice({ milestone: milestone.code, message: ["里程碑「{p0}」已更新", { p0: milestone.name }] });
      void queryClient.invalidateQueries({ queryKey: ['project-milestones', projectCode] });
    },
  });
  const assignFeatureMutation = useMutation({
    mutationFn: ({ feature, input }: { feature: Feature; input: UpdateFeatureInput }) => updateFeature(feature.code, input, projectCode),
    onSuccess: (feature) => {
      setAssignmentDialog(null);
      setNotice({
        message: [feature.start_at && feature.end_at ? '已更新功能「{p0}」的排期' : feature.milestone_code ? '「{p0}」已关联里程碑，日期待安排。' : '「{p0}」已移回待规划列表。', { p0: feature.title }],
        feature: feature.code,
      });
      void refreshFeaturePlan(queryClient, projectCode);
    },
  });
  const phaseMutation = phaseDialog?.mode === 'edit' ? updatePhaseMutation : createPhaseMutation;
  const milestoneMutation = milestoneDialog?.mode === 'edit' ? updateMilestoneMutation : createMilestoneMutation;

  function openBacklog(scope: 'all' | 'saved') {
    setBacklogSearch('');
    setBacklog(scope);
  }

  function clearFilters() {
    setSearch('');
    setSelectedPhaseCode(null);
  }

  function openCreatePhase(continueToMilestone = false) {
    if (!canManage) return;
    createPhaseMutation.reset();
    setPhaseDialog({ mode: 'create', continueToMilestone });
  }

  function openEditPhase(phase: ProjectPhase) {
    if (!canManage) return;
    updatePhaseMutation.reset();
    setPhaseDialog({ mode: 'edit', phase });
  }

  function openCreateMilestone(phaseCode?: string | null) {
    if (!canManage) return;
    createMilestoneMutation.reset();
    setMilestoneDialog({ mode: 'create', phaseCode: phaseCode ?? selectedPhaseCode ?? null });
  }

  function openEditMilestone(milestone: ProjectMilestone) {
    if (!canManage) return;
    updateMilestoneMutation.reset();
    setMilestoneDialog({ mode: 'edit', milestone });
  }

  function handleGanttDoubleClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!canManage) return;
    if (!(event.target instanceof Element) || event.target.closest('[data-action]')) return;
    const row = event.target.closest<HTMLElement>('[data-task-id], [data-id]');
    editPlanItem(decodeGanttDomTaskId(row?.dataset.taskId ?? row?.dataset.id));
  }

  function editPlanItem(id: string | null) {
    if (!canManage) return;
    const item = parseGanttTaskId(id);
    if (item?.kind === 'phase') {
      const phase = phaseMap.get(item.code);
      if (phase) openEditPhase(phase);
    } else if (item?.kind === 'milestone') {
      const milestone = milestoneMap.get(item.code);
      if (milestone) openEditMilestone(milestone);
    } else if (item?.kind === 'feature') {
      const feature = features.find(value => value.code === item.code);
      if (feature) {
        assignFeatureMutation.reset();
        setAssignmentDialog({ feature });
      }
    }
  }

  if (!projectCode) return <WorkbenchError error={t("缺少项目编码")} />;
  if (phasesQuery.isLoading || milestonesQuery.isLoading || featuresQuery.isLoading) return <WorkbenchLoading label={t("正在加载计划…")} />;
  const { failed, retry } = projectReadErrors([phasesQuery, milestonesQuery, featuresQuery]);
  if (failed) return <WorkbenchError error={failed.error} retry={failed.refetch} />;

  return (
    <ProjectSyncBoundary retry={retry}>
    <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-4 lg:p-6">
      <section className="mx-auto max-w-[1840px]">
        <header className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="ui-page-title">{projectName || t("项目")} {t("· 计划")}</h1>
            <p className="ui-page-description">{t("查看阶段、里程碑和功能的交付计划。")}</p>
          </div>
          {!firstPlan && <div className="flex flex-wrap items-center gap-1.5">
            <div className="mr-1 hidden h-8 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-[12px] font-medium leading-4 text-slate-500 shadow-sm lg:flex">
              <Metric value={phases.length} label={t("阶段数")} />
              <span className="h-4 w-px bg-slate-200" />
              <Metric value={milestones.length} label={t("里程碑数")} />
              <span className="h-4 w-px bg-slate-200" />
              <Metric value={plannedFeatureCount} label={t("已规划")} />
            </div>
            {canManage && <button type="button" onClick={() => openCreatePhase()} className="ui-button ui-button-secondary"><PlusIcon />{t("新建阶段")}</button>}
            {canManage && phases.length > 0 && <button type="button" onClick={() => openCreateMilestone(selectedPhaseCode ?? (phases.length === 1 && phases[0]?.status !== 'archived' ? phases[0]?.code : null))} className="ui-button ui-button-primary"><PlusIcon />{t("新建里程碑")}</button>}
          </div>}
        </header>

        {notice && <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <span className="min-w-0 break-words">{t(...notice.message)}</span>
          {notice.feature && <a className="ui-next-action" href={taskBoardPath(projectCode, 'all', undefined, notice.feature)}>{t('查看功能任务')}</a>}
          {readyForScheduling.length > 0 && <button type="button" className="ui-next-action" onClick={() => openBacklog('saved')}>{t('安排功能排期')}</button>}
          <button type="button" onClick={() => setNotice(null)} className="ml-auto text-xs font-bold">{t('关闭')}</button>
        </div>}

        {firstPlan ? (
          <PlanStart projectCode={projectCode} features={unplannedFeatures} onPhase={canManage ? () => openCreatePhase(true) : undefined} />
        ) : (
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" aria-label={t("项目路线图")}>
          {canManage && (milestones.length === 0 || needsDates || !features.length) && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-100 bg-cyan-50 px-4 py-3 text-sm text-cyan-950">
              {!milestones.length ? <span>{t('为阶段添加里程碑，确定下次交付目标。')}</span>
                : needsDates ? <>
                  <span className="min-w-0 flex-1 break-words">{t('补齐「{name}」的起止日期，就能为功能排期。', { name: needsDates.name })}</span>
                  <button type="button" className="ui-button ui-button-secondary" onClick={() => openEditMilestone(needsDates)}>{t('设置里程碑日期')}</button>
                </> : <>
                  <span>{t('在功能模块中添加功能后，就能在这里安排交付日期。')}</span>
                  <a className="ui-next-action" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t('前往功能模块')}</a>
                </>}
            </div>
          )}
          <div className="border-b border-slate-200 bg-white px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-slate-950 text-white" aria-hidden="true">
                  <RoadmapIcon />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-slate-950">{t("交付路线图")}</h2>
                  {!listView && <p className="text-xs text-slate-500">
                    {formatTimelineSpan(timeline.startKey, timeline.endKey)} · {formatNumber(timeline.dayCount)} {t("天")} {hasInferredDates && t('· 空白阶段日期按里程碑推算')}
                  </p>}
                </div>
              </div>

              <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 xl:flex-1 xl:justify-end">
                <label className="relative min-w-0 basis-full sm:max-w-sm sm:flex-1 lg:flex-none">
                  <span className="sr-only">{t("搜索计划项")}</span>
                  <SearchIcon />
                  <input value={search} onChange={(event) => setSearch(event.target.value)} aria-label={t("搜索计划项")} placeholder={t("搜索阶段、里程碑或功能")} className="form-control form-control-compact !pl-9 lg:!w-72" />
                </label>
                {phases.length > 0 && <select value={selectedPhaseCode ?? ''} onChange={(event) => setSelectedPhaseCode(event.target.value || null)} aria-label={t("筛选阶段")} className="form-control form-control-compact !w-auto min-w-[132px] max-w-full">
                  <option value="">{t("全部阶段")}</option>
                  {phases.map((phase) => <option key={phase.code} value={phase.code}>{phase.name}</option>)}
                </select>}
                <div className="ui-segmented" role="group" aria-label={t('路线图视图')}>
                  <button type="button" className="ui-segmented-item" aria-pressed={!listView} onClick={() => setListView(false)}>{t('时间轴')}</button>
                  <button type="button" className="ui-segmented-item" aria-pressed={listView} onClick={() => setListView(true)}>{t('列表')}</button>
                </div>
                {!listView && <ScaleSwitcher value={timelineScale} onChange={setTimelineScale} />}
                <button type="button" onClick={() => openBacklog('all')} className={`ui-button ${unplannedFeatures.length > 0 ? 'ui-button-warning' : 'ui-button-secondary'}`}> {t("待规划")} <span className="grid h-4 min-w-4 place-items-center rounded-full bg-white px-1 text-[10px] font-medium shadow-sm">{unplannedFeatures.length}</span>
                </button>
              </div>
            </div>
          </div>

          {!ganttTasks.length ? (
            <div className="grid justify-items-center gap-3 p-8">
              <EmptyHint title={t('没有匹配的计划项')} description={t('调整搜索或阶段筛选后再试。')} />
              <button type="button" className="ui-button ui-button-secondary" onClick={clearFilters}>{t('清除筛选')}</button>
            </div>
          ) : listView ? (
            <PlanList projectCode={projectCode} rows={ganttTasks} onEdit={canManage ? editPlanItem : undefined} />
          ) : <>
            <div className="acp-plan-gantt h-[clamp(520px,68vh,780px)] min-h-[520px]" data-scale={timelineScale} onDoubleClickCapture={handleGanttDoubleClick}>
              <Willow fonts={false}>
                <Gantt
                  tasks={ganttTasks}
                  taskTypes={PLAN_TASK_TYPES}
                  taskTemplate={PlanTaskBar}
                  columns={columns}
                  scales={scales}
                  start={timeline.start}
                  end={timeline.end}
                  autoScale={false}
                  cellWidth={timelineScale === 'day' ? 38 : timelineScale === 'week' ? 72 : 116}
                  cellHeight={48}
                  scaleHeight={34}
                  gridWidth={560}
                  readonly
                  unscheduledTasks
                  cellBorders="full"
                  highlightTime={highlightTimelineCell}
                />
              </Willow>
            </div>

            <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/70 px-4 py-2.5 text-[11px] text-slate-500">
              <div className="flex flex-wrap items-center gap-4">
                <Legend color="bg-cyan-600" label={t("阶段")} />
                <Legend color="bg-indigo-600" label={t("里程碑")} />
                <Legend color="bg-slate-500" label={t("功能")} />
              </div>
              {canManage && <span>{t("双击阶段、里程碑或功能行可编辑。排期条只读。")}</span>}
            </footer>
          </>}
        </section>
        )}
      </section>

      {backlog && (
        <UnplannedFeatureDrawer
          canManage={canManage && milestones.length > 0}
          milestoneName={backlog === 'saved' ? savedMilestone?.name : undefined}
          features={filteredUnplannedFeatures}
          total={backlogFeatures.length}
          search={backlogSearch}
          onSearch={setBacklogSearch}
          onClose={() => setBacklog(null)}
          onAssign={(feature) => {
            setBacklog(null);
            assignFeatureMutation.reset();
            setAssignmentDialog({ feature, suggestedMilestone: backlog === 'saved' ? savedMilestone?.code : undefined });
          }}
        />
      )}

      {keepManageDraft && phaseDialog && (
        <PhaseDialog
          key={phaseDialog.mode === 'edit' ? phaseDialog.phase.code : 'phase-create'}
          state={phaseDialog}
          pending={phaseMutation.isPending}
          error={phaseMutation.error}
          onClose={() => setPhaseDialog(null)}
          onSubmit={createPhaseMutation.mutate}
          onUpdate={updatePhaseMutation.mutate}
        />
      )}
      {keepManageDraft && milestoneDialog && (
        <MilestoneDialog
          key={milestoneDialog.mode === 'edit' ? milestoneDialog.milestone.code : 'milestone-create'}
          state={milestoneDialog}
          phases={phases}
          pending={milestoneMutation.isPending}
          error={milestoneMutation.error}
          onClose={() => setMilestoneDialog(null)}
          onSubmit={createMilestoneMutation.mutate}
          onUpdate={updateMilestoneMutation.mutate}
        />
      )}
      {keepManageDraft && assignmentDialog && (
        <AssignmentDialog
          key={assignmentDialog.feature.code}
          feature={assignmentDialog.feature}
          suggestedMilestone={assignmentDialog.suggestedMilestone}
          milestones={milestones}
          phase={assignmentDialog.feature.milestone_code ? phaseMap.get(milestoneMap.get(assignmentDialog.feature.milestone_code)?.phase_code ?? '') ?? null : selectedPhaseCode ? phaseMap.get(selectedPhaseCode) ?? null : null}
          pending={assignFeatureMutation.isPending}
          error={assignFeatureMutation.error as Error | null}
          onClose={() => setAssignmentDialog(null)}
          onSubmit={(input) => assignFeatureMutation.mutate({ feature: assignmentDialog.feature, input })}
        />
      )}
    </main>
    </ProjectSyncBoundary>
  );
}

function PlanStart({ projectCode, features, onPhase }: {
  projectCode: string;
  features: Feature[];
  onPhase?: () => void;
}) {
  return (
    <section className="grid gap-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7 lg:grid-cols-[1.4fr_1fr] lg:gap-10">
      <div className="min-w-0 self-center">
        <div className="mb-4 grid h-10 w-10 place-items-center rounded-xl bg-cyan-50 text-cyan-800" aria-hidden="true"><RoadmapIcon /></div>
        <h2 className="text-lg font-semibold text-slate-950">{t('还没有交付计划')}</h2>
        <p className="mt-2 max-w-xl text-pretty text-sm leading-6 text-slate-600">{onPhase
          ? t('先创建一个阶段，再为它添加里程碑。填好里程碑的起止日期，就能为功能排期。')
          : t('负责人或管理员设置里程碑后，你就能在这里查看交付日期和功能排期。')}</p>
        <div className="mt-5 flex flex-wrap gap-2">
          {onPhase
            ? <button type="button" onClick={onPhase} className="ui-button ui-button-primary"><PlusIcon />{t('新建阶段')}</button>
            : <a href={projectWorkspacePath(projectCode, 'board')} className="ui-button ui-button-secondary">{t('打开任务看板')}</a>}
        </div>
      </div>
      <aside className="min-w-0 self-stretch rounded-xl bg-slate-50 p-4 sm:p-5">
        <h3 className="text-sm font-semibold text-slate-800">{t('待规划功能')} · {formatNumber(features.length)}</h3>
        {features.length ? <ul className="my-2 divide-y divide-slate-200 text-sm text-slate-700">
          {features.slice(0, 3).map(feature => <li key={feature.code} className="break-words py-2">{feature.title}</li>)}
        </ul> : <p className="my-3 text-sm leading-6 text-slate-600">{t('在功能模块中添加功能后，就能在这里安排交付日期。')}</p>}
        <a className="ui-next-action" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t('前往功能模块')}</a>
      </aside>
    </section>
  );
}

function PlanList({ projectCode, rows, onEdit }: { projectCode: string; rows: PlanGanttTask[]; onEdit?: (id: string) => void }) {
  return (
    <ul className="divide-y divide-slate-100">
      {rows.map(row => {
        const phase = row.entityKind === 'phase';
        const milestone = row.entityKind === 'milestone';
        const action = phase ? t('编辑阶段：{name}', { name: row.text })
          : milestone ? t('编辑里程碑：{name}', { name: row.text }) : t('安排功能排期：{name}', { name: row.text });
        return (
          <li key={row.id} className={`flex items-center gap-3 py-3 pr-4 ${phase ? 'bg-slate-50 pl-4' : milestone ? 'pl-6 sm:pl-9' : 'pl-9 sm:pl-14'}`}>
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-600">
                <span className={phase ? 'text-cyan-800' : milestone ? 'text-indigo-700' : ''}>{phase ? t('阶段') : milestone ? t('里程碑') : t('功能')}</span>
                <span>{row.statusLabel}</span>
                <span>{row.scheduleLabel}</span>
                {row.derivedSchedule && <span>{t('按里程碑推算')}</span>}
              </div>
              <p className="break-words text-sm font-semibold text-slate-900">{row.text}</p>
              {row.entityKind === 'feature' && <a className="ui-next-action mt-1"
                href={taskBoardPath(projectCode, 'all', undefined, row.code)}
                aria-label={t('查看「{name}」的任务', { name: row.text })}>{t('查看任务')}</a>}
            </div>
            {onEdit && row.id !== 'phase:unassigned' && <button type="button" className="ui-button ui-button-secondary ui-button-compact shrink-0"
              aria-label={action} onClick={() => onEdit(row.id)}>{phase || milestone ? t('编辑') : t('排期')}</button>}
          </li>
        );
      })}
    </ul>
  );
}

const PLAN_TASK_TYPES = [
  { id: 'phase', get label() { return t("阶段"); } },
  { id: 'milestone-group', get label() { return t("里程碑"); } },
  { id: 'feature', get label() { return t("功能"); } },
];

export function ganttScales(scale: TimelineScale, rangeStart = new Date(), locale: Locale = getLocale()) {
  if (scale === 'day') {
    return [
      { unit: 'month', step: 1, format: (date: Date) => formatDate(date, { year: 'numeric', month: 'long' }, locale) },
      { unit: 'day', step: 1, format: (date: Date) => formatDate(date, { day: 'numeric' }, locale) },
    ];
  }
  if (scale === 'month') {
    return [
      { unit: 'year', step: 1, format: (date: Date) => formatDate(date, { year: 'numeric' }, locale) },
      { unit: 'month', step: 1, format: (date: Date) => formatDate(date, { month: 'long' }, locale) },
    ];
  }
  const firstVisibleWeek = startOfCalendarWeek(rangeStart);
  return [
    {
      unit: 'week',
      step: 1,
      format: (date: Date) => isMonthMarkerWeek(date, firstVisibleWeek)
        ? formatDate(date, { year: 'numeric', month: 'long' }, locale)
        : '',
    },
    { unit: 'week', step: 1, format: (date: Date) => formatDate(date, { month: 'numeric', day: 'numeric' }, locale) },
  ];
}

function startOfCalendarWeek(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate() - value.getDay());
}

function isMonthMarkerWeek(date: Date, firstVisibleWeek: Date): boolean {
  return date.getTime() === firstVisibleWeek.getTime() || date.getDate() <= 7;
}

function PlanTaskBar({ data }: { data: ITask }) {
  useLocale();
  const task = data as PlanGanttTask;
  return (
    <div className="acp-gantt-bar-content" title={`${task.text ?? ''} · ${task.scheduleLabel}`}>
      <span className="truncate">{task.text}</span>
    </div>
  );
}

function ScaleSwitcher({ value, onChange }: { value: TimelineScale; onChange: (value: TimelineScale) => void }) {
  useLocale();
  return (
    <div className="ui-segmented" role="group" aria-label={t("时间尺度")}>
      {([['day', t("日")], ['week', t("周")], ['month', t("月")]] as const).map(([id, label]) => (
        <button key={id} type="button" onClick={() => onChange(id)} aria-pressed={value === id} className="ui-segmented-item min-w-8">
          {label}
        </button>
      ))}
    </div>
  );
}

function UnplannedFeatureDrawer({ canManage, milestoneName, features, total, search, onSearch, onClose, onAssign }: {
  canManage: boolean;
  milestoneName?: string;
  features: Feature[];
  total: number;
  search: string;
  onSearch: (value: string) => void;
  onClose: () => void;
  onAssign: (feature: Feature) => void;
}) {
  useLocale();
  return (
    <DialogLayer className="bg-slate-950/35" onDismiss={onClose}>
      <aside role="dialog" aria-modal="true" aria-labelledby="unplanned-title" className="ml-auto flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
        <header className="border-b border-slate-200 px-5 py-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 break-words">
              <h2 id="unplanned-title" className="text-lg font-bold text-slate-950">{t("待规划功能")}</h2>
              <p className="mt-1 text-xs text-slate-500">{!canManage ? t('缺少里程碑或起止日期的功能会显示在这里。')
                : milestoneName ? t('选择要排到「{name}」的功能。保存前可以调整里程碑和日期。', { name: milestoneName })
                : t("选择里程碑，为待规划功能安排日期。")}</p>
            </div>
            <button type="button" onClick={onClose} className="ui-button ui-button-secondary">{t("关闭")}</button>
          </div>
          <div className="relative mt-4">
            <SearchIcon />
            <input value={search} onChange={(event) => onSearch(event.target.value)} aria-label={t("搜索待规划功能")} placeholder={t("搜索待规划功能")} className="form-control !pl-9" />
          </div>
        </header>
        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {features.map((feature) => (
            <article key={feature.code} className="rounded-xl border border-slate-200 p-4 transition hover:border-cyan-200 hover:bg-cyan-50/30">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="break-words text-sm font-semibold text-slate-900">{feature.title}</h3>
                  <p className="mt-1 break-words text-xs text-slate-500">{feature.module_name ?? t("未归属模块")}</p>
                </div>
                {canManage && <button type="button" onClick={() => onAssign(feature)} className="ui-button ui-button-strong ui-button-compact shrink-0">{t("安排")}</button>}
              </div>
              {feature.goal && <p className="mt-3 line-clamp-2 text-xs leading-5 text-slate-500">{feature.goal}</p>}
            </article>
          ))}
          {features.length === 0 && <EmptyHint title={total === 0 ? t("没有待规划功能") : t("没有匹配结果")} description={total === 0 ? t("缺少里程碑或起止日期的功能会显示在这里。") : t("换一个关键词再试。")} />}
        </div>
        <footer className="border-t border-slate-200 bg-slate-50 px-5 py-3 text-xs text-slate-500">{t("共 {count} 个待规划功能", { count: total })}</footer>
      </aside>
    </DialogLayer>
  );
}

function Metric({ value, label }: { value: number; label: string }) {
  useLocale();
  return <span className="inline-flex items-baseline gap-1">{label}<strong className="font-semibold text-slate-800">{formatNumber(value)}</strong></span>;
}

function Legend({ color, label }: { color: string; label: string }) {
  useLocale();
  return <span className="inline-flex items-center gap-1.5"><span className={`h-2.5 w-2.5 rounded-sm ${color}`} />{label}</span>;
}

function RoadmapIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M5 5v14M9 8h10l-2 3 2 3H9z" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function PlusIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function SearchIcon() {
  return <svg className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" strokeLinecap="round" /></svg>;
}

function highlightTimelineCell(date: Date): string {
  const today = new Date();
  if (date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) return 'acp-gantt-today';
  if (date.getDay() === 0 || date.getDay() === 6) return 'acp-gantt-weekend';
  return '';
}

function initialPlanFields(item: ProjectPhase | ProjectMilestone | null) {
  return {
    name: item?.name.trim() ?? '',
    summary: item?.summary?.trim() ?? '',
    order: item?.order ?? 0,
    status: item?.status ?? 'planned',
    start_at: item?.start_at?.trim() || null,
  };
}

// Compare against the dialog's opening values, even after the project list refreshes.
function changedPlanFields<T extends object>(initial: T, draft: T): Partial<T> {
  const changes: Partial<T> = {};
  for (const key in draft) {
    if (draft[key] !== initial[key]) changes[key] = draft[key];
  }
  return changes;
}

function PhaseDialog({
  state,
  pending,
  error,
  onClose,
  onSubmit,
  onUpdate,
}: {
  state: PhaseDialogState;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: CreateProjectPhaseInput) => void;
  onUpdate: (update: { phaseCode: string; input: UpdateProjectPhaseInput }) => void;
}) {
  useLocale();
  const initial = state.mode === 'edit' ? state.phase : null;
  const continueToMilestone = state.mode === 'create' && state.continueToMilestone;
  const [base] = useState(() => ({ ...initialPlanFields(initial), end_at: initial?.end_at?.trim() || null }));
  const [name, setName] = useState(base.name);
  const [summary, setSummary] = useState(base.summary);
  const [order, setOrder] = useState(base.order ? String(base.order) : '');
  const [status, setStatus] = useState(base.status);
  const [startAt, setStartAt] = useState(base.start_at ?? '');
  const [endAt, setEndAt] = useState(base.end_at ?? '');
  const reversed = Boolean(startAt && endAt && endAt < startAt);
  const draft = {
    name: name.trim(), summary: summary.trim(), status, order: Number(order),
    start_at: startAt || null, end_at: endAt || null,
  };
  const changes = changedPlanFields(base, draft);
  const dirty = Object.keys(changes).length > 0;
  const submitDisabled = !draft.name || reversed || !dirty;

  function submit() {
    if (submitDisabled) return;
    if (initial) onUpdate({ phaseCode: initial.code, input: changes });
    else onSubmit(draft);
  }

  return (
    <WorkspaceFormDialog
      title={state.mode === 'create' ? t("新建阶段") : t("编辑阶段")} size="wide"
      description={continueToMilestone ? t('先填写阶段名称，保存后可以接着为这个阶段添加里程碑。') : t('用阶段划分项目进度，再为每个阶段添加里程碑。')}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={continueToMilestone ? t('创建阶段并继续') : state.mode === 'create' ? t("创建阶段") : t("保存阶段")} submitDisabled={submitDisabled}
    >
      <div className="space-y-5">
        <Field label={t("阶段名称")}><input autoFocus required value={name} onChange={(event) => setName(event.target.value)} className="form-control" /></Field>
        <Field label={t("阶段摘要")}><textarea rows={4} value={summary} onChange={(event) => setSummary(event.target.value)} className="form-control resize-y leading-6" /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("开始日期")}><input type="date" value={startAt} max={endAt || undefined} onChange={(event) => setStartAt(event.target.value)} className="form-control" /></Field>
          <Field label={t("结束日期")}><input type="date" value={endAt} min={startAt || undefined} onChange={(event) => setEndAt(event.target.value)} className="form-control" /></Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("排序")}><input type="number" min={0} value={order} onChange={(event) => setOrder(event.target.value)} className="form-control" /></Field>
          <Field label={t("状态")}><select value={status} onChange={(event) => setStatus(event.target.value)} className="form-control">{PHASE_STATUS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>
        </div>
        {reversed && <p role="alert" className="text-xs text-rose-700">{t('结束日期不能早于开始日期。')}</p>}
        {error && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function MilestoneDialog({
  state,
  phases,
  pending,
  error,
  onClose,
  onSubmit,
  onUpdate,
}: {
  state: MilestoneDialogState;
  phases: ProjectPhase[];
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: CreateProjectMilestoneInput) => void;
  onUpdate: (update: { milestoneCode: string; input: UpdateProjectMilestoneInput }) => void;
}) {
  useLocale();
  const initial = state.mode === 'edit' ? state.milestone : null;
  const [base] = useState(() => ({
    ...initialPlanFields(initial),
    phase_code: (state.mode === 'create' ? state.phaseCode : state.milestone.phase_code) ?? '',
    target_at: initial?.target_at?.trim() || null,
  }));
  const [name, setName] = useState(base.name);
  const [summary, setSummary] = useState(base.summary);
  const [phaseCode, setPhaseCode] = useState(base.phase_code);
  const [order, setOrder] = useState(base.order ? String(base.order) : '');
  const [status, setStatus] = useState(base.status);
  const [startAt, setStartAt] = useState(base.start_at ?? '');
  const [targetAt, setTargetAt] = useState(base.target_at ?? '');
  const reversed = Boolean(startAt && targetAt && targetAt < startAt);
  const draft = {
    name: name.trim(), summary: summary.trim(), status, order: Number(order),
    phase_code: phaseCode, start_at: startAt || null, target_at: targetAt || null,
  };
  const changes = changedPlanFields(base, draft);
  const dirty = Object.keys(changes).length > 0;
  const phase = phases.find(item => item.code === phaseCode);
  const submitDisabled = !phase || !draft.name || reversed || !dirty;
  function submit() {
    if (submitDisabled) return;
    if (initial) onUpdate({ milestoneCode: initial.code, input: changes });
    else onSubmit({ ...draft, phase_name: phase.name });
  }

  return (
    <WorkspaceFormDialog
      title={state.mode === 'create' ? t("新建里程碑") : t("编辑里程碑")} size="wide"
      description={t("将里程碑添加到一个阶段。填好起止日期后，就能为功能排期。")}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={state.mode === 'create' ? t("创建里程碑") : t("保存里程碑")} submitDisabled={submitDisabled}
    >
      <div className="space-y-5">
        <Field label={t("里程碑名称")}><input autoFocus required value={name} onChange={(event) => setName(event.target.value)} className="form-control" /></Field>
        <Field label={t("所属阶段")}><select required value={phaseCode} onChange={(event) => setPhaseCode(event.target.value)} className="form-control"><option value="" disabled>{t("选择阶段")}</option>{phases.map((phase) => <option key={phase.code} value={phase.code}>{phase.name} · {phase.code}</option>)}</select></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("开始日期")}><input type="date" value={startAt} max={targetAt || undefined} onChange={(event) => setStartAt(event.target.value)} className="form-control" /></Field>
          <Field label={t("目标日期")}><input type="date" value={targetAt} min={startAt || undefined} onChange={(event) => setTargetAt(event.target.value)} className="form-control" /></Field>
        </div>
        <Field label={t("里程碑摘要")}><textarea rows={2} value={summary} onChange={(event) => setSummary(event.target.value)} className="form-control resize-y leading-6" /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("状态")}><select value={status} onChange={(event) => setStatus(event.target.value)} className="form-control">{MILESTONE_STATUS_OPTIONS.filter(option => state.mode === 'edit' || option.value !== 'completed').map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>
          <Field label={t("排序")}><input type="number" min={0} value={order} onChange={(event) => setOrder(event.target.value)} className="form-control" /></Field>
        </div>
        {reversed && <p role="alert" className="text-xs text-rose-700">{t('目标日期不能早于开始日期。')}</p>}
        {error && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function AssignmentDialog({
  feature,
  milestones,
  suggestedMilestone,
  phase,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  feature: Feature;
  milestones: ProjectMilestone[];
  suggestedMilestone?: string;
  phase: ProjectPhase | null;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: UpdateFeatureInput) => void;
}) {
  useLocale();
  const [initialCode] = useState(() => {
    if (feature.milestone_code) return feature.milestone_code;
    if (suggestedMilestone) return suggestedMilestone;
    const available = milestones.filter(milestone => milestone.status !== 'cancelled' && milestone.status !== 'completed');
    return available.length === 1 ? available[0]?.code ?? '' : '';
  });
  const [milestoneCode, setMilestoneCode] = useState(initialCode);
  const [startDate, setStartDate] = useState(feature.start_at ?? '');
  const [endDate, setEndDate] = useState(feature.end_at ?? '');

  const selectedMilestone = milestones.find((milestone) => milestone.code === milestoneCode) ?? null;
  const dirty = milestoneCode !== initialCode || startDate !== (feature.start_at ?? '') || endDate !== (feature.end_at ?? '');
  const incompleteDates = Boolean(startDate) !== Boolean(endDate);
  const windowStart = selectedMilestone?.start_at;
  const windowEnd = selectedMilestone?.target_at;
  const hasMilestoneWindow = Boolean(windowStart && windowEnd);
  const invalidDates = Boolean(startDate && endDate &&
    (!windowStart || !windowEnd || startDate < windowStart || endDate > windowEnd || endDate < startDate));
  const remove = !milestoneCode && Boolean(feature.milestone_code);
  const submitDisabled = !remove && (!selectedMilestone || incompleteDates || invalidDates);

  function submit() {
    if (submitDisabled) return;
    onSubmit({
      milestone_code: selectedMilestone?.code ?? null,
      milestone_name: selectedMilestone?.name ?? null,
      start_date: selectedMilestone ? (startDate || null) : null,
      end_date: selectedMilestone ? (endDate || null) : null,
    });
  }

  return (
    <WorkspaceFormDialog
      title={t("安排功能排期")} size="wide"
      description={t("功能的起止日期必须在所选里程碑的日期范围内。")}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={remove ? t('取消规划') : !startDate && !endDate && !feature.milestone_code ? t('保存归属') : t('保存排期')}
      submitDisabled={submitDisabled}
    >
      <div className="space-y-5">
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
          <h3 className="text-sm font-bold text-slate-900">{feature.title}</h3>
          <code className="mt-1 block text-[11px] text-slate-400">{feature.code}</code>
          <div className="mt-3 flex flex-wrap gap-1.5 text-[10px] font-semibold">
            <span className="rounded-full bg-white px-2 py-1 text-slate-600 ring-1 ring-slate-200">{feature.module_name ?? feature.module_code ?? t("未归属模块")}</span>
            <span className="rounded-full bg-white px-2 py-1 text-slate-600 ring-1 ring-slate-200">{feature.milestone_name ?? feature.milestone_code ?? t("未规划里程碑")}</span>
          </div>
          {phase && <p className="mt-3 text-xs text-cyan-800">{t("当前阶段：")}{phase.name}</p>}
        </div>

        <Field label={t("目标里程碑")}>
          <select value={milestoneCode} onChange={(event) => {
            setMilestoneCode(event.target.value);
            if (!event.target.value) {
              setStartDate('');
              setEndDate('');
            }
          }} className="form-control">
            <option value="">{feature.milestone_code ? t('取消规划') : t('选择里程碑')}</option>
            {milestones.map((milestone) => <option key={milestone.code} value={milestone.code}>{milestone.name} · {milestone.code}</option>)}
          </select>
        </Field>
        {selectedMilestone && (
          <div className={`rounded-lg px-3 py-2 text-xs ${hasMilestoneWindow ? 'bg-cyan-50 text-cyan-800' : 'bg-amber-50 text-amber-800'}`}>
            <p>{t("里程碑日期范围：")}<strong>{selectedMilestone.name}</strong>{selectedMilestone.phase_name ? ` · ${selectedMilestone.phase_name}` : ''}</p>
            <p className="mt-1 font-semibold">{hasMilestoneWindow ? formatTimelineSpan(windowStart, windowEnd) : t("请先为该里程碑设置完整日期")}</p>
            {windowStart && windowEnd && <button type="button" className="ui-button ui-button-compact ui-button-secondary mt-2"
              onClick={() => { setStartDate(windowStart); setEndDate(windowEnd); }}>{t('使用里程碑日期')}</button>}
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t("功能开始日期")}><input type="date" value={startDate} min={selectedMilestone?.start_at ?? undefined} max={selectedMilestone?.target_at ?? undefined} disabled={!selectedMilestone || !hasMilestoneWindow} onChange={(event) => setStartDate(event.target.value)} className="form-control disabled:bg-slate-100" /></Field>
          <Field label={t("功能结束日期")}><input type="date" value={endDate} min={startDate || selectedMilestone?.start_at || undefined} max={selectedMilestone?.target_at ?? undefined} disabled={!selectedMilestone || !hasMilestoneWindow} onChange={(event) => setEndDate(event.target.value)} className="form-control disabled:bg-slate-100" /></Field>
        </div>
        {incompleteDates && <p className="text-xs font-semibold text-amber-700">{t("请同时填写开始日期和结束日期。暂不排期时，两项都留空。")}</p>}
        {invalidDates && <p role="alert" className="text-xs text-rose-700">{t('请选择里程碑日期范围内的起止日期，结束日期不能早于开始日期。')}</p>}
        {selectedMilestone && !startDate && !endDate && <p className="ui-help">{t('如不填写日期，功能将保留在待规划列表。')}</p>}
        {!selectedMilestone && !remove && <p className="ui-help">{t('请先选择目标里程碑。')}</p>}
        {error && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}
