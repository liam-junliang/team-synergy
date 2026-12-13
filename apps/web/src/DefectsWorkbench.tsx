import { useProjectAccess } from './useProjectAccess';
import { EmptyHint, Field, WorkbenchError, WorkbenchLoading } from './WorkspaceFeedback';
import { useLocale } from './useLocale';
import { t, getLocale } from './i18n.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  createDefect,
  createTask,
  listDefects,
  getDefectTestResults,
  listFeatures,
  listMembers,
  listRequirements,
  transitionDefect,
  type DefectSummary,
} from './api';
import { defectRepairContext, DefectReportDetails, ReportDefectDialog } from './DefectReport';
import { QuickFeatureDialog, RequestProjectSetup } from './FeatureSetup';
import { DEFECT_STATUS, STATUS_META } from './status';
import { WorkspaceDialog } from './WorkspaceDialog';
import { canProject } from './projectManagement';
import { createTaskAttempt, type TaskDraftRequest } from './taskCreation';
import { refreshProjectTasks, TaskRefreshWarning, transientTaskError } from './taskRefresh';
import { useDraftGuard } from './useDraftGuard';
import { projectHomeWorkspacePath, projectWorkspacePath, taskWorkspacePath, testResultWorkspacePath } from './workspaceRouting';

const SEVERITY: Record<string, { label: string; color: string }> = {
  critical: { label: '致命', color: 'bg-rose-600 text-white' },
  high: { label: '高', color: 'bg-orange-100 text-orange-800' },
  medium: { label: '中', color: 'bg-amber-100 text-amber-800' },
  low: { label: '低', color: 'bg-slate-100 text-slate-600' },
};

const STATUS_FILTERS = [
  { value: 'active', label: '处理中' },
  { value: 'reported', label: '待确认' },
  { value: 'triaged', label: '待安排修复' },
  { value: 'fixing', label: '修复中' },
  { value: 'retest', label: '待回归' },
  { value: 'closed', label: '已关闭' },
  { value: 'all', label: '全部' },
] as const;

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;
const EMPTY: never[] = [];

type RepairTask = DefectSummary['fix_tasks'][number];
const inCurrentRound = (task: RepairTask) => task.current_round !== false;
const pendingRepair = (task: RepairTask) => inCurrentRound(task) && !['verified', 'closed', 'cancelled'].includes(task.status);
const needsReplacement = (defect: DefectSummary) => defect.status === 'fixing' && defect.fix_tasks.every(task => !inCurrentRound(task) || task.status === 'cancelled');
const canCreateRepair = (defect: DefectSummary) => needsReplacement(defect)
  || (['reported', 'triaged'].includes(defect.status) && !defect.fix_tasks.some(pendingRepair));

function currentRepair(original: DefectSummary, latest: DefectSummary | undefined): latest is DefectSummary {
  return !!latest && latest.code === original.code && latest.feature_code === original.feature_code
    && latest.related_requirement_code === original.related_requirement_code
    && latest.round_code === original.round_code
    && (latest.status === original.status || (original.status === 'reported' && latest.status === 'triaged'));
}

const repairChanged = '缺陷或修复任务已变化，请返回缺陷详情核对最新进展。';

// Creation and the workflow transition are separate writes. Re-read before a retry and never infer which new task to start.
export async function startDefectRepair(projectCode: string, defect: DefectSummary, repair: TaskDraftRequest | string, onCreated: (code: string) => void) {
  const candidates = await listDefects('?feature_code=' + encodeURIComponent(defect.feature_code), projectCode);
  const latest = candidates.find(item => item.code === defect.code);
  if (!currentRepair(defect, latest)) throw new Error(t(repairChanged));
  const valid = typeof repair === 'string'
    ? ['reported', 'triaged'].includes(latest.status) && latest.fix_tasks.some(task => task.task_code === repair && pendingRepair(task))
    : canCreateRepair(latest) && repair.source === 'defect-fix' && repair.defect_code === latest.code
      && repair.feature_code === latest.feature_code && repair.requirement_code === (latest.related_requirement_code ?? undefined);
  if (!valid) throw new Error(t(repairChanged));
  if (latest.status === 'reported') await transitionDefect(defect.code, { to: 'triaged', expected_round_code: latest.round_code });
  const taskCode = typeof repair === 'string' ? repair : (await createTask({ ...repair, expected_round_code: latest.round_code })).code;
  if (typeof repair !== 'string') onCreated(taskCode);
  if (latest.status !== 'fixing') await transitionDefect(defect.code, { to: 'fixing', fix_task_code: taskCode, expected_round_code: latest.round_code });
  return taskCode;
}

