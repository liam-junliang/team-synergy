import { useQuery } from '@tanstack/react-query';
import type { ProjectDeliveryBrief } from '../../../packages/contracts/src/task-web-workflow';
import { fetchEnvelope, type ProjectSummary } from './api';
import { pendingThreadQuery } from './agentNetworkApi';
import { AgentStarter } from './AgentStarter';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { canProject } from './projectManagement';
import { STATUS_META, taskProgress, taskStatusLabel } from './status';
import {
  agentCollabWorkspacePath, agentFleetWorkspacePath, agentMemoryWorkspacePath, agentSessionWorkspacePath, projectWorkspacePath,
  requirementWorkspacePath, taskBoardPath, taskWorkspacePath,
} from './workspaceRouting';

function nextAction(item: ProjectDeliveryBrief['items'][number]) {
  if (item.needs_evidence) return t('补充证据');
  if (item.responsibility === 'coordination') {
    if (item.assignee_unavailable) return t(item.status === 'assigned' ? '改派任务' : '核对执行');
    if (item.reviewer_unavailable) return t('改派验收');
    if (item.status === 'blocked') return t('处理阻塞');
    if (item.status === 'failed') return t('安排返工');
    return t(item.status === 'verified' ? '关闭任务' : item.status === 'submitted' ? '安排验收' : '分派任务');
  }
  if (item.responsibility === 'review') return t('核对证据');
  return t(item.status === 'blocked' || item.status === 'failed' ? '查看原因' : '查看任务');
}

