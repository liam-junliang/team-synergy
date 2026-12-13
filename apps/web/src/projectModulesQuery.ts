import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { listFeatures, listProjectModules } from './api';
import { projectReadErrors } from './taskRefresh';

// Use the observer's session client. fetchQuery joins an in-flight read, reuses
// fresh features and rechecks invalidated data before deriving legacy modules.
export function projectModulesQuery(projectCode?: string) {
  return queryOptions({
    queryKey: ['project-modules', projectCode] as const,
    queryFn: projectCode ? ({ client }) => listProjectModules(projectCode, client.fetchQuery({
      queryKey: ['features', projectCode],
      queryFn: () => listFeatures(projectCode),
    })) : skipToken,
  });
}

// Filters and labels can keep cached names through a transient outage only.
export function useProjectModuleList(projectCode?: string, enabled = true) {
  const query = useQuery({ ...projectModulesQuery(projectCode), enabled: enabled && Boolean(projectCode) });
  return { data: projectReadErrors([query]).failed ? undefined : query.data, error: query.error };
}