export function DefectsWorkbench({ projectCode, projectId, selectedCode, onSelect }: {
  projectCode?: string; projectId?: string; selectedCode?: string | null; onSelect: (code?: string) => void;
}) {
  useLocale();
  const activeProjectCode = projectCode ?? projectId ?? '';
  const { canWrite, canManage, project } = useProjectAccess(activeProjectCode);
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<(typeof STATUS_FILTERS)[number]['value']>('all');
  const [severityFilter, setSeverityFilter] = useState('');
  const [search, setSearch] = useState('');
  const [report, setReport] = useState<'feature' | { featureCode?: string } | null>(null);
  const reportOpen = report !== null && report !== 'feature';
  const [repairDefect, setRepairDefect] = useState<DefectSummary | null>(null);
  const [createdTask, setCreatedTask] = useState<string>();
  const [notice, setNotice] = useState<{ message: string; taskCode?: string; defectCode?: string; warning?: boolean } | null>(null);

  const defectsQuery = useQuery({
    queryKey: ['defects', activeProjectCode],
    queryFn: () => listDefects('', activeProjectCode),
    enabled: Boolean(activeProjectCode),
  });
  const featuresQuery = useQuery({
    queryKey: ['features', activeProjectCode],
    queryFn: () => listFeatures(activeProjectCode),
    enabled: Boolean(activeProjectCode),
  });
  const defects = defectsQuery.data ?? EMPTY;
  const selected = defects.find(defect => defect.code === selectedCode);
  const needsRequirements = reportOpen || Boolean(selected?.related_requirement_code);
  const requirementsQuery = useQuery({
    queryKey: ['requirements', activeProjectCode],
    queryFn: () => listRequirements(activeProjectCode),
    enabled: Boolean(activeProjectCode) && needsRequirements,
  });
  const membersQuery = useQuery({
    queryKey: ['members', activeProjectCode],
    queryFn: () => listMembers(activeProjectCode),
    enabled: Boolean(activeProjectCode) && defects.length > 0,
  });

  const features = useMemo(() => (featuresQuery.data ?? []).filter(feature =>
    !feature.project_code || feature.project_code === activeProjectCode), [featuresQuery.data, activeProjectCode]);
  const reportableFeatures = features.filter(feature => feature.status !== 'archived');
  const requirements = requirementsQuery.data ?? EMPTY;
  const featureMap = useMemo(() => new Map(features.map(feature => [feature.code, feature.title])), [features]);
  const requirementMap = useMemo(() => new Map(requirements.map(item => [item.code, item.title])), [requirements]);
  const memberMap = useMemo(() => new Map((membersQuery.data ?? []).map(member =>
    [member.code, member.display_name || member.code])), [membersQuery.data]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return [...defects]
      .filter((defect) => {
        if (statusFilter === 'active' && ['closed', 'rejected'].includes(defect.status)) return false;
        if (!['active', 'all'].includes(statusFilter) && defect.status !== statusFilter) return false;
        if (severityFilter && defect.severity !== severityFilter) return false;
        if (!needle) return true;
        return [defect.code, defect.title, defect.description, defect.action_steps, defect.expected_result, defect.actual_result, defect.found_in, featureMap.get(defect.feature_code)]
          .filter(Boolean).join(' ').toLocaleLowerCase().includes(needle);
      })
      .sort((left, right) => {
        const severity = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
        if (severity !== 0) return severity;
        return (right.reported_at ?? '').localeCompare(left.reported_at ?? '');
      });
  }, [defects, featureMap, search, severityFilter, statusFilter]);

  const activeSelection = useRef(selectedCode);
  useLayoutEffect(() => {
    activeSelection.current = selectedCode;
    return () => { activeSelection.current = undefined; };
  }, [selectedCode]);
  const rowTrigger = useRef<HTMLButtonElement | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  function closeDetail() {
    onSelect();
    requestAnimationFrame(() => {
      (rowTrigger.current?.isConnected ? rowTrigger.current : searchInput.current)?.focus({ preventScroll: true });
    });
  }
  const refresh = (_data: unknown, error: Error | null) => {
    const keys = ['defects'];
    if (error && !transientTaskError(error)) keys.push('project');
    return refreshProjectTasks(queryClient, activeProjectCode, ...keys);
  };
  const reportMutation = useMutation({
    mutationFn: createDefect,
    onError: error => {
      if (!transientTaskError(error)) void project.refetch();
    },
    onSuccess: created => {
      void queryClient.invalidateQueries({ queryKey: ['defects', activeProjectCode] });
      setStatusFilter('active');
      setSeverityFilter('');
      setSearch('');
      setReport(null);
      setNotice({ message: '缺陷已提交，等待项目负责人或管理员确认', defectCode: created.code });
    },
  });
  const repairMutation = useMutation({
    mutationFn: ({ defect, repair }: { defect: DefectSummary; repair: TaskDraftRequest | string }) =>
      startDefectRepair(activeProjectCode, defect, repair, code => {
        if (activeSelection.current !== defect.code) return;
        setCreatedTask(code);
        setRepairDefect(null);
      }),
    onSuccess: (taskCode, { defect }) => {
      if (activeSelection.current !== defect.code) return;
      setNotice({ message: '修复任务已关联，请在任务中查看分派和交付进度。', taskCode });
      closeDetail();
    },
    onSettled: refresh,
  });
  const transitionMutation = useMutation({
    mutationFn: ({ defect, to }: { defect: DefectSummary; to: string }) => transitionDefect(defect.code, { to, expected_round_code: defect.round_code }),
    onMutate: () => {
      repairMutation.reset();
      setCreatedTask(undefined);
    },
    onSuccess: (result) => {
      const messages: Record<string, string> = {
        retest: '缺陷已进入回归验证',
        triaged: '回归未通过，缺陷已重新打开',
        closed: '回归通过，缺陷已关闭',
        rejected: '缺陷已标记为不处理',
      };
      setNotice({ message: messages[result.status] ?? '缺陷状态已更新' });
    },
    onSettled: refresh,
  });
  const mayEdit = canManage || (transientTaskError(project.error) && canProject(project.data, 'manage'));
  const mayReport = canWrite || (transientTaskError(project.error) && canProject(project.data, 'write'));
  if (repairDefect && repairDefect.code !== selectedCode) setRepairDefect(null);
  if (report && selectedCode) setReport(null);
  if (((repairDefect || report === 'feature') && !mayEdit) || (reportOpen && !mayReport)) {
    // Clear the abandoned form when access changes, even if the role is restored later.
    setRepairDefect(null);
    setReport(null);
    setNotice({ message: '项目权限已变化，表单已关闭。请核对最新缺陷状态。', warning: true });
  }

  if (!activeProjectCode) return <WorkbenchError error={t("缺少项目编码")} />;
  if (defectsQuery.isLoading || featuresQuery.isLoading || project.isLoading) {
    return <WorkbenchLoading label={t('正在加载缺陷工作台…')} />;
  }
  const queries = [defectsQuery, featuresQuery, project, ...(defects.length ? [membersQuery] : []),
    ...(needsRequirements ? [requirementsQuery] : [])];
  const failed = queries.filter(query => query.isError);
  const retry = failed.length ? () => failed.forEach(query => void query.refetch()) : undefined;
  const blocked = failed.find(query => !transientTaskError(query.error) ||
    (!query.data && query !== membersQuery && query !== requirementsQuery));
  if (blocked) return <WorkbenchError error={blocked.error} retry={retry} />;
  const stats = {
    reported: defects.filter((defect) => defect.status === 'reported').length,
    fixing: defects.filter((defect) => ['triaged', 'fixing'].includes(defect.status)).length,
    retest: defects.filter((defect) => defect.status === 'retest').length,
    closed: defects.filter((defect) => defect.status === 'closed').length,
  };
  const repairForSelection = repairMutation.variables?.defect.code === selectedCode;
  const linked = selected?.status === 'fixing' && selected.fix_tasks.some(task => inCurrentRound(task) && task.task_code === createdTask);
  const actionError = (repairForSelection && !linked && repairMutation.error)
    || (transitionMutation.variables?.defect.code === selectedCode && transitionMutation.error);
  const pending = repairMutation.isPending || transitionMutation.isPending;
  const editingRepair = repairDefect && mayEdit;
  const submitted = notice?.defectCode && defects.find(defect => defect.code === notice.defectCode);
  const canTriage = canManage && submitted && submitted.status === 'reported';
  const reportAction = canWrite && (reportableFeatures.length
    ? <button type="button" disabled={!!retry} onClick={() => setReport({})} className="ui-button ui-button-primary">{t('提交缺陷')}</button>
    : canManage
      ? <div className="flex flex-wrap items-center justify-center gap-3">
          <button type="button" className="ui-button ui-button-primary" onClick={() => setReport('feature')} disabled={!!retry}>
            {t('添加功能并继续')}
          </button>
          <a href={projectHomeWorkspacePath(activeProjectCode, 'structure')} className="ui-next-action">{t('查看项目功能')}</a>
        </div>
      : <span className="text-sm text-slate-600">{t('请联系项目负责人或管理员先添加功能，再提交缺陷。')}</span>);

  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 p-3 sm:p-4 lg:p-6">
      <section className="mx-auto max-w-[1480px]">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="ui-page-title">{t('缺陷')}</h1>
            <p className="ui-page-description">{t('报告问题，跟踪修复任务，回归通过后关闭缺陷。')}</p>
          </div>
          {defects.length > 0 && reportAction}
        </header>
        {retry && !report && !selected && <TaskRefreshWarning retry={retry} />}

        {defects.length > 0 && <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatCard label={t("待确认")} value={stats.reported} tone="orange" />
          <StatCard label={t("待修复 / 修复中")} value={stats.fixing} tone="blue" />
          <StatCard label={t("待回归")} value={stats.retest} tone="amber" />
          <StatCard label={t("本项目已关闭")} value={stats.closed} tone="green" />
        </div>}

        {selectedCode !== undefined && !selected && !defectsQuery.isFetching && <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          {t(selectedCode === null ? '缺陷链接无效。' : '在当前项目中找不到这条缺陷。')}
          <button type="button" className="ui-next-action" onClick={closeDetail}>{t('返回缺陷列表')}</button>
        </div>}
        {notice && !selected && <div role="status" className={`mt-4 flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm ${notice.warning
          ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
          <span className="min-w-0 [overflow-wrap:anywhere]">{t(canTriage ? '缺陷已提交。核对报告后，可创建修复任务。' : notice.message)}</span>
          {submitted && <button type="button" className="ui-next-action" onClick={event => {
            rowTrigger.current = event.currentTarget;
            onSelect(submitted.code);
          }}>{t(canTriage ? '查看并确认问题' : '查看缺陷报告')}</button>}
          {notice.taskCode && <a href={taskWorkspacePath(activeProjectCode, notice.taskCode)} className="ui-next-action">{t('打开修复任务')}</a>}
          <button type="button" onClick={() => setNotice(null)} className="ui-button ui-button-secondary ui-button-compact ml-auto">{t('知道了')}</button>
        </div>}

        {!defects.length ? <section className="mt-4">
          {canWrite && !canManage && !reportableFeatures.length && project.data
            ? <div className="max-w-2xl rounded-xl border border-slate-200 bg-white p-5">
                <RequestProjectSetup project={project.data} purpose="defect" refreshing={featuresQuery.isFetching}
                  refresh={() => void featuresQuery.refetch()} />
              </div>
            : <EmptyHint title={t('项目中还没有缺陷')}
                description={t(!canWrite ? '项目成员报告的问题和后续修复进度会显示在这里。'
                  : !reportableFeatures.length ? '缺陷需要关联项目中的功能。添加功能后即可继续填写报告。'
                  : '发现问题时，请提供复现步骤、预期与实际结果，并附上日志、链接或截图。')}
                action={reportAction && <div className="mt-4">{reportAction}</div>} />}
        </section> : <section className="@container mt-4 min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="grid grid-cols-2 gap-2 border-b border-slate-200 p-3 @md:grid-cols-[minmax(0,1fr)_8rem_7rem]">
            <div className="relative col-span-2 min-w-0 @md:col-span-1">
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="absolute left-3 top-2 h-4 w-4 text-slate-400"><circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.5" /><path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
              <input ref={searchInput} aria-label={t("搜索缺陷")} value={search} onChange={event => setSearch(event.target.value)} placeholder={t("搜索标题、描述或版本")} className="form-control form-control-compact pl-9" />
            </div>
            <select aria-label={t("状态筛选")} value={statusFilter} onChange={event => setStatusFilter(event.target.value as typeof statusFilter)} className="form-control form-control-compact">
              {STATUS_FILTERS.map(item => <option key={item.value} value={item.value}>{t(item.label)}</option>)}
            </select>
            <select aria-label={t("严重度筛选")} value={severityFilter} onChange={event => setSeverityFilter(event.target.value)} className="form-control form-control-compact">
              <option value="">{t("全部级别")}</option><option value="critical">{t("致命")}</option><option value="high">{t("高")}</option><option value="medium">{t("中")}</option><option value="low">{t("低")}</option>
            </select>
          </div>
          <table className="w-full table-fixed border-collapse text-left text-xs">
            <caption className="sr-only">{t('缺陷列表')}</caption>
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold">{t('缺陷标题')}</th>
                <th scope="col" aria-sort="descending" title={t('按严重度排序')} className="w-16 px-1 py-2 font-semibold @md:w-20">{t('严重度')} <span aria-hidden="true">↓</span></th>
                <th scope="col" className="w-[4.75rem] px-1 py-2 font-semibold @md:w-24">{t('状态')}</th>
                <th scope="col" className="hidden w-32 px-2 py-2 font-semibold @2xl:table-cell">{t('所属功能')}</th>
                <th scope="col" className="hidden w-20 px-2 py-2 font-semibold @3xl:table-cell">{t('上报人')}</th>
                <th scope="col" className="hidden w-[5rem] px-2 py-2 font-semibold @sm:table-cell">{t('上报时间')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(defect => {
                const status = DEFECT_STATUS[defect.status] ?? DEFECT_STATUS.reported;
                const severity = SEVERITY[defect.severity] ?? SEVERITY.low;
                const feature = featureMap.get(defect.feature_code) ?? defect.feature_code;
                const reporter = memberMap.get(defect.reported_by) ?? defect.reported_by;
                return <tr key={defect.code} onClick={event => {
                  const trigger = event.currentTarget.querySelector('button');
                  trigger?.focus({ preventScroll: true });
                  rowTrigger.current = trigger;
                  repairMutation.reset();
                  transitionMutation.reset();
                  setCreatedTask(undefined);
                  onSelect(defect.code);
                }} className="cursor-pointer text-slate-700 hover:bg-cyan-50/60 focus-within:bg-cyan-50/60">
                  <th scope="row" className="min-w-0 px-3 py-0 font-medium">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <button type="button" aria-haspopup="dialog" title={defect.title} className="min-h-9 min-w-0 flex-1 rounded py-1.5 leading-5 [overflow-wrap:anywhere] @sm:truncate text-left text-sm text-slate-900 hover:text-cyan-800 focus-visible:outline-2 focus-visible:outline-cyan-600"><span className="line-clamp-2 @sm:block @sm:truncate">{defect.title}</span></button>
                      <span className="sr-only shrink-0 text-[11px] @sm:not-sr-only font-normal tabular-nums text-slate-500">{t('证据 {count}', { count: defect.evidence?.length ?? 0 })}</span>
                    </div>
                  </th>
                  <td className="px-1 py-1"><span className={`inline-block max-w-full truncate rounded px-1.5 py-0.5 align-middle text-[11px] font-semibold ${severity.color}`}>{t(severity.label)}</span></td>
                  <td className="px-1 py-1"><span title={t(status.label)} className={`flex items-center gap-1.5 ${status.color.split(' ')[1]}`}><span className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.dot}`} /><span className="truncate">{t(status.short)}</span></span></td>
                  <td title={feature} className="hidden truncate px-2 py-1 @2xl:table-cell">{feature}</td>
                  <td title={reporter} className="hidden truncate px-2 py-1 @3xl:table-cell">{reporter}</td>
                  <td className="hidden truncate px-2 py-1 text-slate-500 @sm:table-cell"><time dateTime={defect.reported_at ?? undefined} title={formatDateTime(defect.reported_at)}>{formatDate(defect.reported_at)}</time></td>
                </tr>;
              })}
            </tbody>
          </table>
          {!filtered.length && <div role="status" className="px-4 py-8 text-center text-sm text-slate-600">
            <p>{t('当前筛选下没有缺陷')}</p>
            <button type="button" className="ui-next-action mt-2" onClick={() => {
              setSearch('');
              setStatusFilter('all');
              setSeverityFilter('');
              searchInput.current?.focus();
            }}>{t('清除筛选并查看全部')}</button>
          </div>}
          {filtered.length > 0 && <p className="border-t border-slate-200 px-3 py-2 text-xs text-slate-500">{t('缺陷数量：{count}', { count: filtered.length })}</p>}
        </section>}
      </section>

      {selected && !editingRepair && <WorkspaceDialog id="defect-detail" size="large" title={selected.title}
        description={featureMap.get(selected.feature_code) ?? selected.feature_code} onClose={closeDetail} dismissDisabled={pending}>
        {retry && <TaskRefreshWarning retry={retry} />}
        {repairForSelection && createdTask && <p role="status" className="mb-3 rounded-lg bg-cyan-50 p-3 text-sm text-cyan-950 [overflow-wrap:anywhere]">
          {t(linked ? '修复任务已关联，缺陷进入修复中' : pending ? '修复任务已创建，正在同步缺陷状态…' : '修复任务已创建。核对缺陷状态后，可在下方继续关联，无需重新创建。')}{' '}
          <a className="ui-next-action" href={taskWorkspacePath(activeProjectCode, createdTask)}>{createdTask}</a>
        </p>}
        <RelatedTestResults projectCode={activeProjectCode} defectCode={selected.code} />
        <DefectDetail
          defect={selected}
          requirementName={selected.related_requirement_code ? requirementMap.get(selected.related_requirement_code) : undefined}
          reporterName={memberMap.get(selected.reported_by) ?? selected.reported_by}
          memberMap={memberMap} canManage={canManage} canWrite={canWrite} projectCode={activeProjectCode}
          pending={pending || !!retry} error={actionError instanceof Error ? actionError : null}
          onCreateRepair={() => {
            repairMutation.reset();
            transitionMutation.reset();
            setCreatedTask(undefined);
            setRepairDefect(selected);
          }}
          onStartExisting={repair => {
            transitionMutation.reset();
            repairMutation.mutate({ defect: selected, repair });
          }}
          onRetest={() => transitionMutation.mutate({ defect: selected, to: 'retest' })}
          onClose={() => transitionMutation.mutate({ defect: selected, to: 'closed' })}
          onReopen={() => transitionMutation.mutate({ defect: selected, to: 'triaged' })}
          onReject={() => { if (window.confirm(t('确认该问题无需处理？此操作会结束当前缺陷流程。'))) transitionMutation.mutate({ defect: selected, to: 'rejected' }); }}
        />
      </WorkspaceDialog>}
      {mayEdit && project.data && report === 'feature' && <QuickFeatureDialog project={project.data} purpose="defect" retry={retry}
        onClose={() => setReport(null)} onCreated={created => setReport({ featureCode: created.code })} />}
      {mayReport && reportOpen && <ReportDefectDialog features={reportableFeatures} requirements={requirements} retry={retry}
        initialFeatureCode={report.featureCode} loadingRequirements={requirementsQuery.isLoading}
        onClose={() => setReport(null)} onSubmit={reportMutation.mutateAsync} />}
      {editingRepair && <RepairTaskDialog defect={repairDefect} pending={pending} error={repairMutation.error} retry={retry}
        changed={!currentRepair(repairDefect, selected) || !canCreateRepair(selected)}
        onClose={() => { repairMutation.reset(); setRepairDefect(null); }}
        onSubmit={repair => repairMutation.mutate({ defect: repairDefect, repair })} />}
    </main>
  );
}

