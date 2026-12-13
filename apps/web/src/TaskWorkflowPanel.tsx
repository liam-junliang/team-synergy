import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { applyTaskWorkflowCommand, listMembers, type TaskDetail, type TaskWorkflowCommand } from './api';
import { ApiError } from './apiError';
import { agentFleetWorkspacePath, defectWorkspacePath, taskWorkspacePath } from './workspaceRouting';
import { formatDateTime, t } from './i18n.ts';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import { STATUS_META, taskStatusLabel } from './status';
import { CopyCode } from './SkillShared';
import { refreshTask, TaskSyncBoundary, transientTaskError } from './taskRefresh';
import { webLink } from './webLink';
import { applyTaskWebWorkflow, EXECUTION_HEALTH_LABELS, matchesTaskSnapshot, taskWorkflowQuery, type TaskWebWorkflow } from './taskWebWorkflow';
import { TaskWorkflowActionForm, type WorkflowCommand } from './TaskWorkflowActionForm';

type LegacyWorkflowAction = TaskWorkflowCommand['action'];
type WorkflowAction = WorkflowCommand['action'];
const LIVE_RUN_STATUSES = new Set(['active', 'suspended', 'preparing']);

export function availableTaskWorkflowActions(task: Pick<TaskDetail, 'status' | 'runs'>): LegacyWorkflowAction[] {
  const hasLiveRun = task.runs.some((run) => LIVE_RUN_STATUSES.has(run.status));
  switch (task.status) {
    case 'draft':
    case 'failed':
      return hasLiveRun ? [] : ['assign', 'ready'];
    case 'ready':
    case 'assigned':
      return hasLiveRun ? [] : ['assign'];
    case 'blocked':
      return hasLiveRun ? [] : ['ready'];
    case 'verified':
      return ['close'];
    default:
      return [];
  }
}

const REASON_MESSAGES: Record<string, string> = {
  acceptance_required: '请先编辑任务，补充验收标准。',
  assignee_not_member: '所选成员已无法执行此项目的任务，请重新选择。',
  base_snapshot_mismatch: '任务已更新，请核对最新状态后重新操作。',
  concurrent_modification: '任务已更新，请核对最新状态后重新操作。',
  invalid_transition: '任务已更新，请核对最新状态后重新操作。',
  project_archived: '项目已归档，任务无法修改。',
  project_forbidden: '当前账号没有执行此操作的权限。',
  task_assignee_unchanged: '请改派给另一位项目成员。',
  task_handover_pending: '此任务正在交接，请先处理交接。',
  task_run_active: '任务仍在执行中，请先核对执行记录。',
  task_execution_confirmation_required: '请确认结束仍可能在线的执行。',
  task_review_self: '请由成果作者以外的成员验收。',
  task_review_assigned: '当前已有指定验收人，请等待该成员验收或由负责人改派。',
  task_review_submission_missing: '当前没有可核验的交付记录。',
  task_review_state_invalid: '当前验收状态已变化，请核对后重新操作。',
  task_review_submission_changed: '任务已更新，请核对最新状态后重新操作。',
  task_delivery_state_invalid: '任务已更新，请核对最新状态后重新操作。',
  task_review_replacement_confirmation_required: '请确认结束当前验收尝试并填写更换原因。',
  task_delivery_version_changed: '补证沿用本轮交付链接和校验值。',
  dependency_missing: '任务依赖已失效，请联系项目负责人核对依赖并重新创建任务。',
  claim_dependencies_unsatisfied: '依赖任务尚未完成，暂不能登记交付。',
  acceptance_coverage_incomplete: '验收通过需要覆盖全部验收项。',
  validation_failed: '请核对填写的链接、原因和验收项后重试。',
};

function actionMessage(reason?: string) {
  if (!reason) return undefined;
  if (reason.endsWith('_forbidden')) return t(REASON_MESSAGES[reason] ?? '当前账号没有执行此操作的权限。');
  if (REASON_MESSAGES[reason]) return t(REASON_MESSAGES[reason]);
  return undefined;
}

