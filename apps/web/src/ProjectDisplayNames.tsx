import { useLocale } from './useLocale';
import { t, translate } from './i18n.ts';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { getProject, listFeatures, listMembers } from './api';
import { useProjectModuleList } from './projectModulesQuery';
import type { ProjectWorkspaceTab, WorkspaceView } from './workspaceRouting';

interface ProjectDisplayNames {
  projectName: string;
  featureName: (code?: string | null) => string;
  moduleName: (code?: string | null) => string;
  memberName: (code?: string | null) => string;
}

const EMPTY_DISPLAY_NAMES: ProjectDisplayNames = {
  projectName: '',
  featureName: (code) => code ?? '',
  moduleName: (code) => code ?? '',
  memberName: (code) => code ?? t("未分派"),
};

export function ProjectDisplayNamesProvider({ projectCode, view, projectTab, children }: {
  projectCode?: string;
  view?: WorkspaceView;
  projectTab?: ProjectWorkspaceTab;
  children: ReactNode;
}) {
  const locale = useLocale();
  const enabled = Boolean(projectCode);
  const projectQuery = useQuery({
    queryKey: ['project', projectCode],
    queryFn: () => getProject(projectCode as string),
    enabled,
  });
  const featuresQuery = useQuery({
    queryKey: ['features', projectCode],
    queryFn: () => listFeatures(projectCode),
    enabled: enabled && (!view || view === 'board' || view === 'requirements'),
  });
  const modulesQuery = useProjectModuleList(projectCode, !view || projectTab === 'structure' || view === 'requirements');
  const membersQuery = useQuery({
    queryKey: ['members', projectCode],
    queryFn: () => listMembers(projectCode),
    enabled: enabled && (!view || ['board', 'documents', 'design', 'requirements', 'handovers'].includes(view)),
  });

  const value = useMemo<ProjectDisplayNames>(() => {
    const featureNames = new Map((featuresQuery.data ?? []).map((feature) => [feature.code, feature.title]));
    const moduleNames = new Map((modulesQuery.data ?? []).map((module) => [module.code, module.name]));
    const memberNames = new Map((membersQuery.data ?? []).map((member) => [member.code, member.display_name]));
    return {
      projectName: projectQuery.data?.name ?? projectCode ?? '',
      featureName: (code) => code ? featureNames.get(code) || code : '',
      moduleName: (code) => code ? moduleNames.get(code) || code : '',
      memberName: (code) => code ? memberNames.get(code) || code : translate(locale, '未分派'),
    };
  }, [locale, featuresQuery.data, membersQuery.data, modulesQuery.data, projectCode, projectQuery.data?.name]);

  return <ProjectDisplayNamesContext.Provider value={value}>{children}</ProjectDisplayNamesContext.Provider>;
}

const ProjectDisplayNamesContext = createContext<ProjectDisplayNames>(EMPTY_DISPLAY_NAMES);

export function useProjectDisplayNames(): ProjectDisplayNames {
  return useContext(ProjectDisplayNamesContext);
}