function RelatedTestResults({ projectCode, defectCode }: { projectCode: string; defectCode: string }) {
  const results = useQuery({
    queryKey: ['defects', projectCode, 'test-results', defectCode],
    queryFn: () => getDefectTestResults(projectCode, defectCode),
  });
  if (results.isPending) return <p role="status" className="mb-3 ui-help">{t('正在查找关联的测试结果…')}</p>;
  const data = results.data;
  if (results.isError || data?.defect_code !== defectCode || data.project_code !== projectCode || !Array.isArray(data.items)) {
    return <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-amber-800">
      <span role="alert">{t('无法读取关联的测试结果。')}</span>
      <button type="button" className="ui-button ui-button-secondary" disabled={results.isFetching}
        onClick={() => void results.refetch()}>{t('重试')}</button>
    </div>;
  }
  if (!data.items.length) return null;
  const links = data.items.map(result =>
    <a key={result.result_code} href={testResultWorkspacePath(projectCode, result.execution_code, result.result_code)}
      className="block min-w-0 break-words rounded-lg px-3 py-2 text-sm text-cyan-900 hover:bg-cyan-100">
      <span className="font-medium underline underline-offset-2">{result.execution_title}</span>{' '}
      <span className="ml-1 text-xs">{t('用例 r{revision}', { revision: result.case_revision })}{data.items.length > 1 && ' · ' + result.case_code}</span>
      <span className="mt-1 block break-words text-xs text-slate-600">{result.tested_version} · {formatDateTime(result.created_at)}</span>
    </a>);
  return <section className="mb-4 rounded-xl border border-cyan-100 bg-cyan-50 px-1 py-2">
    <h3 className="px-3 text-xs font-semibold text-cyan-800">{t('关联的测试结果')}</h3>
    {links[0]}
    {links.length > 1 && <details>
      <summary className="mx-3 cursor-pointer py-1 text-xs font-semibold text-cyan-800">{t('查看其余 {count} 条结果', { count: links.length - 1 })}</summary>
      {links.slice(1)}
    </details>}
    {data.has_more && <p className="ui-help px-3">{t('此处显示最近 10 条关联结果。')}</p>}
  </section>;
}

