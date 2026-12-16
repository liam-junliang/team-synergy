import { WorkspaceNavLinks } from './WorkspaceNavLinks';
import { AdminNavigation } from './AdminNavigation';
import { AccountSettings } from './AccountClosurePanel';
import { AccountMenu } from './AccountMenu';
import { pendingThreadQuery } from './agentNetworkApi';
import { useProjectAccess } from './useProjectAccess';
import { t, getLocale, formatDateTime } from './i18n.ts';
import { useLocale } from './useLocale';
import LanguageSwitcher from './LanguageSwitcher';
import { ProjectSwitcher } from './ProjectSwitcher';
import { QueryClientProvider, skipToken, useIsMutating, useQuery } from '@tanstack/react-query';
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { getProject, listFeatures, listMembers, listTasks, getTask, listenForSessionChanges, logoutWebSession, restoreWebSession, taskHistory, type AuthUser, type Feature, type Member, type TaskDetail as TaskDetailData, type TaskSummary } from './api';
import { canProject } from './projectManagement';
import { ProjectSyncBoundary, TaskRefreshWarning, TaskSyncBoundary, transientTaskError } from './taskRefresh';
import { ApiError } from './apiError';
import { DialogLayer } from './DialogLayer';
import { STATUS_META, BOARD_COLUMNS, PROFILE_META, SOURCE_META, isStale, taskProgress, taskStatusLabel } from './status';
import { AGENT_WORKSPACE_TABS, LIBRARY_WORKSPACE_TABS, agentCollabWorkspacePath, agentSessionWorkspacePath, agentWorkspacePath, defectWorkspacePath, safeAgentReturnPath, projectWorkspacePath, taskBoardPath, taskWorkspacePath, workspacePathAfterLogin, type BoardFocus, type ProjectSection, type WorkspaceRoute } from './workspaceRouting';
import { listenWorkspaceNavigation, navigateWorkspace, prepareWorkspaceNavigation, readWorkspaceRoute } from './workspaceNavigation';
import { LoginPage, SessionUnavailable } from './LoginPage';
import { SignInPanel, WorkspaceMark } from './SignInPanel';
import { PasswordChangePage } from './PasswordChangePage';
import { ProjectDisplayNamesProvider, useProjectDisplayNames } from './ProjectDisplayNames';
import { summarizeTaskBrief } from './taskCardSummary';
import { DEFAULT_TASK_BOARD_FILTERS, filterBoardTasks, sortBoardTasks, type TaskBoardFilters } from './taskBoardFilters';
import { PersonSearchSelect } from './PersonSearchSelect';
import { createWebQueryClient, TASK_BOARD_REFRESH_INTERVAL_MS } from './queryPolicy';
import { EXECUTION_HEALTH_LABELS, getProjectTaskWorkflow, matchesTaskSnapshot, taskWorkflowQuery, type TaskWebWorkflowSummary } from './taskWebWorkflow';

const ProjectRepositoriesDialog = lazy(() => import('./ProjectRepositoriesDialog').then(module => ({ default: module.ProjectRepositoriesDialog })));
const TaskDraftDialog = lazy(() => import('./TaskDraftDialog').then(module => ({ default: module.TaskDraftDialog })));
const TaskManagementForm = lazy(() => import('./TaskManagementForm').then(module => ({ default: module.TaskManagementForm })));
const TaskDetail = lazy(() => import('./TaskDetail').then((module) => ({ default: module.TaskDetail })));
const RequirementsWorkbench = lazy(() => import('./RequirementsWorkbench').then((module) => ({ default: module.RequirementsWorkbench })));
const DesignWorkbench = lazy(() => import('./DesignWorkbench').then((module) => ({ default: module.DesignWorkbench })));
const ProjectPlanWorkbench = lazy(() => import('./ProjectPlanWorkbench').then((module) => ({ default: module.ProjectPlanWorkbench })));
const DefectsWorkbench = lazy(() => import('./DefectsWorkbench').then((module) => ({ default: module.DefectsWorkbench })));
const TestingWorkbench = lazy(() => import('./TestingWorkbench').then((module) => ({ default: module.TestingWorkbench })));
const AdminWorkspace = lazy(() => import('./AdminWorkspace').then((module) => ({ default: module.AdminWorkspace })));
const TeamsWorkspace = lazy(() => import('./TeamsWorkspace').then((module) => ({ default: module.TeamsWorkspace })));
const ProjectDocumentsWorkbench = lazy(() => import('./ProjectDocumentsWorkbench').then((module) => ({ default: module.ProjectDocumentsWorkbench })));
const ProjectHandoversWorkbench = lazy(() => import('./ProjectHandoversWorkbench').then((module) => ({ default: module.ProjectHandoversWorkbench })));
const ProjectWorkspace = lazy(() => import('./ProjectWorkspace').then((module) => ({ default: module.ProjectWorkspace })));
const AgentWorkspace = lazy(() => import('./AgentWorkspace').then((module) => ({ default: module.AgentWorkspace })));
const CodeUnderstandingWorkbench = lazy(() => import('./CodeUnderstandingWorkbench').then((module) => ({ default: module.CodeUnderstandingWorkbench })));

const TASK_CARD_BRIEF_STYLE: CSSProperties = {
  display: '-webkit-box',
  overflow: 'hidden',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
};

/**
 * 项目任务看板（TASK-112/219）：
 * - 独立路径页面（/projects/:code/...），支持直达、刷新与前进后退
 * - 看板卡片按 Feature 阶段分组
 * - 任务详情点击后弹窗（不占用版面）
 * - 数据源：core-api（CLI/Agent 经 HTTP 同步的状态即时可见，10s 轮询）
 */

// ---- 轻量 History API 路由（不引入路由库） ----
const AGENT_TAB_LABELS = { collab: '协作记录', fleet: '我的 Agent', skills: '技能库', plugins: '插件市场', memory: '记忆' };

export const PROJECT_VIEWS: Array<{ id: ProjectSection; label: string }> = [
  { id: 'overview', label: '项目' },
  { id: 'documents', label: '文档' },
  { id: 'understanding', label: '规格' },
  { id: 'plan', label: '计划' },
  { id: 'requirements', label: '需求' },
  { id: 'design', label: '设计' },
  { id: 'board', label: '任务' },
  { id: 'testing', label: '测试' },
  { id: 'defects', label: '缺陷' },
  { id: 'handovers', label: '交接' },
];

function useWorkspaceRoute(): WorkspaceRoute {
  const [route, setRoute] = useState<WorkspaceRoute>(() => readWorkspaceRoute(window.location));
  useEffect(() => listenWorkspaceNavigation(setRoute), []);
  return route;
}

/** 错误边界：单个页面崩溃不影响导航（TASK-219 AC-5 防御） */
function ErrorBoundary({ children }: { children: ReactNode }) {
  const [error, setError] = useState<Error | null>(null);
  if (error) return <PageError error={error} onRetry={() => setError(null)} />;
  return <CatchBoundary onError={setError}>{children}</CatchBoundary>;
}

export function PageError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  // React.lazy caches the failed import. Reload the document only on request to get the current asset URLs.
  const assetFailed = error.name === 'ChunkLoadError'
    || /^Unable to preload CSS for /i.test(error.message)
    || /^(?:Failed to fetch|error loading) dynamically imported module\b/i.test(error.message)
    || /^Importing a module script failed\b/i.test(error.message)
    || /^Loading (?:CSS )?chunk \S+ failed\b/i.test(error.message);
  if (assetFailed) {
    return (
      <main className="flex min-h-0 flex-1 overflow-auto p-4 sm:p-8">
        <div className="ui-surface m-auto w-full max-w-md p-6 text-center sm:p-8">
          <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-cyan-50 text-cyan-700" aria-hidden="true">
            <svg className="size-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 12A9 9 0 0 0 5.6 5.6L3 8m0-5v5h5M3 12a9 9 0 0 0 15.4 6.4L21 16m0 5v-5h-5" />
            </svg>
          </div>
          <div role="alert">
            <h1 className="ui-page-title">{t('页面需要刷新')}</h1>
            <p className="ui-page-description mt-2 text-balance">{t('部分资源未能加载，系统可能刚刚更新。')}<br />{t('刷新后会回到当前页面。')}</p>
          </div>
          <button type="button" onClick={() => window.location.reload()} className="ui-button ui-button-primary ui-button-roomy mt-5">{t('刷新页面')}</button>
        </div>
      </main>
    );
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="text-sm font-semibold text-rose-700">{t("页面渲染出错")}</div>
      <pre className="max-w-full overflow-auto rounded-lg bg-slate-100 p-3 text-left text-xs text-slate-600">{error.message}</pre>
      <button type="button" onClick={onRetry} className="ui-button ui-button-secondary ui-button-compact">{t("重试")}</button>
    </div>
  );
}

