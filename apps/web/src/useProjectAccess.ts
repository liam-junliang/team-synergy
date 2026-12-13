import { skipToken, useQuery } from '@tanstack/react-query';
import { getProject } from './api';
import { canProject } from './projectManagement';
import { transientTaskError, useProjectReadPaused } from './taskRefresh';

/** Reuse the current project's server capabilities across workbenches. Unknown access is read-only. */
export function useProjectAccess(projectCode: string | undefined) {
  const project = useQuery({
    queryKey: ['project', projectCode],
    queryFn: projectCode ? () => getProject(projectCode) : skipToken,
  });
  const paused = useProjectReadPaused();
  const keepDraft = paused && project.data?.code === projectCode && transientTaskError(project.error);
  const write = canProject(project.data, 'write');
  const manage = canProject(project.data, 'manage');
  return {
    project, canWrite: project.isSuccess && write, canManage: project.isSuccess && manage,
    keepWriteDraft: (project.isSuccess || keepDraft) && write,
    keepManageDraft: (project.isSuccess || keepDraft) && manage,
  };
}