export function DefectDetail({ defect, requirementName, reporterName, memberMap, canManage, canWrite, projectCode, pending, error, onCreateRepair, onStartExisting, onRetest, onClose, onReopen, onReject }: {
  defect: DefectSummary;
  requirementName?: string;
  reporterName: string;
  memberMap: Map<string, string>;
  canManage: boolean;
  canWrite: boolean;
  projectCode: string;
  pending: boolean;
  error: Error | null;
  onCreateRepair: () => void;
  onStartExisting: (taskCode: string) => void;
  onRetest: () => void;
  onClose: () => void;
  onReopen: () => void;
  onReject: () => void;
}) {
  const status = DEFECT_STATUS[defect.status] ?? DEFECT_STATUS.reported;
  const severity = SEVERITY[defect.severity] ?? SEVERITY.low;
  const completedTask = defect.fix_tasks.some((task) => inCurrentRound(task) && ['verified', 'closed'].includes(task.status));
  const canContinue = canWrite && (defect.status === 'triaged' || (defect.status === 'reported' && canManage));
  const canLink = canContinue && defect.fix_tasks.some(pendingRepair);
  const canAdd = canManage && canWrite && canCreateRepair(defect);
  const replacement = needsReplacement(defect);
  const needsManager = !canManage && !canLink && (['reported', 'triaged', 'retest'].includes(defect.status) || replacement);

  return (
    <div className="@container min-w-0">
      <header className="border-b border-slate-200 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2"><span className={`rounded px-2 py-1 text-[11px] font-bold ${severity.color}`}>{t("严重度：{severity}", { severity: t(severity.label) })}</span><span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ring-1 ${status.color}`}>{t(status.label)}</span><code className="break-all text-[11px] text-slate-500">{defect.code}</code></div>
          </div>
          {defect.fix_tasks.length > 0 && <a href={projectWorkspacePath(projectCode, 'board')} className="ui-button ui-button-secondary">{t("打开任务看板")}</a>}
        </div>
        <DefectLifecycle status={defect.status} />
      </header>

      <div className="grid flex-1 gap-0 @2xl:grid-cols-[minmax(0,1fr)_15rem]">
        <div className="min-w-0 py-4 @2xl:pr-5">
          <DefectReportDetails key={defect.code} defect={defect} />

          {defect.fix_tasks.length > 0 && <section className="mt-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="ui-section-title">{t('修复任务')}</h3>
              <span className="text-xs text-slate-500">{t('任务数量：{count}', { count: defect.fix_tasks.length })}</span>
            </div>
            <div className="mt-3 space-y-3">
              {defect.fix_tasks.map((task) => {
                const taskStatus = STATUS_META[task.status] ?? { label: task.status, color: 'bg-slate-100 text-slate-600' };
                return <article key={task.task_code} className="min-w-0 space-y-2 rounded-xl border border-slate-200 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${taskStatus.color}`}>{t(taskStatus.label)}</span>
                    {defect.round_code && <span className="text-xs font-medium text-slate-600">{t(inCurrentRound(task) ? '本轮修复' : '历史修复')}</span>}
                    <code className="break-all text-xs text-slate-500">{task.task_code}</code>
                  </div>
                  <h4 className="text-sm font-bold [overflow-wrap:anywhere]">
                    <a className="ui-next-action" href={taskWorkspacePath(projectCode, task.task_code)}>{task.title || task.task_code}</a>
                  </h4>
                  <p className="text-xs text-slate-600">{t('负责人：')}{task.assignee_principal_code ? memberMap.get(task.assignee_principal_code) ?? task.assignee_principal_code : t('未分派')} · {formatDate(task.created_at)}</p>
                  {canLink && pendingRepair(task) && <button type="button" disabled={pending} onClick={() => onStartExisting(task.task_code)}
                    className="ui-button ui-button-strong">{t(defect.status === 'reported' ? '确认问题并继续修复' : '关联已有任务并开始修复')}</button>}
                </article>;
              })}
            </div>
          </section>}
          {error && <p role="alert" className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{t("操作失败：")}{t(error.message)}</p>}
        </div>

        <aside className="border-t border-slate-200 bg-slate-50/70 p-4 @2xl:border-l @2xl:border-t-0">
          <h3 className="text-sm font-bold text-slate-900">{t("当前处理")}</h3>
          <p className="mt-1 text-xs leading-5 text-slate-500">{needsManager
            ? t('此阶段由项目负责人或管理员处理。你可以查看修复进展。')
            : canLink ? t('核对已有任务，在对应任务下继续修复。')
              : replacement ? t('暂无有效的修复任务，可为此缺陷补建任务。')
                : actionHint(defect.status, completedTask, canWrite)}</p>
          <div className="mt-4 space-y-2">
            {canAdd && <button type="button" disabled={pending} onClick={onCreateRepair} className="ui-button ui-button-strong ui-button-block">
              {t(replacement ? '补建修复任务' : defect.status === 'reported' ? '确认问题并创建修复任务' : '创建修复任务')}
            </button>}
            {defect.status === 'fixing' && !replacement && canWrite && <button type="button" disabled={pending || !completedTask} onClick={onRetest} className="ui-button ui-button-warning ui-button-block">{t('进入回归验证')}</button>}
            {defect.status === 'retest' && canManage && canWrite && <>
              <button type="button" disabled={pending} onClick={onClose} className="ui-button ui-button-success ui-button-block">{t('回归通过并关闭')}</button>
              <button type="button" disabled={pending} onClick={onReopen} className="ui-button ui-button-danger ui-button-block">{t('回归未通过，重新修复')}</button>
            </>}
            {['reported', 'triaged'].includes(defect.status) && canManage && canWrite &&
              <button type="button" disabled={pending} onClick={onReject} className="ui-button ui-button-danger ui-button-block">{t('标记为无需处理')}</button>}
          </div>
          <dl className="mt-7 space-y-4 border-t border-slate-200 pt-5 text-xs">
            <MetaRow label={t("上报人")} value={reporterName} />
            <MetaRow label={t("上报时间")} value={formatDateTime(defect.reported_at)} />
            <MetaRow label={t("发现版本 / 环境")} value={defect.found_in || t('未填写')} />
            <MetaRow label={t("关联需求")} value={requirementName || defect.related_requirement_code || t('未关联')} title={defect.related_requirement_code ?? undefined} />
          </dl>
        </aside>
      </div>
    </div>
  );
}