function panelActions(task: TaskDetail, view: TaskWebWorkflow, canManageWorkflow: boolean, viewerCode?: string): WorkflowAction[] {
  const { execution, delivery } = view;
  const reviewing = delivery?.review_status === 'needs_evidence'
    ? task.status === 'submitted' && delivery.can_return_review && !!viewerCode && delivery.reviewer_code === viewerCode
    : delivery?.can_finish_review;
  const deliveryAction = delivery?.review_status === 'needs_evidence' ? 'supplement_evidence' : 'record_delivery';
  const management = canManageWorkflow ? availableTaskWorkflowActions(task) : [];
  const reassignFirst = delivery?.assignee_unavailable && management.includes('assign');
  return [
    ...(reviewing ? ['finish_review'] as const : []),
    ...(delivery?.can_start_review ? ['start_review'] as const : []),
    ...(execution?.can_recover && !delivery?.can_record_delivery ? ['recover_execution'] as const : []),
    ...(reassignFirst ? management : []),
    ...(delivery?.can_record_delivery ? [deliveryAction] as const : []),
    ...(reassignFirst ? [] : management),
    ...(delivery?.can_assign_review ? ['assign_review'] as const : []),
    ...(execution?.can_recover && delivery?.can_record_delivery ? ['recover_execution'] as const : []),
    ...(execution?.can_release ? ['release_assignment'] as const : []),
  ];
}

function nextStep(task: TaskDetail, actions: WorkflowAction[], delivery: TaskWebWorkflow['delivery'], viewerCode?: string) {
  if (actions.includes('finish_review') && delivery.review_status === 'needs_evidence') {
    return t('等待执行人补证。若复测失败或需要修改交付物，可退回修改。');
  }
  if (actions.includes('finish_review')) return t('逐项核对本轮证据。全部符合才能通过，证据不足可要求补充。');
  if (actions.includes('start_review')) return t('先开始独立验收，再对照验收标准逐项核对交付物和自测证据。');
  if (actions.includes('close')) return t('验收已通过。确认没有遗留问题后关闭任务，解除后续任务的依赖。');
  if (task.status === 'verified') return t('验收已通过。等待项目负责人或管理员关闭任务。');
  if (task.status === 'blocked' && actions.includes('ready')) return t('先核实阻塞原因，解决后再退回待分派。');
  if (delivery.assignee_unavailable) {
    if (actions.includes('supplement_evidence')) return t('执行人已无法继续。请先核实实际测试记录，再代为补充证据。');
    if (actions.includes('assign')) return t('执行人已无法继续。请改派任务，已有成果时也可以核实后代为登记。');
    if (actions.includes('recover_execution')) return t('执行人已无法继续。请先核对原执行记录，再收回执行并重新分派。');
    return t('当前没有可用的执行人，请联系项目负责人协调。');
  }
  if (task.status === 'submitted' && delivery.review_status === 'needs_evidence') {
    if (viewerCode && viewerCode === task.assignee_code && actions.includes('supplement_evidence')) {
      return t('请按验收人的说明补充证据，沿用本轮交付物。复测失败时请联系验收人退回修改。');
    }
    return t('已要求补充证据。执行人补交后，验收人可重新验收。');
  }
  if (task.status === 'submitted' && delivery.reviewer_unavailable) {
    return t(actions.includes('assign_review')
      ? '原验收人已无项目写入权限，请改派其他成员验收。'
      : '原验收人已无项目写入权限，请联系项目管理者改派。');
  }
  if (task.status === 'submitted' && delivery.reviewer_code) return t('任务已交给指定的验收人。请等待验收结果。');
  if (task.status === 'submitted' && actions.includes('assign_review')) return t('请选择成果作者以外的成员独立验收。');
  if (task.status === 'assigned' && viewerCode && task.assignee_code === viewerCode && actions.includes('record_delivery')) {
    return t('你是执行人。代码任务可在本机领取，已有成果可直接登记交付链接、校验值和自测证据。');
  }
  if (task.status === 'assigned' && task.assignee_code && task.assignee_code !== viewerCode) return t('等待执行人领取或登记交付。');
  if (actions.includes('recover_execution')) return t('先确认原执行是否仍在运行，再决定是否收回执行。');
  if (task.status === 'blocked') return t('请核实阻塞原因。问题解决后，由项目负责人或管理员将任务退回待分派。');
  if (task.status === 'failed') return t(actions.includes('assign')
    ? '请核对失败原因和验收说明，确认需要修改的内容后重新分派。'
    : '请核对失败原因和验收说明。等待项目负责人或管理员重新分派任务。');
  if (actions.includes('assign') && task.acceptance.length) return t('指定一位执行人。交付后由另一位成员独立验收。');
  if ((task.status === 'draft' || task.status === 'ready') && !actions.includes('assign')) return t('等待项目负责人或管理员分派任务。');
  if (task.status === 'submitted') return t('等待独立验收。成果作者不能验收自己的交付。');
  return null;
}

