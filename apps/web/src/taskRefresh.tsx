import type { QueryClient } from '@tanstack/react-query';
import { createContext, useContext, type ReactNode } from 'react';
import type { TaskDetail } from './api';
import { ApiError } from './apiError';
import { t } from './i18n.ts';

export function transientTaskError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!(error instanceof ApiError) || /(?:forbidden|archived|not_found|revoked|unauthorized)$/.test(error.code)) return false;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

export function TaskRefreshWarning({ retry }: { retry: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950">
    <p>{t('暂时无法同步，正在显示上次读取的内容。恢复同步后可提交。')}</p>
    <button type="button" className="ui-next-action" onClick={retry}>{t('重新同步')}</button>
  </div>;
}

type RetryRead = () => void;
type SourceRead = { isError: boolean; error: unknown; data: unknown; refetch: RetryRead };

export function projectReadErrors(reads: SourceRead[]) {
  const failures = reads.filter(read => read.isError);
  const failed = failures.find(read => read.data === undefined || !transientTaskError(read.error));
  const retry = !failed && failures.length ? () => failures.forEach(read => read.refetch()) : undefined;
  return { failed, retry };
}

export function TaskSyncBoundary({ retry, children, contents = false, showWarning = true }: {
  retry?: RetryRead; children: ReactNode; contents?: boolean; showWarning?: boolean;
}) {
  return <>
    {retry && showWarning && <div className="sticky top-0 z-10 shrink-0 bg-white p-3"><TaskRefreshWarning retry={retry} /></div>}
    <fieldset className={contents ? 'contents' : 'min-w-0'} disabled={Boolean(retry)} onSubmitCapture={event => {
      if (retry) { event.preventDefault(); event.stopPropagation(); }
    }}>{children}</fieldset>
  </>;
}

// A dialog in a portal inherits React context, but not the disabled fieldset in its parent page.
const ProjectRetry = createContext<RetryRead | undefined | null>(null);

export function useProjectReadPaused() {
  return Boolean(useContext(ProjectRetry));
}

export function ProjectSyncBoundary({ retry, children, enabled = true }: {
  retry?: RetryRead; children: ReactNode; enabled?: boolean;
}) {
  const parent = useContext(ProjectRetry);
  if (!enabled) return children;
  const refresh = parent && retry ? () => { parent(); retry(); } : parent || retry;
  return <ProjectRetry.Provider value={refresh}>
    <TaskSyncBoundary contents retry={refresh} showWarning={!parent}>{children}</TaskSyncBoundary>
  </ProjectRetry.Provider>;
}

export function ProjectFormControls({ children }: { children: ReactNode }) {
  const retry = useContext(ProjectRetry);
  if (retry === null) return children;
  return <TaskSyncBoundary contents retry={retry}>{children}</TaskSyncBoundary>;
}

const featurePlanQueries = ['features', 'project-milestones', 'project-delivery-brief'];

export function refreshFeaturePlan(client: QueryClient, projectCode: string) {
  return Promise.all(featurePlanQueries.map(key => client.invalidateQueries({ queryKey: [key, projectCode] })));
}

export function refreshProjectTasks(client: QueryClient, projectCode: string, ...related: string[]) {
  return Promise.all([
    refreshFeaturePlan(client, projectCode),
    ...['tasks', 'project-task-workflow', ...related].map(key => client.invalidateQueries({ queryKey: [key, projectCode] })),
  ]);
}

export function refreshTask(client: QueryClient, task: Pick<TaskDetail, 'code' | 'project_code' | 'defect_code'>) {
  return Promise.all([
    ...['task', 'task-history', 'task-web-workflow'].map(key => client.invalidateQueries({ queryKey: [key, task.code] })),
    ...(task.defect_code ? [client.invalidateQueries({ queryKey: ['defects', task.project_code] })] : []),
    refreshProjectTasks(client, task.project_code),
  ]);
}