function DefectLifecycle({ status }: { status: string }) {
  const steps = [{ id: 'reported', label: t('提交') }, { id: 'triaged', label: t('确认') }, { id: 'fixing', label: t('修复') }, { id: 'retest', label: t('回归') }, { id: 'closed', label: t('关闭') }];
  const activeIndex = Math.max(0, steps.findIndex((step) => step.id === status));
  if (status === 'rejected') return <div className="mt-5 rounded-lg bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-500">{t("该问题已确认无需处理，流程结束。")}</div>;
  return <ol aria-label={t("缺陷处理进度")} className="mt-5 grid grid-cols-5"><>{steps.map((step, index) => <li key={step.id} className="relative text-center"><div className={`absolute left-0 right-0 top-2 h-px ${index <= activeIndex ? 'bg-cyan-500' : 'bg-slate-200'} ${index === 0 ? 'left-1/2' : ''} ${index === steps.length - 1 ? 'right-1/2' : ''}`} /><span className={`relative mx-auto block h-4 w-4 rounded-full border-4 border-white ring-1 ${index <= activeIndex ? 'bg-cyan-600 ring-cyan-600' : 'bg-slate-200 ring-slate-300'}`} /><span className={`mt-1.5 block text-[11px] font-semibold ${index === activeIndex ? 'text-cyan-700' : 'text-slate-400'}`}>{step.label}</span></li>)}</></ol>;
}