export function ProjectDeliveryPanel({ project, viewerCode }: { project: ProjectSummary; viewerCode: string }) {
  useLocale();
  const projectCode = project.code;
  const context = { projectCode, agentReturnPath: projectWorkspacePath(projectCode) };
  const pending = useQuery(pendingThreadQuery(viewerCode, projectCode));
  const delivery = useQuery({
    queryKey: ['project-delivery-brief', projectCode, viewerCode],
    queryFn: ({ signal }) => fetchEnvelope<ProjectDeliveryBrief>(`/projects/${encodeURIComponent(projectCode)}/delivery-brief`, { signal, cache: 'no-store' }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  });
  const data = delivery.isSuccess && delivery.data.project_code === projectCode ? delivery.data : undefined;
  const count = pending.isSuccess ? pending.data.thread_count : undefined;
  const sessions = pending.isSuccess ? pending.data.session_count ?? 0 : 0;
  return <section className="ui-surface mb-5" aria-label={t('项目工作概览')}>
    <div className="grid min-w-0 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,34%)]">
      <div className="min-w-0 px-4 py-4 sm:px-5">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="ui-section-title">{t('我的待办')}</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            {data && data.total > 0 && <><a className="ui-context-action" href={taskBoardPath(projectCode, 'execution')}>{t('我的执行')} <strong>{data.my_execution_count}</strong></a>
              <a className="ui-context-action" href={taskBoardPath(projectCode, 'review')}>{t('我的验收')} <strong>{data.my_review_count}</strong></a>
              {canProject(project, 'manage') && <a className="ui-context-action" href={taskBoardPath(projectCode, 'coordination')}>{t('我的管理待办')} <strong>{data.my_coordination_count}</strong></a>}
            </>}
            <button type="button" title={t('刷新待办')} aria-label={t('刷新待办')} disabled={delivery.isFetching || pending.isFetching}
              onClick={() => { void delivery.refetch(); void pending.refetch(); }} className="ui-icon-button">
              <svg className={delivery.isFetching ? 'motion-safe:animate-spin' : undefined} viewBox="0 0 20 20" width="16" height="16" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M16.5 8a7 7 0 1 0 0 4M16.5 3.5V8H12" />
              </svg>
            </button>
          </div>
        </header>
        {delivery.isPending ? <p className="py-6 text-sm text-slate-500" role="status">{t('正在读取待办…')}</p>
          : !data ? <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
            {t('暂时无法读取待办。')}<button type="button" onClick={() => void delivery.refetch()} className="ui-button ui-button-secondary">{t('重试')}</button>
            <a className="ui-next-action" href={taskBoardPath(projectCode)}>{t('打开任务看板')}</a>
          </div>
          : data.items.length ? <ul className="mt-2 divide-y divide-slate-100">
            {data.items.map(item => <li key={item.task_code}>
              <a className="group -mx-2 flex items-center gap-2 rounded-lg px-2 py-2.5 hover:bg-slate-50 focus-visible:outline-cyan-600 sm:gap-3"
                href={taskWorkspacePath(projectCode, item.task_code, item.responsibility)}>
                <span className={`shrink-0 rounded-md px-2 text-xs font-medium leading-6 ${STATUS_META[item.status]?.color ?? 'bg-slate-100 text-slate-700'}`}>
                  {t(taskStatusLabel(item.status, item))}
                </span>
                <span className="min-w-0 flex-1 break-words text-sm font-medium leading-5 text-slate-800 group-hover:text-cyan-800">{item.title}</span>
                <span className="shrink-0 text-xs text-slate-600">{nextAction(item)}</span>
                <span className="text-cyan-700" aria-hidden="true">→</span>
              </a>
            </li>)}
          </ul> : <StartWork project={project} data={data} />}
        {data && data.my_execution_count + data.my_review_count + data.my_coordination_count > data.items.length &&
          <p className="ui-help mt-1">{t('已列出优先级最高的 {count} 项，按待办类型查看全部。', { count: data.items.length })}</p>}
        {count !== undefined && count > 0 && <a className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold leading-5 text-amber-900 hover:bg-amber-100"
          href={agentCollabWorkspacePath(context, { scope: 'pending' })}>
          {t('{count} 条待处理协作', { count })}<span>{t('前往处理')} <span aria-hidden="true">→</span></span>
        </a>}
        {sessions > 0 && <a className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold leading-5 text-amber-900 hover:bg-amber-100"
          href={agentSessionWorkspacePath(context, { filter: 'pending' })}>
          {t('{count} 场工作会话待处理', { count: sessions })}<span>{t('前往处理')} <span aria-hidden="true">→</span></span>
        </a>}
        {pending.isError && <p role="alert" className="ui-help mt-2">{t('协作待办暂不可用。')} <button type="button" onClick={() => void pending.refetch()} className="ui-next-action">{t('重试')}</button></p>}
      </div>
      <aside className="min-w-0 rounded-b-2xl border-t border-slate-200 bg-slate-50/80 p-4 sm:p-5 lg:rounded-l-none lg:rounded-r-2xl lg:border-l lg:border-t-0">
        {data && data.total > 0 && <DeliveryProgress data={data} />}
        <h2 className="ui-section-title">{t('与 Agent 协作')}</h2>
        <p className="ui-help mt-1">{t('首次使用先连接。已有连接可以直接复制只读指令。')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <a href={agentFleetWorkspacePath(context, { drawer: 'connect' })} className="ui-button ui-button-secondary">{t('接入 Agent')}</a>
          <a href={agentMemoryWorkspacePath(context, { view: 'projects' })} className="ui-button ui-button-secondary">{t('项目记忆')}</a>
        </div>
        <details className="mt-3">
          <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('给 Agent 一条指令')}</summary>
          <div className="mt-3"><AgentStarter projectCode={projectCode} returnPath={context.agentReturnPath} /></div>
        </details>
      </aside>
    </div>
  </section>;
}

function StartWork({ project, data }: { project: ProjectSummary; data: ProjectDeliveryBrief }) {
  const writable = canProject(project, 'write');
  const empty = data.total === 0;
  const { active, complete } = taskProgress(data);
  const heading = empty ? writable ? '从第一项交付开始' : '还没有任务'
    : !active ? '全部任务已取消' : complete ? '本轮任务交付已完成' : '目前没有分给你的待办';
  const help = complete ? '可以回看交付物和验收记录，或到项目经验中查看团队积累的方法。'
    : !writable ? '你有只读权限。可以查看项目资料和任务进展，需要参与执行时请联系项目负责人。'
    : empty && !canProject(project, 'manage') ? '写下任务目标和验收标准，提交临时任务草稿，请项目负责人或管理员分派。'
    : empty ? '写下任务目标和验收标准，创建草稿后分派给执行人。团队可在提交证据后独立验收。'
    : !active ? '历史任务仍可在看板查看。需要继续工作时，可以从需求清单开始。'
    : '从看板查看未分派的任务，或打开需求清单了解下一步。';
  return <div className="py-4 sm:py-6">
    <h3 className="text-sm font-semibold text-slate-800">{t(heading)}</h3>
    <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-600">{t(help)}</p>
    <div className="mt-4 flex flex-wrap gap-2">
      {complete && <>
        <a className="ui-button ui-button-primary" href={taskBoardPath(project.code)}>{t('查看交付记录')}</a>
        <a className="ui-button ui-button-secondary" href={agentMemoryWorkspacePath({ projectCode: project.code,
          agentReturnPath: projectWorkspacePath(project.code) }, { view: 'experiences' })}>{t('项目经验')}</a>
      </>}
      {writable && <a className={`ui-button ${complete ? 'ui-button-secondary' : 'ui-button-primary'}`}
        href={taskBoardPath(project.code, 'all', { create: 'task' })}>{t(empty ? '创建第一个任务' : '新建任务')}</a>}
      {!writable && !complete && <a className="ui-button ui-button-secondary" href={projectWorkspacePath(project.code, 'documents')}>{t('查看项目资料')}</a>}
      {!complete && <a className="ui-button ui-button-secondary" href={requirementWorkspacePath(project.code, { tab: 'checklist' })}>{t('需求清单')}</a>}
    </div>
  </div>;
}

function DeliveryProgress({ data }: { data: ProjectDeliveryBrief }) {
  const { active, percent, complete } = taskProgress(data);
  return <div className="mb-4 flex items-center gap-4 border-b border-slate-200 pb-4">
    {percent !== null && <div className="relative grid h-[76px] w-[76px] shrink-0 place-items-center" role="progressbar"
      aria-label={t('任务完成率')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <svg aria-hidden="true" viewBox="0 0 72 72" className="absolute inset-0 -rotate-90" fill="none" strokeWidth="6">
        <circle cx="36" cy="36" r="31" stroke="currentColor" className="text-slate-200" />
        {percent > 0 && <circle cx="36" cy="36" r="31" stroke="currentColor" pathLength="100" strokeDasharray={percent + ' 100'} strokeLinecap="round" className="text-cyan-700" />}
      </svg>
      <span className="text-base font-semibold tabular-nums text-slate-950">{percent}%</span>
    </div>}
    <div className="min-w-0">
      <h2 className="ui-section-title">{t('项目进度')}</h2>
      {active > 0 && <p className="mt-1 text-sm text-slate-700">{t('已关闭 {closed} / {total} 项', { closed: data.closed, total: active })}</p>}
      {data.cancelled > 0 && <p className="ui-help">{t('不含 {count} 项已取消任务', { count: data.cancelled })}</p>}
      {active > 0 && !complete && <div className="flex flex-wrap gap-x-3 text-xs leading-5">
        <span className="text-slate-600">{t('阻塞或失败 {count}', { count: data.blocked + data.failed })}</span>
        <span className="text-slate-600">{t('待验收 {count}', { count: data.submitted })}</span>
        <a className="ui-next-action" href={taskBoardPath(data.project_code, 'attention')}>{t('需处理')} →</a>
      </div>}
    </div>
  </div>;
}