export function taskActionReceipt(command: WorkflowCommand) {
  if (command.action === 'finish_review') {
    if (command.result === 'return') return '已退回修改';
    return command.result === 'request_evidence' ? '已请求补充证据' : '已验收';
  }
  return {
    assign: '已分派', ready: '已加入待分派', close: '已关闭',
    recover_execution: '任务执行已收回', release_assignment: '任务分派已收回',
    record_delivery: '已登记交付', supplement_evidence: '已补充自测证据',
    assign_review: '已指派验收', start_review: '人工验收已开始',
  }[command.action];
}

export function focusTaskAction(section: HTMLElement | null, action?: WorkflowAction) {
  if (!section) return;
  const trigger = action && section.querySelector<HTMLElement>(`[data-workflow-action="${action}"]:not(:disabled)`);
  const target = trigger || section;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest' });
}

export function TaskWorkflowPanel({ task, canManageWorkflow, managementActions, viewerCode, returnPath }: {
  task: TaskDetail;
  canManageWorkflow?: boolean;
  managementActions?: ReactNode;
  viewerCode?: string;
  returnPath?: string;
}) {
  const queryClient = useQueryClient();
  const { memberName } = useProjectDisplayNames();
  const [confirmation, setSelection] = useState<{ action: WorkflowAction; snapshot: number } | null>(null);
  const [notice, setNotice] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  const receipt = useRef<HTMLParagraphElement>(null);
  const previous = useRef<WorkflowAction>(undefined);
  useEffect(() => {
    if (confirmation) {
      previous.current = confirmation.action;
      focusTaskAction(panel.current?.querySelector<HTMLElement>('form h3') ?? null);
    } else if (previous.current) {
      if (notice) focusTaskAction(receipt.current);
      else focusTaskAction(panel.current, previous.current);
      previous.current = undefined;
    }
  }, [confirmation, notice]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 10_000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const workflow = useQuery(taskWorkflowQuery(task.code));
  const interrupted = Boolean(workflow.data && transientTaskError(workflow.error));
  useEffect(() => {
    if (workflow.isError && !interrupted) setSelection(null);
  }, [workflow.isError, interrupted]);
  const received = workflow.isSuccess || interrupted ? workflow.data : undefined;
  const stale = Boolean(received && !matchesTaskSnapshot(received, task.base_snapshot));
  const view = stale ? undefined : received;
  const canManage = canManageWorkflow !== false && view?.execution.can_manage === true;
  const actions = view && (workflow.isSuccess || confirmation) ? panelActions(task, view, canManage, viewerCode) : [];
  const management = workflow.isSuccess && canManage ? managementActions : undefined;
  const actionLabels: Record<WorkflowAction, string> = {
    assign: task.status === 'assigned' ? '改派任务' : '分派任务',
    ready: task.status === 'draft' ? '加入待分派' : '退回待分派',
    close: '关闭任务',
    recover_execution: '收回执行',
    release_assignment: '收回分派',
    record_delivery: '登记交付',
    supplement_evidence: '补充证据',
    assign_review: view?.delivery.reviewer_code || view?.delivery.review_requires_confirmation ? '改派验收' : '指派验收',
    start_review: '我来验收',
    finish_review: view?.delivery.review_status === 'needs_evidence' ? '退回修改' : '填写验收结论',
  };
  const members = useQuery({
    queryKey: ['members', task.project_code],
    queryFn: () => listMembers(task.project_code),
    enabled: Boolean(confirmation && (['assign', 'recover_execution', 'assign_review'].includes(confirmation.action)
      || (confirmation.action === 'record_delivery' && view?.execution.can_manage))),
  });
  const eligible = (members.data ?? []).filter((member) => {
    if (!['owner', 'admin', 'member'].includes(member.effective_role ?? member.role)) return false;
    if (confirmation?.action === 'assign' && task.status === 'assigned') return member.code !== task.assignee_code;
    if (confirmation?.action === 'assign_review') return member.code !== view?.delivery.reviewer_code && member.code !== view?.delivery.submission_author_code;
    return true;
  });
  const refresh = () => refreshTask(queryClient, task);
  const mutation = useMutation({
    mutationKey: ['task-action', task.code],
    mutationFn: async (command: WorkflowCommand) => {
      if (command.action === 'assign' || command.action === 'ready' || command.action === 'close') {
        await applyTaskWorkflowCommand(task.code, command);
      } else {
        await applyTaskWebWorkflow(task.code, command as Exclude<WorkflowCommand, TaskWorkflowCommand>);
      }
    },
    onSuccess: async (_, command) => {
      setNotice(taskActionReceipt(command));
      setSelection(null);
      await refresh();
    },
    onError: async () => { await refresh(); },
  });
  function openAction(action: WorkflowAction) {
    mutation.reset();
    setNotice(undefined);
    setSelection({ action, snapshot: task.base_snapshot });
  }

  const execution = view?.execution;
  const delivery = view?.delivery;
  const currentRun = task.runs.find((run) => run.run_code === execution?.run_code);
  const executionBaseline = execution?.git_base || currentRun?.git_base;
  const uri = webLink(delivery?.submission_uri);
  const request = delivery?.review_status === 'needs_evidence' && delivery.review_evidence_code ? delivery : undefined;
  const report = webLink(request?.review_report_uri, true);
  const terminal = ['cancelled', 'closed'].includes(task.status);
  // Execution permissions refer to management actions, not to the assignee or reviewer.
  const reason = delivery?.reason ?? (execution?.reason === 'project_forbidden' ? undefined : execution?.reason);
  const waitingForReview = reason === 'task_review_self' || reason === 'task_review_assigned';
  const recovering = reason === 'task_run_active' && delivery?.assignee_unavailable && actions.includes('recover_execution');
  const blocker = stale ? t('任务已更新，请核对最新状态后重新操作。')
    : delivery?.reason === 'project_forbidden' ? t('你有只读权限。可以查看项目资料和任务进展，需要参与执行时请联系项目负责人。')
    : waitingForReview || recovering ? undefined : actionMessage(reason);
  const hint = workflow.isSuccess && view && !terminal && !blocker ? nextStep(task, actions, view.delivery, viewerCode) : null;
  const unavailable = terminal ? t('此任务已结束，可查看历史记录。')
    : blocker ?? actionMessage(reason) ?? (!view?.execution.can_manage && !canManageWorkflow
      ? t('当前账号在此阶段没有可用的任务操作。') : t('当前状态没有可用操作。'));
  const error = mutation.error instanceof ApiError ? actionMessage(mutation.error.code) : undefined;
  const disabledForCriteria = (action: WorkflowAction) => task.acceptance.length === 0 && ['assign', 'ready', 'record_delivery', 'supplement_evidence'].includes(action);
  const hasActions = actions.length > 0 || Boolean(management);

  return <>
    <header className="min-w-0 px-4 pb-3 pt-2 sm:px-5 sm:pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <CopyCode value={task.code} label={t('复制任务编码')} />
        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${STATUS_META[task.status]?.color ?? 'bg-slate-100 text-slate-700'}`}>
          <span className="sr-only">{t('任务状态')} </span>{t(taskStatusLabel(task.status, delivery))}
        </span>
      </div>
      <h2 className="mt-1 text-balance text-lg font-bold leading-7 text-slate-900 [overflow-wrap:anywhere] sm:text-xl">{task.title}</h2>
      <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs leading-5 text-slate-500">
        <div className="flex min-w-0 gap-2"><dt className="shrink-0">{t('执行人')}</dt>
          <dd className="font-medium text-slate-800 [overflow-wrap:anywhere]">{task.assignee_code ? memberName(task.assignee_code) : t('未分派')}</dd></div>
        <div className="flex gap-2"><dt>{t('快照')}</dt><dd className="font-mono text-slate-700">#{task.base_snapshot}</dd></div>
        {task.defect_code && <div className="flex min-w-0 gap-2"><dt className="sr-only">{t('缺陷')}</dt>
          <dd><a className="ui-next-action" href={defectWorkspacePath(task.project_code, task.defect_code)}>
            {t('查看缺陷报告')} →
          </a></dd></div>}
      </dl>
    </header>
    <section ref={panel} tabIndex={-1} aria-label={t('任务操作')} className="space-y-3 border-t border-slate-200 px-4 py-3 focus:outline-none sm:px-5">
      {notice && <p ref={receipt} tabIndex={-1} role="status" className="scroll-mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-900 focus:outline-none">{t(notice)}</p>}
      {(execution?.run_code || delivery?.submission_code || delivery?.reviewer_code || delivery?.review_reason) && (
        <dl className="grid min-w-0 gap-x-6 gap-y-2 rounded-lg bg-slate-50 px-3 py-2 text-xs sm:grid-cols-2">
          {execution?.run_code && <div className="min-w-0">
            <dt className="font-medium text-slate-700">{t(EXECUTION_HEALTH_LABELS[execution.execution_health])}</dt>
            <dd className="break-all text-slate-600"><code>{execution.run_code}</code></dd>
            {execution.last_heartbeat_at && <dd className="text-slate-500">{t('最后心跳 {time}', { time: formatDateTime(execution.last_heartbeat_at) })}</dd>}
            {executionBaseline && <dd className="break-all text-slate-500">{t('执行基线 {revision}', { revision: executionBaseline })}</dd>}
            {execution.lease_expires_at && <dd className="text-slate-500">{t('执行租约到期 {time}', { time: formatDateTime(execution.lease_expires_at) })}</dd>}
          </div>}
          {delivery?.submission_code && <div className="min-w-0">
            <dt className="font-medium text-slate-700">{t('本轮交付')}</dt>
            <dd className="break-all text-slate-600"><code>{delivery.submission_code}</code> {uri && <a href={uri}
              target="_blank" rel="noreferrer" className="font-medium text-cyan-700 underline">{t('打开交付链接')}</a>}</dd>
            {delivery.submission_author_code && <dd className="break-words text-slate-500">{t('成果作者 {name}', { name: memberName(delivery.submission_author_code) })}</dd>}
            {delivery.submission_registrar_code && <dd className="break-words text-slate-500">{t('登记人 {name}', { name: memberName(delivery.submission_registrar_code) })}</dd>}
          </div>}
          {delivery?.reviewer_code && <div className="min-w-0">
            <dt className="font-medium text-slate-700">{t('验收人')}</dt>
            <dd className="break-words text-slate-600">{memberName(delivery.reviewer_code)}</dd>
            {delivery.reviewer_unavailable && <dd className="text-amber-800">{t('需要改派验收人')}</dd>}
          </div>}
          {(delivery?.review_reason || request) && <div className="min-w-0 space-y-1 sm:col-span-2">
            <dt className="font-medium text-slate-700">{t(request ? '本轮补证要求' : '最近验收说明')}</dt>
            {delivery?.review_reason && <dd className="max-h-44 overflow-auto whitespace-pre-wrap text-slate-600 [overflow-wrap:anywhere]">{delivery.review_reason}</dd>}
            {request && <dd className="flex flex-wrap items-baseline gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
              <span>{t('证据编码')} <code>{request.review_evidence_code}</code></span>
              {report && <a href={report} target="_blank" rel="noreferrer" className="ui-next-action">{t('打开验收报告')} ↗</a>}
            </dd>}
            {!!request?.review_acceptance_refs?.length && <dd className="flex max-h-28 flex-wrap gap-1 overflow-auto">
              {request.review_acceptance_refs.map(ref => <code key={ref} className="rounded bg-amber-50 px-1 text-amber-900 [overflow-wrap:anywhere]">{ref}</code>)}
            </dd>}
          </div>}
        </dl>
      )}
      {confirmation ? <TaskSyncBoundary retry={interrupted ? () => void workflow.refetch() : undefined}>
        <TaskWorkflowActionForm key={`${confirmation.action}:${confirmation.snapshot}`}
        task={task} workflow={view} action={confirmation.action} label={t(actionLabels[confirmation.action])} snapshot={confirmation.snapshot}
        members={eligible} membersStatus={members.status} pending={mutation.isPending} viewerCode={viewerCode}
        stale={stale || confirmation.snapshot !== task.base_snapshot || !actions.includes(confirmation.action)}
        error={mutation.error ? (error ?? t('暂时无法确认操作结果，请核对任务状态后重试。')) : undefined}
        onBack={() => { mutation.reset(); setSelection(null); }} onSubmit={(command) => mutation.mutate(command)} />
      </TaskSyncBoundary>
        : <>
          {workflow.isError && !terminal && <p role="alert" className="ui-help">
            {t('暂时无法加载任务操作，请稍后重试。')} <button type="button" className="ui-next-action" onClick={() => void workflow.refetch()}>{t('重试')}</button>
          </p>}
          {hint && <p className="rounded-lg bg-cyan-50 px-3 py-2 text-sm leading-6 text-cyan-950">
            {hint}
            {task.status === 'assigned' && viewerCode && task.assignee_code === viewerCode && actions.includes('record_delivery') &&
              <a className="ui-next-action ml-1" href={agentFleetWorkspacePath({
                projectCode: task.project_code, agentReturnPath: returnPath ?? taskWorkspacePath(task.project_code, task.code),
              }, { drawer: 'connect', setup: 'local' })}>{t('本机领取指引')} →</a>}
          </p>}
          {hasActions && <div className="flex flex-wrap items-center gap-2">
            {actions.map((action, index) => (
              <button key={action} data-workflow-action={action} type="button" onClick={() => openAction(action)}
                className={`ui-button ${index === 0 ? 'ui-button-primary' : 'ui-button-secondary'}`}
                disabled={disabledForCriteria(action) || mutation.isPending}>
                {t(actionLabels[action])}
              </button>
            ))}
            {management}
          </div>}
          {actions.some(disabledForCriteria) && <p className="text-xs text-slate-600">{t('请先编辑任务，补充验收标准。')}</p>}
          {stale && !workflow.isError && <p role="status" className="text-sm text-amber-800">
            {blocker}{' '}
            <button type="button" className="ui-next-action" onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ['task', task.code] });
              void workflow.refetch();
            }}>{t('重新同步')}</button>
          </p>}
          {!stale && !hasActions && !hint && (!workflow.isError || terminal) && <p className="text-sm text-slate-600">
            {workflow.isPending ? t('正在核对可用任务操作…') : unavailable}
          </p>}
          {hasActions && blocker && !terminal && <p className="text-xs text-slate-600">{blocker}</p>}
        </>}
    </section>
  </>;
}