class CatchBoundary extends Component<{ onError: (e: Error) => void; children: ReactNode }> {
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.props.children;
  }
}

export function TaskCard({ task, onSelect, workflow }: {
  task: TaskSummary;
  onSelect: () => void;
  workflow?: TaskWebWorkflowSummary;
}) {
  const meta = STATUS_META[task.status] ?? { label: task.status, color: 'bg-slate-200' };
  const { memberName } = useProjectDisplayNames();
  const assignee = task.assignee_code ? memberName(task.assignee_code) : null;
  const review = task.status === 'submitted';
  const running = ['running', 'self_tested', 'blocked'].includes(task.status);
  const reviewing = review && workflow?.review_status === 'in_progress' && !workflow.reviewer_unavailable;
  const needsEvidence = review && workflow?.review_status === 'needs_evidence';
  const showReviewer = review && !needsEvidence;
  const reviewer = showReviewer && workflow?.reviewer_code ? memberName(workflow.reviewer_code) : null;
  const statusLabel = taskStatusLabel(task.status, workflow);
  const briefSummary = summarizeTaskBrief(task.brief);
  const taskTime = task.status === 'closed'
    ? task.completed_at ?? task.created_at
    : task.status === 'cancelled'
      ? task.cancelled_at ?? task.created_at
      : (running ? workflow?.last_heartbeat_at : review ? workflow?.submitted_at : undefined) ?? task.created_at;
  const taskTimeLabel = task.status === 'closed' ? t("完成") : task.status === 'cancelled' ? t("取消")
    : running && workflow?.last_heartbeat_at ? t('最近心跳') : review && workflow?.submitted_at ? t('提交') : t("创建");
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-label={t("查看任务：{p0}", { p0: task.title })}
      className="group flex w-full min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border border-slate-200 bg-white p-3 text-left shadow-sm transition hover:border-cyan-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2"
    >
      <span className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
        <span className="min-w-0">
          <span className="block max-w-full text-sm font-semibold leading-5 text-slate-800 [overflow-wrap:anywhere] group-hover:text-cyan-800">
            {task.title}
          </span>
          {briefSummary && (
            <span className="mt-1.5 block text-xs leading-5 text-slate-500 [overflow-wrap:anywhere]" style={TASK_CARD_BRIEF_STYLE}>
              {briefSummary}
            </span>
          )}
        </span>
        <span
          title={t(statusLabel)}
          className={`inline-flex max-w-[7rem] shrink-0 items-center self-start truncate whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold leading-4 ${meta.color}`}
        >
          {t(statusLabel)}
        </span>
      </span>

      <span className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-slate-500">
        <code title={t("任务编码：{p0}", { p0: task.code })} className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-400">{task.code}</code>
        <span>{t(PROFILE_META[task.profile] ?? task.profile)}</span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>{t(SOURCE_META[task.source] ?? task.source)}</span>
      </span>

      <span className="flex w-full min-w-0 items-center gap-2 border-t border-slate-100 pt-2">
        <span className="min-w-0 flex-1 truncate text-xs text-slate-500" title={(showReviewer ? reviewer : assignee) ?? undefined}>
          {showReviewer ? (reviewer ? t('验收人 {name}', { name: reviewer }) : t('未指定验收人'))
            : assignee ? <>{t("执行人 ")}<strong className="font-semibold text-slate-600">{assignee}</strong></> : t("未分派")}
        </span>
        {taskTime && (
          <time dateTime={taskTime} title={formatDateTime(taskTime)} className="shrink-0 text-[10px] tabular-nums text-slate-400">
            {taskTimeLabel} {new Intl.DateTimeFormat(getLocale(), { month: '2-digit', day: '2-digit' }).format(new Date(taskTime))}
          </time>
        )}
      </span>
      {running && workflow && workflow.execution_health !== 'active' && (
        <span className="text-xs text-amber-800">{t(EXECUTION_HEALTH_LABELS[workflow.execution_health])}</span>
      )}
      {workflow?.assignee_unavailable && <span className="text-xs text-amber-800">{t('需协调执行人')}</span>}
      {review && workflow?.reviewer_unavailable && <span className="text-xs text-amber-800">{t('需要改派验收人')}</span>}
      {review && workflow?.execution_health === 'expired' && <span className="text-xs text-amber-800">{t('验收执行租约已过期')}</span>}
      {reviewing && isStale(workflow?.review_updated_at ?? undefined) && <span className="text-xs text-amber-800">{t('验收超过 24 小时无更新')}</span>}
    </button>
  );
}

type BoardSummaryColumn = {
  id: string;
  title: string;
  count: number;
};

const BOARD_STAGE_COLORS: Record<string, string> = {
  backlog: 'bg-slate-400',
  todo: 'bg-indigo-500',
  doing: 'bg-blue-500',
  review: 'bg-amber-500',
  done: 'bg-emerald-500',
};