export function RepairTaskDialog({ defect, pending, error, changed, retry, onClose, onSubmit }: {
  defect: DefectSummary;
  pending: boolean;
  error: Error | null;
  changed: boolean;
  retry?: () => void;
  onClose: () => void;
  onSubmit: (input: TaskDraftRequest) => void;
}) {
  const [prepare] = useState(createTaskAttempt);
  const [initial] = useState(() => ({
    title: t('修复：{value0}', { value0: defect.title }),
    brief: t("## 缺陷背景\n- 缺陷：{value0}\n- 严重度：{value1}\n- 发现版本 / 环境：{value2}\n\n## 复现与预期\n{value3}\n\n## 交付要求\n修复根因，补充相应回归测试，并在提交时提供覆盖验收标准的自测证据。", { value0: defect.code, value1: t(SEVERITY[defect.severity]?.label ?? defect.severity), value2: defect.found_in || t('未填写'), value3: defectRepairContext(defect) }),
    acceptance: t('按原复现步骤无法再次复现该缺陷，且相关回归测试通过'),
  }));
  const [title, setTitle] = useState(initial.title);
  const [brief, setBrief] = useState(initial.brief);
  const [acceptance, setAcceptance] = useState(initial.acceptance);
  const dirty = title !== initial.title || brief !== initial.brief || acceptance !== initial.acceptance;
  const guard = useDraftGuard(dirty, t('有未保存的修改，确定放弃吗？'));
  const close = () => { if (!pending && guard.confirmDiscard()) onClose(); };
  const disabled = pending || changed || Boolean(retry);
  const valid = Boolean(title.trim() && brief.trim() && acceptance.trim());
  function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || !valid) return;
    onSubmit(prepare({
      feature_code: defect.feature_code,
      requirement_code: defect.related_requirement_code ?? undefined,
      defect_code: defect.code,
      title: title.trim(), brief: brief.trim(), profile: 'builder', source: 'defect-fix',
      acceptance: [{ id: 'AC-1', text: acceptance.trim() }],
    }));
  }
  return <WorkspaceDialog id="repair-task" size="wide" title={t(needsReplacement(defect) ? '补建修复任务' : '创建修复任务')}
    description={t('将创建与缺陷 {code} 关联的任务草稿。请在看板分派执行人。', { code: defect.code })}
    onClose={close} dismissDisabled={pending}
    footer={<div className="space-y-3">
      {retry ? <TaskRefreshWarning retry={retry} /> : changed || error
        ? <p role="alert" className="break-words text-sm text-rose-700">{changed ? t(repairChanged) : error?.message}</p> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={pending} onClick={close}>{t('返回缺陷详情')}</button>
        {!changed && <button type="submit" form="repair-task-form" disabled={disabled || !valid} className="ui-button ui-button-primary">
          {t(pending ? '处理中…' : '创建并关联修复任务')}
        </button>}
      </div>
    </div>}>
    <form id="repair-task-form" onSubmit={submit}>
      <fieldset disabled={disabled} className="min-w-0 space-y-4">
        <Field label={t('任务标题')}><input autoFocus required value={title} onChange={event => setTitle(event.target.value)} className="form-control" /></Field>
        <Field label={t('任务说明')}><textarea required rows={9} value={brief} onChange={event => setBrief(event.target.value)} className="form-control resize-y font-mono text-sm leading-6" /></Field>
        <Field label={t('验收标准')}><textarea required rows={3} value={acceptance} onChange={event => setAcceptance(event.target.value)} className="form-control resize-y" /></Field>
      </fieldset>
    </form>
  </WorkspaceDialog>;
}