export function BoardInsights({
  total,
  completed,
  columns,
  updatedAt,
  isFetching,
}: {
  total: number;
  completed: number;
  columns: BoardSummaryColumn[];
  updatedAt: number;
  isFetching: boolean;
}) {
  const cancelled = columns.find(column => column.id === 'cancelled')?.count ?? 0;
  const { active, percent: completionRate } = taskProgress({ total, cancelled, closed: completed });
  const updatedDate = updatedAt > 0 ? new Date(updatedAt) : null;
  const updatedLabel = updatedDate
    ? new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit', hour12: false }).format(updatedDate)
    : t("等待首次同步");

  return (
    <aside aria-label={t("看板交付概览")} className="mb-4 grid items-start gap-3 lg:grid-cols-3">
      <section className="overflow-hidden rounded-2xl bg-slate-900 p-4 text-white shadow-sm">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-bold tracking-[0.16em] text-cyan-300">{t("交付概览")}</p>
            <p className="mt-1 text-xs text-slate-400">{t("团队任务完成进度")}</p>
          </div>
          {completionRate !== null && <span className="rounded-full bg-cyan-400/15 px-2.5 py-1 text-xs font-bold text-cyan-200">{completionRate}%</span>}
        </div>
        {completionRate === null ? <p className="mt-6 text-sm">{t(cancelled ? '全部任务已取消' : '还没有任务')}</p> : <>
        <div className="mt-6 flex items-end gap-1.5">
          <strong className="text-4xl font-bold tracking-tight">{completed}</strong>
          <span className="mb-1 text-sm text-slate-400">/ {active}{t(" 已完成")}</span>
        </div>
        <div
          role="progressbar"
          aria-label={t("任务完成率")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={completionRate}
          className="mt-4 h-1.5 overflow-hidden rounded-full bg-white/10"
        >
          <div className="h-full rounded-full bg-cyan-400 transition-[width]" style={{ width: `${completionRate}%` }} />
        </div>
        </>}
      </section>

      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-800">{t("阶段分布")}</h2>
            <p className="mt-0.5 text-[11px] text-slate-400">{t("当前任务所处阶段")}</p>
          </div>
          <span className="rounded-md bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-500">{t('阶段：{count}', { count: columns.length })}</span>
        </div>
        <div className="mt-4 space-y-3">
          {columns.map((column) => {
            const share = total === 0 ? 0 : Math.round((column.count / total) * 100);
            const color = BOARD_STAGE_COLORS[column.id] ?? 'bg-slate-400';
            return (
              <div key={column.id}>
                <div className="mb-1.5 flex items-center justify-between gap-3 text-xs">
                  <span className="flex min-w-0 items-center gap-2 text-slate-600">
                    <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${color}`} />
                    <span className="truncate">{t(column.title)}</span>
                  </span>
                  <strong className="font-mono text-slate-700">{column.count}</strong>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-slate-100">
                  <div className={`h-full rounded-full ${color}`} style={{ width: `${share}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-2xl border border-cyan-100 bg-cyan-50/70 p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white text-cyan-700 shadow-sm" aria-hidden="true">
            <svg viewBox="0 0 24 24" className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.8">
              <path strokeLinecap="round" strokeLinejoin="round" d="M20 7h-5V2M4 17h5v5m10.2-11A8 8 0 0 0 5.4 7.2L4 9m16 6-1.4 1.8A8 8 0 0 1 4.8 13" />
            </svg>
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-800">{t("数据同步")}</h2>
              <span className="flex items-center gap-1 text-[10px] font-semibold text-emerald-700">
                <span className={`h-1.5 w-1.5 rounded-full bg-emerald-500 ${isFetching ? 'animate-pulse' : ''}`} />
                {isFetching ? t("同步中") : t("已连接")}
              </span>
            </div>
            {active !== total && <p className="ui-help">{t('不含 {count} 项已取消任务', { count: total - active })}</p>}
            <p className="mt-0.5 text-[11px] leading-4 text-slate-500">{t("CLI / Agent 状态每 10 秒同步")}</p>
            <p className="mt-2 text-[10px] text-slate-400">{t("最近更新")}{' '}
              {updatedDate ? <time dateTime={updatedDate.toISOString()}>{updatedLabel}</time> : updatedLabel}
            </p>
          </div>
        </div>
      </section>
    </aside>
  );
}

// A mutation can still run its rollback after clear(). Keep it on the old session's client.
export function SessionQueries({ children }: { children: ReactNode }) {
  const [client] = useState(createWebQueryClient);
  useEffect(() => () => client.clear(), [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export default function App() {
  useLocale();
  const route = useWorkspaceRoute();
  const [session, setSession] = useState<AuthUser | null>(null);
  const [sessionChange, setSessionChange] = useState(0);
  const [sessionCheck, setSessionCheck] = useState<'checking' | 'ready' | 'unavailable'>('checking');
  useEffect(() => {
    if (sessionCheck === 'ready' && session?.is_system_admin && route.view === 'teams') navigateWorkspace('/admin/teams', { replace: true });
  }, [sessionCheck, session, route.view]);

  useEffect(() => {
    const expire = () => {
      setSession(null);
      setSessionCheck('ready');
    };
    const refresh = () => {
      setSession(null);
      setSessionCheck('checking');
      setSessionChange(value => value + 1);
    };
    const stop = listenForSessionChanges();
    window.addEventListener('acp:auth-expired', expire);
    window.addEventListener('acp:auth-changed', refresh);
    return () => {
      stop?.();
      window.removeEventListener('acp:auth-expired', expire);
      window.removeEventListener('acp:auth-changed', refresh);
    };
  }, []);

  useEffect(() => {
    if (sessionCheck !== 'checking') return;
    let active = true;
    void restoreWebSession().then(user => {
      if (!active) return;
      setSession(user);
      setSessionCheck('ready');
    }, (error: unknown) => {
      if (!active || (error instanceof DOMException && error.name === 'AbortError')) return;
      setSession(null);
      setSessionCheck(error instanceof ApiError && error.status === 401 ? 'ready' : 'unavailable');
    });
    return () => { active = false; };
  }, [sessionCheck, sessionChange]);

  async function logout(keepProject = false) {
    const leave = prepareWorkspaceNavigation('/teams', { replace: true });
    if (!leave) return;
    try {
      await logoutWebSession();
      setSession(null);
      if (!keepProject) leave();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      window.alert(t('退出失败，请检查网络并刷新后重试。'));
    }
  }

  function continueSession(user: AuthUser) {
    setSession(user);
    navigateWorkspace(workspacePathAfterLogin(window.location.href, user.is_system_admin), { replace: true });
  }

  if (sessionCheck === 'checking') return <main className="grid min-h-dvh place-items-center bg-slate-100 text-sm text-slate-600"><p role="status">{t('正在恢复登录状态…')}</p></main>;
  if (sessionCheck === 'unavailable') return <SessionUnavailable onRetry={() => setSessionCheck('checking')} />;
  if (!session) return <LoginPage route={route} onLogin={continueSession} />;
  if (session.must_change_password) return <PasswordChangePage user={session} onChanged={continueSession} onLogout={() => void logout()} />;

  return <SessionQueries key={session.code}>
    <AuthenticatedWorkspace route={route} session={session} onLogout={() => void logout()} onSwitchAccount={() => void logout(true)}
      onClosed={() => { setSession(null); navigateWorkspace('/teams', { replace: true }); }} />
  </SessionQueries>;
}

export function AuthenticatedWorkspace({ route, session, onLogout, onSwitchAccount, onClosed }: {
  route: WorkspaceRoute;
  session: AuthUser;
  onLogout: () => void;
  onSwitchAccount: () => void;
  onClosed: () => void;
}) {
  const locale = useLocale();
  const { projectCode } = route;
  const view = session.is_system_admin && route.view === 'teams' ? 'admin' : route.view;
  const inAdminConsole = session.is_system_admin && (view === 'admin' || view === 'account');
  const projectQuery = useQuery({
    queryKey: ['project', projectCode],
    queryFn: projectCode ? () => getProject(projectCode) : skipToken,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const pending = useQuery({
    ...pendingThreadQuery(session.code, projectCode),
    enabled: !inAdminConsole && route.agentTab !== 'authorize' && route.agentTab !== 'mcp-consent'
      && (!projectCode || projectQuery.data?.status === 'active'),
    refetchInterval: query => query.state.status === 'success' ? 30_000 : false,
  });
  const inLibrary = view === 'agent' && LIBRARY_WORKSPACE_TABS.some(item => item === route.agentTab);
  const agentPages = inLibrary ? LIBRARY_WORKSPACE_TABS : AGENT_WORKSPACE_TABS;
  const inbox = pending.isEnabled && pending.isSuccess ? pending.data : undefined;
  const threadCount = inbox?.thread_count ?? 0;
  const sessionCount = projectCode ? inbox?.session_count ?? 0 : 0;
  const count = threadCount + sessionCount;
  const agentContext = { projectCode, teamCode: route.teamCode,
    agentReturnPath: view === 'agent' || typeof window === 'undefined' ? route.agentReturnPath : window.location.pathname + window.location.search };
  const agentCenterPath = threadCount > 0 ? agentCollabWorkspacePath(agentContext, { scope: 'pending' })
    : sessionCount > 0 ? agentSessionWorkspacePath(agentContext, { filter: 'pending' }) : agentWorkspacePath('fleet', agentContext);
  const code = projectQuery.error instanceof ApiError ? projectQuery.error.code : undefined;
  const archived = code === 'project_archived' || (projectQuery.isSuccess && projectQuery.data.status === 'archived');
  const repositoryOpen = view === 'overview' && route.repositories;
  const formPage = ['overview', 'documents', 'plan', 'requirements', 'design', 'testing'].includes(view);
  const connecting = view === 'agent' && route.agentTab === 'fleet' && route.agentDrawer === 'connect';
  const scope = projectCode && (formPage || connecting || view === 'board' || view === 'defects')
    ? JSON.stringify([session.code, route]) : undefined;
  const loading = projectQuery.isPending || (projectQuery.isFetching && !projectQuery.isFetchedAfterMount);
  // A failed first refetch also counts as fetchedAfterMount. Only retain a page that was
  // actually displayed under the current account and route before the interruption.
  const [visibleScope, setVisibleScope] = useState<string>();
  const active = !loading && projectQuery.data?.code === projectCode && projectQuery.data?.status === 'active';
  const preserveDraft = active && Boolean(scope) && scope === visibleScope && transientTaskError(projectQuery.error);
  const nextScope = active && (projectQuery.isSuccess || preserveDraft) ? scope : undefined;
  if (nextScope !== visibleScope) setVisibleScope(nextScope);
  if (projectCode && !archived && loading) {
    return <main className="grid min-h-screen place-items-center bg-slate-50 text-sm text-slate-500"><p role="status">{t('正在加载项目…')}</p></main>;
  }

  if (projectCode && ((!projectQuery.isSuccess && !preserveDraft) || projectQuery.data?.status !== 'active')) {
    const blocked = code === 'project_forbidden' || code === 'project_not_found'
      || (projectQuery.error instanceof ApiError && [403, 404].includes(projectQuery.error.status));
    return (
      <SignInPanel title={t(archived ? '项目已归档' : blocked ? '项目不可访问' : '项目读取失败')} description={t(archived
        ? '系统管理员可在团队项目管理中筛选已归档项目并恢复。'
        : blocked ? '请确认项目链接，或向项目负责人核对访问权限。' : '请检查连接后重试。')}>
        {blocked && !archived && <p className="ui-help mb-4 [overflow-wrap:anywhere]">{t('当前账号为 {account}。切换账号后将返回此页面。', { account: session.account })}</p>}
        <div className="flex flex-wrap gap-2">
          {blocked && !archived && <button type="button" className="ui-button ui-button-primary" onClick={onSwitchAccount}>{t('切换账号')}</button>}
          {!archived && !blocked && <button type="button" className="ui-button ui-button-primary" onClick={() => void projectQuery.refetch()}>{t('重新读取项目')}</button>}
          <a href={session.is_system_admin ? '/admin/teams' : '/teams'} className="ui-button ui-button-secondary">{t(session.is_system_admin ? '前往团队项目管理' : '返回团队与项目')}</a>
        </div>
      </SignInPanel>
    );
  }

  return (
    <ProjectDisplayNamesProvider projectCode={projectCode} view={view} projectTab={route.projectTab}>
    <div className="flex h-dvh min-w-0 flex-col overflow-hidden">
      <header className="workspace-header">
        <a href={session.is_system_admin ? "/admin/teams" : "/teams"} className="col-start-1 row-start-1 flex items-center gap-2 text-left" aria-label={t(session.is_system_admin ? "系统管理" : "返回团队与项目")}>
          <WorkspaceMark />
          <strong className="hidden whitespace-nowrap text-sm tracking-tight sm:block">Team Synergy</strong>
        </a>
        <div className="workspace-navigation">
          <nav className="flex min-w-0 flex-1" aria-label={t('工作台导航')}>
            <WorkspaceNavLinks key={`${view}:${route.agentTab}:${route.adminTab}:${projectCode}:${locale}`}>
              {inAdminConsole ? <AdminNavigation tab={route.adminTab ?? (view === 'admin' ? 'teams' : undefined)} /> : view === 'agent' ? <>
                <a href={session.is_system_admin ? '/admin/teams' : safeAgentReturnPath(route.agentReturnPath, projectCode)}><svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M7 4 3 8l4 4M3 8h8a5 5 0 0 1 0 10H9" /></svg>{t(session.is_system_admin ? '系统管理' : projectCode ? '返回项目' : '团队与项目')}</a>
                {route.agentTab !== 'authorize' && route.agentTab !== 'mcp-consent' && agentPages.map(tab => <a key={tab} href={agentWorkspacePath(tab, route)} aria-current={route.agentTab === tab ? 'page' : undefined}>{t(AGENT_TAB_LABELS[tab])}</a>)}
              </> : <>
              <a href="/teams" aria-current={view === 'teams' ? 'page' : undefined}>{t("团队与项目")}</a>
              {projectCode && PROJECT_VIEWS.map((item) => (
                <a key={item.id} href={projectWorkspacePath(projectCode, item.id)} data-quick={item.id === 'overview' || item.id === 'board' || undefined} aria-current={view === item.id ? 'page' : undefined}>{t(item.label)}</a>
              ))}
              </>}
            </WorkspaceNavLinks>
          </nav>
        </div>
        <div className="col-start-2 row-start-1 flex min-w-0 max-w-full items-center justify-end gap-1.5 text-xs sm:gap-2 xl:col-start-3">
          {!inAdminConsole && route.agentTab !== 'authorize' && route.agentTab !== 'mcp-consent' &&
            <a href={agentWorkspacePath('skills', agentContext)} aria-label={t('技能库与插件市场')} title={t('技能库与插件市场')}
              aria-current={inLibrary ? 'page' : undefined}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2 focus-visible:ring-2 focus-visible:ring-cyan-400 ${inLibrary ? 'border-cyan-500 bg-cyan-500/15 text-cyan-300' : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-500 hover:text-cyan-300'}`}>
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                <path d="m12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5" />
              </svg>
              <span className="hidden sm:inline">{t('资源库')}</span>
            </a>}
          {!inAdminConsole && <a href={agentCenterPath} aria-label={t('Agent 中心')} title={t('Agent 中心')} aria-current={view === 'agent' && !inLibrary ? 'page' : undefined} className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${view === 'agent' && !inLibrary ? 'border-cyan-500 bg-cyan-500/15 text-cyan-300' : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-500 hover:text-cyan-300'}`}><svg aria-hidden="true" viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="7" width="14" height="13" rx="3" /><path d="M12 3v4M9 12v1m6-1v1m-6 4h6M2 11v5m20-5v5" /><circle cx="12" cy="2.5" r=".5" /></svg><span className="hidden min-[360px]:inline sm:hidden">Agent</span><span className="hidden sm:inline">{t('Agent 中心')}</span>
            {count > 0 && <span className="rounded-full bg-amber-300 px-1.5 text-[11px] font-bold tabular-nums text-slate-950" title={t('{count} 条待处理协作', { count })}>{count > 99 ? '99+' : count}</span>}
          </a>}
          {!inAdminConsole && (projectCode || (view === 'agent' && route.agentTab !== 'mcp-consent')) && <ProjectSwitcher route={route} currentProjectName={projectQuery.data?.name} />}
          <LanguageSwitcher />
          <AccountMenu key={window.location.pathname + window.location.search} user={session} currentView={view} onLogout={onLogout} />
        </div>
      </header>
      <ErrorBoundary key={[view, projectCode, route.agentTab, route.projectTab,
        formPage && canProject(projectQuery.data, 'write'), formPage && canProject(projectQuery.data, 'manage')].join(':')}>
      <ProjectSyncBoundary enabled={formPage && !repositoryOpen} retry={preserveDraft ? () => void projectQuery.refetch() : undefined}>
        {view === 'admin' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t('正在加载…')}</div>}><AdminWorkspace tab={route.adminTab} isSystemAdmin={session.is_system_admin} accountCode={session.code} /></Suspense>}
        {view === 'agent' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t('正在加载…')}</div>}><AgentWorkspace key={`${session.code}:${projectCode ?? ''}:${route.teamCode ?? ''}:${route.agentTab}`} route={route} user={session} guideProject={projectQuery.data} guideProjectPaused={preserveDraft || (!!projectCode && projectQuery.isPaused)} /></Suspense>}
        {view === 'teams' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载团队…")}</div>}><TeamsWorkspace account={session.account} /></Suspense>}
        {projectCode && view === 'overview' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载项目…")}</div>}><ProjectWorkspace key={projectCode} viewerCode={session.code} projectCode={projectCode} tab={route.projectTab} documentCode={route.documentCode} /></Suspense>}
        {repositoryOpen && projectCode && projectQuery.data && <Suspense fallback={null}>
          <ProjectRepositoriesDialog key={projectCode + ':' + canProject(projectQuery.data, 'manage')} project={projectQuery.data}
            retry={preserveDraft ? () => void projectQuery.refetch() : undefined}
            onClose={() => navigateWorkspace(projectWorkspacePath(projectCode), { replace: true })} />
        </Suspense>}
        {projectCode && view === 'board' && <TeamBoard key={projectCode} projectCode={projectCode} selectedId={route.taskCode} viewerCode={session.code} overview={route.boardFocus} boardFeature={route.boardFeature} creating={route.createTask} />}
        {projectCode && view === 'understanding' && <Suspense fallback={<div className="p-8 text-sm text-slate-500">{t('正在加载代码理解…')}</div>}><CodeUnderstandingWorkbench key={projectCode} projectCode={projectCode} route={route} /></Suspense>}
        {projectCode && view === 'requirements' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载需求…")}</div>}><RequirementsWorkbench key={projectCode} projectCode={projectCode} documentCode={route.documentCode} initialTab={route.requirementsTab} topicTarget={route.topicTarget} requirementTarget={route.requirementTarget} documentVersion={route.documentVersion} /></Suspense>}
        {projectCode && view === 'design' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载设计原型…")}</div>}><DesignWorkbench key={JSON.stringify({ projectCode, prototype: route.prototypeCode })} projectCode={projectCode} prototypeCode={route.prototypeCode} /></Suspense>}
        {projectCode && view === 'plan' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载计划…")}</div>}><ProjectPlanWorkbench key={projectCode} projectCode={projectCode} /></Suspense>}
        {projectCode && view === 'testing' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载…")}</div>}><TestingWorkbench key={projectCode + ':' + (route.testingTab ?? 'cases')} projectCode={projectCode} tab={route.testingTab} itemCode={route.testingCode} revision={route.testingRevision} resultCode={route.testingResult} /></Suspense>}
        {projectCode && view === 'defects' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载…")}</div>}>
          <DefectsWorkbench key={projectCode} projectCode={projectCode} selectedCode={route.defectCode}
            onSelect={code => navigateWorkspace(defectWorkspacePath(projectCode, code), { replace: !code })} />
        </Suspense>}
        {projectCode && view === 'documents' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载项目文档…")}</div>}><ProjectDocumentsWorkbench key={`${projectCode}:${route.documentCode ?? ''}:${route.folderCode ?? ''}:${route.createDocument ?? false}`} projectCode={projectCode} documentCode={route.documentCode} folderCode={route.folderCode} createDocument={route.createDocument} /></Suspense>}
        {projectCode && view === 'handovers' && <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-slate-500">{t("正在加载交接记录…")}</div>}><ProjectHandoversWorkbench key={projectCode} projectCode={projectCode} handoverCode={route.handoverCode} /></Suspense>}
        {view === 'account' && <AccountSettings user={session} onClosed={onClosed} />}
      </ProjectSyncBoundary>
      </ErrorBoundary>
    </div>
    </ProjectDisplayNamesProvider>
  );
}

/** 任务详情弹窗（点击卡片打开，不占用版面；TASK-219 AC-3） */
const PRE_EXECUTION_STATUSES = ['draft', 'ready', 'assigned'];

function TaskDetailModal({ taskId, projectCode, onClose, viewerCode, retryBoard }: {
  taskId: string;
  projectCode: string;
  onClose: () => void;
  viewerCode: string;
  retryBoard?: () => void;
}) {
  const detail = useQuery({ queryKey: ['task', taskId], queryFn: () => getTask(taskId), refetchInterval: TASK_BOARD_REFRESH_INTERVAL_MS });
  const history = useQuery({ queryKey: ['task-history', taskId], queryFn: () => taskHistory(taskId), refetchInterval: TASK_BOARD_REFRESH_INTERVAL_MS });
  const { canManage, project } = useProjectAccess(projectCode);
  const [form, setForm] = useState<{ action: 'edit' | 'cancel'; original: TaskDetailData } | null>(null);
  const [accessNotice, setAccessNotice] = useState(false);
  // The action panel owns polling until it is replaced by the edit or cancel form.
  const workflow = useQuery({ ...taskWorkflowQuery(taskId), enabled: Boolean(form) });
  const { refetch: refreshProject } = project;
  const roleChanged = project.isSuccess && workflow.isSuccess && workflow.data.execution.can_manage !== canManage;
  useEffect(() => {
    if (roleChanged) void refreshProject();
  }, [roleChanged, refreshProject]);
  const writing = useIsMutating({ mutationKey: ['task-action', taskId] }) > 0;
  const task = detail.data;
  const events = history.data ?? [];
  const lastEvent = events[0]?.timestamp;
  const stale = isStale(lastEvent);
  const recoverable = Boolean(task && transientTaskError(detail.error));
  const mismatch = Boolean(form && task && workflow.data && !matchesTaskSnapshot(workflow.data, task.base_snapshot));
  const retryWorkflow = form && (mismatch || !workflow.isSuccess);
  const retry = recoverable || retryBoard || retryWorkflow ? () => {
    retryBoard?.();
    if (recoverable || mismatch) void detail.refetch();
    if (retryWorkflow) void workflow.refetch();
  } : undefined;
  const showDraft = (canManage || (transientTaskError(project.error) && canProject(project.data, 'manage')))
    && workflow.data?.execution.can_manage === true && (!workflow.isError || transientTaskError(workflow.error));
  useEffect(() => {
    if (showDraft) setAccessNotice(false);
    if (!form || (showDraft && (!detail.error || recoverable))) return;
    if ((project.isSuccess && !canManage) || (workflow.isSuccess && !workflow.data.execution.can_manage)) {
      setAccessNotice(true);
    }
    setForm(null);
  }, [form, showDraft, detail.error, recoverable, canManage, project.isSuccess, workflow.isSuccess, workflow.data]);
  const managementActions = task && canManage && PRE_EXECUTION_STATUSES.includes(task.status) ? <>
    <button type="button" onClick={() => setForm({ action: 'edit', original: task })} className="ui-button ui-button-secondary">{t("编辑任务")}</button>
    <button type="button" onClick={() => setForm({ action: 'cancel', original: task })} className="ui-button ui-button-danger">{t("取消任务")}</button>
  </> : undefined;
  return (
    <DialogLayer className="flex items-end justify-center bg-slate-950/55 sm:items-start sm:p-4 sm:pt-[6dvh]" onDismiss={onClose} dismissDisabled={writing}>
      <div
        role="dialog"
        aria-modal="true"
        aria-busy={writing || undefined}
        aria-labelledby="task-detail-dialog-title"
        className="flex h-[min(94dvh,900px)] w-full flex-col overflow-hidden rounded-t-2xl border border-slate-200 bg-slate-50 shadow-2xl sm:h-auto sm:max-h-[88dvh] sm:max-w-4xl sm:rounded-2xl"
      >
        <header className="z-10 flex shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-cyan-50 text-cyan-700 ring-1 ring-cyan-100" aria-hidden="true">
              <span className="h-3.5 w-3.5 rounded-sm border-2 border-current" />
            </span>
            <div className="min-w-0">
              <h1 id="task-detail-dialog-title" className="text-sm font-semibold text-slate-800">{t("任务详情")}</h1>
              <p className="text-[10px] text-slate-400">{t("任务上下文与交付记录")}</p>
            </div>
          </div>
          <button
            type="button"
            autoFocus
            onClick={onClose}
            disabled={writing}
            aria-label={t("关闭详情")}
            title={t("关闭任务详情（Esc）")}
            className="ui-icon-button !border-transparent !bg-transparent !shadow-none"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-4 w-4 shrink-0 transition-colors">
              <path d="M5 5l10 10M15 5 5 15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {accessNotice && !showDraft && <p role="status" className="m-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950">
            {t('项目权限已变化，已关闭表单。未提交的内容不会写入任务。')}
          </p>}
          {detail.isLoading || (history.isLoading && !task)
            ? <div className="grid min-h-64 place-items-center p-6 text-sm text-slate-500">{t('加载详情…')}</div>
            : !task || task.project_code !== projectCode || (detail.error && !recoverable)
              ? <div role="alert" className="m-5 rounded-xl bg-rose-50 p-4 text-sm text-rose-800">
                {t('任务信息读取失败，请重试。')}{' '}
                <button type="button" className="ui-next-action" onClick={() => void detail.refetch()}>{t('重试')}</button>
              </div>
              : <TaskSyncBoundary retry={retry}>
                <Suspense fallback={<div className="grid min-h-64 place-items-center p-6 text-sm text-slate-500">{t('加载详情…')}</div>}>
                  {form && showDraft ? <TaskManagementForm action={form.action} original={form.original} current={task}
                    onBack={() => setForm(null)} onClose={onClose} />
                    : <TaskDetail task={task} events={events} stale={stale} canManageWorkflow={canManage}
                      managementActions={managementActions} viewerCode={viewerCode}
                      staleHint={stale && lastEvent ? t('最后活动 {p0}（超过 24h）', { p0: formatDateTime(lastEvent) }) : undefined} />}
                </Suspense>
              </TaskSyncBoundary>}
        </div>
      </div>
    </DialogLayer>
  );
}

type TaskBoardFilterSetter = (update: TaskBoardFilters | ((current: TaskBoardFilters) => TaskBoardFilters)) => void;

export function collectTaskBoardFeatureOptions(features: Pick<Feature, 'code'>[], tasks: Pick<TaskSummary, 'feature_code'>[], featureName: (code?: string | null) => string) {
  return [...new Set([
    ...features.map((feature) => feature.code),
    ...tasks.map((task) => task.feature_code).filter((code): code is string => Boolean(code)),
  ])].sort((left, right) => featureName(left).localeCompare(featureName(right), getLocale()));
}

export function collectTaskBoardAssigneeOptions(members: Pick<Member, 'code'>[], tasks: Pick<TaskSummary, 'assignee_code'>[], memberName: (code?: string | null) => string) {
  return [...new Set([
    ...members.map((member) => member.code),
    ...tasks.map((task) => task.assignee_code).filter((code): code is string => Boolean(code)),
  ])].sort((left, right) => memberName(left).localeCompare(memberName(right), getLocale()));
}

export function TaskBoardControls({
  filters,
  setFilters,
  featureOptions,
  assigneeOptions,
  sourceOptions,
  featureName,
  memberName,
}: {
  filters: TaskBoardFilters;
  setFilters: TaskBoardFilterSetter;
  featureOptions: string[];
  assigneeOptions: string[];
  sourceOptions: string[];
  featureName: (code?: string | null) => string;
  memberName: (code?: string | null) => string;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const [featureQuery, setFeatureQuery] = useState('');
  const selectFilterCount = [filters.featureCode, filters.assigneeCode, filters.source].filter(Boolean).length;
  const hasChanges = Boolean(filters.keyword || selectFilterCount > 0 || filters.timeOrder !== 'newest');
  const updateFilters = (patch: Partial<TaskBoardFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const closeFilterPanel = () => {
    setFilterOpen(false);
    filterButton.current?.focus();
  };
  const toggleFilterPanel = () => setFilterOpen((open) => !open);
  const clearChoiceFilters = () => {
    setFeatureQuery('');
    updateFilters({ featureCode: '', assigneeCode: '', source: '' });
  };
  const resetFilters = () => {
    setFeatureQuery('');
    setFilters(DEFAULT_TASK_BOARD_FILTERS);
  };
  const normalizedFeatureQuery = featureQuery.trim().toLocaleLowerCase(getLocale());
  const visibleFeatureOptions = featureOptions.filter((code) => !normalizedFeatureQuery || `${featureName(code)} ${code}`.toLocaleLowerCase(getLocale()).includes(normalizedFeatureQuery));

  return (
    <section aria-label={t("任务筛选与排序")} className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-none"
      onKeyDown={event => { if (filterOpen && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); closeFilterPanel(); } }}>
      {hasChanges && <button type="button" aria-label={t("重置筛选与排序")} title={t("重置筛选与排序")} onClick={resetFilters} className="ui-icon-button !border-transparent !bg-transparent !shadow-none">↺</button>}
      <div className="group relative min-w-0 flex-1 sm:w-[250px] sm:flex-none">
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400 transition-colors group-focus-within:text-cyan-600"><circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.5"/><path d="m13 13 3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
        <input aria-label={t("搜索任务")} value={filters.keyword} onChange={(event) => updateFilters({ keyword: event.target.value })} placeholder={t("搜索任务")} className="form-control form-control-compact border-slate-200 pl-8 pr-8 shadow-sm" />
        {filters.keyword && <button type="button" aria-label={t("清空搜索")} title={t("清空搜索")} onClick={() => updateFilters({ keyword: '' })} className="absolute right-1.5 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded text-xs text-slate-400 hover:bg-slate-100 hover:text-slate-700">×</button>}
      </div>

      <div className="relative shrink-0">
        {filterOpen && <button type="button" aria-label={t("关闭筛选面板")} className="fixed inset-0 z-20 cursor-default" onClick={closeFilterPanel} />}
        <button ref={filterButton} type="button" aria-expanded={filterOpen} aria-controls="task-board-filter-popover" onClick={toggleFilterPanel} className={`ui-button relative z-30 ${filterOpen || selectFilterCount > 0 ? 'border-cyan-300 bg-cyan-50 text-cyan-800' : 'ui-button-secondary'}`}>
          <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5"><path d="M3.5 5h13M6 10h8m-5.5 5h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>{t("筛选")}{selectFilterCount > 0 && <span className="grid h-4 min-w-4 place-items-center rounded-full bg-cyan-700 px-1 text-[9px] text-white">{selectFilterCount}</span>}
        </button>
        {filterOpen && (
          <div id="task-board-filter-popover" role="dialog" aria-label={t("筛选任务")} className="fixed inset-x-3 top-24 z-30 mx-auto max-h-[calc(100dvh-7rem)] max-w-[360px] overflow-y-auto rounded-2xl sm:absolute sm:left-auto sm:right-0 sm:top-10 sm:max-h-[min(34rem,65dvh)] sm:w-[320px] border border-slate-200 bg-white shadow-xl shadow-slate-900/10">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3"><h2 className="text-xs font-bold text-slate-800">{t("筛选任务")}</h2>{selectFilterCount > 0 && <button type="button" onClick={clearChoiceFilters} className="rounded-md px-2 py-1 text-xs font-semibold text-cyan-700 hover:bg-cyan-50 hover:text-cyan-900">{t("清除")}</button>}</div>
            <div className="space-y-4 px-4 py-3">
              <section aria-labelledby="feature-filter-label">
                <div className="mb-1.5 flex items-center justify-between"><h3 id="feature-filter-label" className="text-xs font-semibold leading-5 text-slate-700">{t('功能')}</h3>{filters.featureCode && <span title={featureName(filters.featureCode)} className="max-w-[210px] truncate text-xs font-semibold text-cyan-700">{featureName(filters.featureCode)}</span>}</div>
                <div className="relative"><svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"><circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.5"/><path d="m13 13 3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg><input aria-label={t("搜索功能")} value={featureQuery} onChange={(event) => setFeatureQuery(event.target.value)} placeholder={t("搜索功能名称")} className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-2.5 text-xs text-slate-700 outline-none transition focus:border-cyan-400 focus:bg-white focus:ring-2 focus:ring-cyan-100" /></div>
                <div role="listbox" aria-label={t("按功能筛选")} className="mt-1.5 max-h-36 space-y-0.5 overflow-y-auto rounded-lg border border-slate-100 p-1">
                  {!featureQuery && <button type="button" role="option" aria-selected={!filters.featureCode} onClick={() => updateFilters({ featureCode: '' })} className={`flex h-8 w-full items-center justify-between rounded-md px-2.5 text-left text-xs transition ${!filters.featureCode ? 'bg-slate-900 font-semibold text-white' : 'text-slate-600 hover:bg-slate-50'}`}><span>{t("全部功能")}</span>{!filters.featureCode && <span aria-hidden="true">✓</span>}</button>}
                  {visibleFeatureOptions.map((code) => <button key={code} type="button" role="option" aria-selected={filters.featureCode === code} onClick={() => updateFilters({ featureCode: code })} className={`flex min-h-8 w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition ${filters.featureCode === code ? 'bg-cyan-50 font-semibold text-cyan-800' : 'text-slate-600 hover:bg-slate-50'}`}><span className="min-w-0 flex-1 truncate">{featureName(code)}</span>{filters.featureCode === code && <span aria-hidden="true" className="shrink-0 text-cyan-700">✓</span>}</button>)}
                  {visibleFeatureOptions.length === 0 && <div className="px-2.5 py-3 text-center text-xs text-slate-400">{t("没有匹配的功能")}</div>}
                </div>
              </section>
              <fieldset>
                <legend className="mb-1.5 text-xs font-semibold leading-5 text-slate-700">{t("执行人")}</legend>
                <PersonSearchSelect
                  value={filters.assigneeCode}
                  options={assigneeOptions.map((code) => ({ code, display_name: memberName(code) }))}
                  onChange={(assigneeCode) => updateFilters({ assigneeCode })}
                  ariaLabel={t("按执行人筛选")}
                  placeholder={t("全部执行人")}
                  searchPlaceholder={t("搜索项目成员")}
                  emptyMessage={t("没有匹配的执行人")}
                  emptyOptionLabel={t("全部执行人")}
                />
              </fieldset>
              <fieldset><legend className="mb-1.5 text-xs font-semibold leading-5 text-slate-700">{t("来源")}</legend><div aria-label={t("按任务来源筛选")} className="flex flex-wrap gap-1.5"><button type="button" aria-pressed={!filters.source} onClick={() => updateFilters({ source: '' })} className={`min-h-7 rounded-lg border px-2.5 py-1 text-xs leading-4 transition ${!filters.source ? 'border-slate-900 bg-slate-900 font-semibold text-white' : 'border-slate-200 text-slate-600 hover:border-slate-300'}`}>{t("全部")}</button>{sourceOptions.map((source) => <button key={source} type="button" aria-pressed={filters.source === source} onClick={() => updateFilters({ source })} className={`min-h-7 rounded-lg border px-2.5 py-1 text-xs leading-4 transition ${filters.source === source ? 'border-cyan-600 bg-cyan-50 font-semibold text-cyan-800' : 'border-slate-200 text-slate-600 hover:border-slate-300'}`}>{t(SOURCE_META[source] ?? source)}</button>)}</div></fieldset>
            </div>
            <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-2.5"><button type="button" onClick={closeFilterPanel} className="ui-button ui-button-strong ui-button-block">{t("完成")}</button></div>
          </div>
        )}
      </div>

      <button
        type="button"
        aria-label={t("时间排序：{p0}，点击切换为{p1}", { p0: filters.timeOrder === 'newest' ? t("时间倒序") : t("时间正序"), p1: filters.timeOrder === 'newest' ? t("时间正序") : t("时间倒序") })}
        title={t("点击切换为{p0}", { p0: filters.timeOrder === 'newest' ? t("时间正序") : t("时间倒序") })}
        onClick={() => updateFilters({ timeOrder: filters.timeOrder === 'newest' ? 'oldest' : 'newest' })}
        className="ui-button ui-button-secondary shrink-0 max-sm:w-8 max-sm:px-1 sm:min-w-[104px]"
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0 text-slate-400">
          <path d="M6.5 16.5v-13m0 0L3.5 6.5m3-3 3 3m4 10v-13m0 13 3-3m-3 3-3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="hidden sm:inline">{filters.timeOrder === 'newest' ? t("时间倒序") : t("时间正序")}</span>
      </button>
    </section>
  );
}

function TeamBoard({ projectCode, selectedId, viewerCode, overview = 'all', creating, boardFeature }: {
  projectCode: string; selectedId?: string; viewerCode: string; overview?: BoardFocus; creating?: boolean; boardFeature?: string | null;
}) {
  const { projectName, featureName, memberName } = useProjectDisplayNames();
  const [localFilters, setLocalFilters] = useState(DEFAULT_TASK_BOARD_FILTERS);
  const filters = { ...localFilters, featureCode: boardFeature ?? '' };
  const setFilters: TaskBoardFilterSetter = update => {
    const next = typeof update === 'function' ? update(filters) : update;
    setLocalFilters(next);
    if (next.featureCode !== filters.featureCode) {
      navigateWorkspace(taskBoardPath(projectCode, overview, undefined, next.featureCode), { replace: true });
    }
  };
  const { project, canWrite, canManage } = useProjectAccess(projectCode);
  const [showInsights, setShowInsights] = useState(false);
  const closeModal = useCallback(() => navigateWorkspace(taskBoardPath(projectCode, overview, undefined, filters.featureCode), { replace: true }), [projectCode, overview, filters.featureCode]);
  const { data: tasks, error, isLoading, isFetching, dataUpdatedAt, refetch } = useQuery({
    queryKey: ['tasks', projectCode],
    queryFn: () => listTasks('', projectCode),
    refetchInterval: TASK_BOARD_REFRESH_INTERVAL_MS,
  });
  const { data: projectFeatures } = useQuery({ queryKey: ['features', projectCode], queryFn: () => listFeatures(projectCode) });
  const { data: projectMembers } = useQuery({ queryKey: ['members', projectCode], queryFn: () => listMembers(projectCode) });
  const workflow = useQuery({
    queryKey: ['project-task-workflow', projectCode, viewerCode],
    queryFn: () => getProjectTaskWorkflow(projectCode),
    refetchInterval: TASK_BOARD_REFRESH_INTERVAL_MS,
    retry: false,
  });
  const workflowByTask = new Map((workflow.isSuccess ? workflow.data : []).map((item) => [item.task_code, item]));
  const workflowRequired = overview !== 'all';

  if (isLoading) return <div className="flex flex-1 items-center justify-center text-slate-500">{t("加载项目任务看板…")}</div>;
  if (error && (!tasks || !transientTaskError(error))) return <div role="alert" className="m-4 flex flex-wrap items-center gap-3 self-start rounded-lg bg-rose-50 p-4 text-sm text-rose-800">
    {t('暂时无法加载任务，请检查连接。')}<button type="button" className="ui-button ui-button-secondary" onClick={() => void refetch()}>{t('重试')}</button>
    <a className="ui-next-action" href={projectWorkspacePath(projectCode)}>{t('返回项目')}</a>
  </div>;

  const retryBoard = error || project.error ? () => {
    if (error) void refetch();
    if (project.error) void project.refetch();
  } : undefined;
  const allTasks = tasks ?? [];
  const selectedTask = selectedId && allTasks.find(task => task.code === selectedId);
  const filteredTasks = filterBoardTasks(allTasks, filters).filter((task) => {
    const activity = workflowByTask.get(task.code);
    if (overview === 'execution' || overview === 'review' || overview === 'coordination') {
      return activity?.my_responsibility === overview;
    }
    if (overview === 'attention') return ['blocked', 'failed', 'verified'].includes(task.status) || activity?.assignee_unavailable
      || task.status === 'submitted' && (!activity?.reviewer_code || activity.reviewer_unavailable || activity.review_status === 'needs_evidence' || activity.execution_health === 'expired'
        || isStale(activity.review_updated_at ?? activity.submitted_at ?? undefined))
      || ['running', 'self_tested'].includes(task.status) && Boolean(activity && activity.execution_health !== 'active');
    return true;
  });
  const visibleColumns = BOARD_COLUMNS.filter((column) => column.id !== 'cancelled' || allTasks.some((task) => task.status === 'cancelled'));
  const board = visibleColumns.map((col) => ({
    ...col,
    tasks: sortBoardTasks(filteredTasks.filter((t) => col.statuses.includes(t.status)), col.id, filters.timeOrder),
  }));
  const total = allTasks.length;
  const visibleTotal = filteredTasks.length;
  const completed = board.find((column) => column.id === 'done')?.tasks.length ?? 0;
  const featureOptions = collectTaskBoardFeatureOptions(projectFeatures ?? [], allTasks, featureName);
  const missingFeature = boardFeature === null || Boolean(boardFeature && projectFeatures && !featureOptions.includes(boardFeature));
  const assigneeOptions = collectTaskBoardAssigneeOptions(projectMembers ?? [], allTasks, memberName);
  const sourceOptions = [...new Set(allTasks.map((task) => task.source))];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <main className="min-w-0 flex-1 overflow-y-auto px-3 pb-24 pt-4 sm:px-6 sm:pt-6">
        {selectedId && !selectedTask && <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-slate-100 p-3 text-sm text-slate-700">
          {t('当前项目中找不到这条任务。')} <button type="button" className="ui-button ui-button-secondary ui-button-compact" onClick={closeModal}>{t('关闭提示')}</button>
        </div>}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex w-full min-w-0 items-center justify-between gap-3 lg:w-auto">
            <h1 title={projectCode} className="ui-page-title">
              {projectName || t("项目")}{t(" · 任务看板")}
            </h1>
            {canWrite && !missingFeature && <a href={taskBoardPath(projectCode, overview, { create: 'task' }, filters.featureCode)} className="ui-button ui-button-primary shrink-0">
              <span aria-hidden="true" className="text-base">+</span>{t('新建任务')}
            </a>}
          </div>
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <TaskBoardControls filters={filters} setFilters={setFilters} featureOptions={featureOptions} assigneeOptions={assigneeOptions} sourceOptions={sourceOptions} featureName={featureName} memberName={memberName} />
            <button type="button" aria-expanded={showInsights} aria-controls="board-progress" aria-label={t('看板交付概览')}
              title={t('看板交付概览')} className="ui-button ui-button-secondary shrink-0 max-sm:w-8 max-sm:px-1" onClick={() => setShowInsights(!showInsights)}>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4">
                <path d="M4 16V9m6 7V4m6 12V7" />
              </svg>
              <span className="hidden sm:inline">{t('交付概览')}</span>
            </button>
          </div>
        </div>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="ui-segmented" aria-label={t('任务待办筛选')} role="group">
          {([
            ['all', '全部任务'], ['execution', '我的执行'], ['review', '我的验收'], ['coordination', '我的管理待办'], ['attention', '需处理'],
          ] as const).filter(([value]) => value !== 'coordination' || canManage || overview === value).map(([value, label]) => (
            <button key={value} type="button" aria-pressed={overview === value}
              className="ui-segmented-item" onClick={() => navigateWorkspace(taskBoardPath(projectCode, value, undefined, filters.featureCode))}>{t(label)}</button>
          ))}
          </div>
          <div className="flex items-center gap-3 text-xs tabular-nums text-slate-600" role="status">
            {(!workflowRequired || workflow.isSuccess) && <span>{t("显示 {p0} / 共 {p1} 个任务", { p0: visibleTotal, p1: total })}</span>}
            {!retryBoard && !workflow.isError && <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${isFetching || workflow.isFetching ? 'bg-cyan-600 motion-safe:animate-pulse' : 'bg-emerald-500'}`} />
              {t(isFetching || workflow.isFetching || !workflow.isSuccess ? '同步中' : '已同步')}
            </span>}
          </div>
        </div>
        {boardFeature !== undefined && <div className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
          {missingFeature
            ? <span role="alert">{t('功能链接无效或该功能已不可用。')}</span>
            : <span className="min-w-0 break-words">{t('当前功能：{name}', { name: featureName(filters.featureCode) })}</span>}
          <a className="ui-next-action" href={taskBoardPath(projectCode, overview)}>{t('全部功能')}</a>
          <a className="ui-next-action" href={projectWorkspacePath(projectCode, 'plan')}>{t('查看交付计划')}</a>
        </div>}
        {retryBoard && !creating && !selectedTask && <div className="mb-4"><TaskRefreshWarning retry={retryBoard} /></div>}
        {workflow.isError && <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {t('执行与验收状态读取失败，相关筛选暂不可用。')}
          <button type="button" className="ui-button ui-button-secondary ui-button-compact" onClick={() => void workflow.refetch()}>{t('重试')}</button>
          {workflowRequired && <a className="ui-next-action" href={taskBoardPath(projectCode)}>{t('全部任务')}</a>}
        </div>}
        <div id="board-progress" hidden={!showInsights}>
          {showInsights && !retryBoard && workflow.isSuccess && <BoardInsights total={visibleTotal} completed={completed}
            columns={board.map(column => ({ id: column.id, title: column.title, count: column.tasks.length }))}
            updatedAt={Math.min(dataUpdatedAt, workflow.dataUpdatedAt)} isFetching={isFetching || workflow.isFetching} />}
        </div>
        {workflowRequired && !workflow.isSuccess ? (workflow.isPending && <p role="status">{t('正在读取待办…')}</p>)
          : !visibleTotal ? <section className="ui-surface p-6 text-center sm:p-10">
            <h2 className="ui-section-title">{t(total === 0 ? '还没有任务' : '没有符合条件的任务')}</h2>
            {total === 0 ? <p className="mx-auto mt-2 max-w-lg text-sm text-slate-600">{t(canWrite
              ? '创建草稿时写明目标与验收标准，然后由项目负责人或管理员分派。'
              : '项目有任务后，你可以在这里查看进度与验收结果。')}</p> :
              <button type="button" className="ui-button ui-button-secondary mt-3" onClick={() => {
                setLocalFilters(DEFAULT_TASK_BOARD_FILTERS); navigateWorkspace(taskBoardPath(projectCode));
              }}>{t('清除筛选并查看全部')}</button>}
          </section> :
          <div className="task-board-columns" style={{ '--column-count': String(board.length) } as CSSProperties}>
            {board.map((col) => {
            // 阶段分组（TASK-219 AC-1）：列内按 Feature 分组展示
            const byFeature = new Map<string, TaskSummary[]>();
            for (const task of col.tasks) {
              const key = task.feature_code ?? '';
              const group = byFeature.get(key);
              if (group) group.push(task);
              else byFeature.set(key, [task]);
            }
            return (
              <section key={col.id} className={`min-w-0 rounded-xl bg-slate-100 p-2.5 ${col.tasks.length ? '' : 'hidden lg:block'}`}>
                <header className="mb-2 flex items-center justify-between px-1">
                  <h2 className="text-sm font-semibold text-slate-600">{t(col.title)}</h2>
                  <span className="rounded-full bg-white px-2 py-0.5 text-xs text-slate-500">{col.tasks.length}</span>
                </header>
                {col.tasks.length === 0 && <div className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-xs text-slate-400">{t("空")}</div>}
                {[...byFeature.entries()].map(([feature, featureTasks]) => (
                  <div key={feature} className="mb-2">
                    <div className="mb-1.5 flex min-w-0 items-center gap-1.5 px-1">
                      <span title={feature ? t("功能编码：{p0}", { p0: feature }) : undefined} className="min-w-0 truncate rounded bg-cyan-100 px-1.5 py-0.5 text-[11px] font-bold text-cyan-800">{feature ? featureName(feature) : t('其他')}</span>
                      <span className="shrink-0 text-[11px] text-slate-500">{t('任务：{count}', { count: featureTasks.length })}</span>
                    </div>
                    <div className="space-y-2">
                      {featureTasks.map((t) => (
                        <TaskCard key={t.code} task={t} workflow={workflowByTask.get(t.code)}
                          onSelect={() => navigateWorkspace(taskWorkspacePath(projectCode, t.code, overview, filters.featureCode))} />
                      ))}
                    </div>
                  </div>
                ))}
              </section>
            );
            })}
          </div>}
      </main>
      {creating && project.data && <Suspense fallback={null}>
        <TaskDraftDialog project={project.data} initialFeatureCode={filters.featureCode} onClose={closeModal} retryBoard={retryBoard} />
      </Suspense>}
      {selectedTask && <TaskDetailModal key={selectedTask.code} taskId={selectedTask.code} projectCode={projectCode}
        viewerCode={viewerCode} onClose={closeModal} retryBoard={retryBoard} />}
    </div>
  );
}