function MetaRow({ label, value, title }: { label: string; value: string; title?: string }) { return <div><dt className="text-slate-400">{label}</dt><dd title={title} className="mt-1 font-semibold leading-5 text-slate-700">{value}</dd></div>; }
function StatCard({ label, value, tone }: { label: string; value: number; tone: 'orange' | 'blue' | 'amber' | 'green' }) { const tones = { orange: 'bg-orange-50 text-orange-700 ring-orange-100', blue: 'bg-blue-50 text-blue-700 ring-blue-100', amber: 'bg-amber-50 text-amber-700 ring-amber-100', green: 'bg-emerald-50 text-emerald-700 ring-emerald-100' }; return <div className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 ring-1 ${tones[tone]}`}><p className="text-xs font-semibold opacity-75">{label}</p><p className="text-lg font-bold">{value}</p></div>; }
function actionHint(status: string, completedTask: boolean, canWrite: boolean): string {
  if (status === 'reported') return t('确认这是需要修复的问题，并生成一条有完整上下文的修复任务。');
  if (status === 'triaged') return t('安排新的修复任务，或继续已绑定但尚未开始的任务。');
  if (status === 'fixing') {
    if (!completedTask) return t('跟踪修复任务，完成验收后再进入回归。');
    return t(canWrite ? '修复任务已完成验证，可以开始回归。' : '修复任务已完成验证，等待有写入权限的成员开始回归。');
  }
  if (status === 'retest') return t('根据回归结果关闭缺陷，或重新打开进入下一轮修复。');
  return t('此缺陷流程已经结束。');
}
function formatDate(value: string | null): string { if (!value) return t('时间未知'); const date = new Date(value); return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric' }).format(date); }
function formatDateTime(value: string | null): string { if (!value) return t('时间未知'); const date = new Date(value); return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date); }
