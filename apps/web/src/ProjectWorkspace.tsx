import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { lazy, Suspense } from 'react';
import { useProjectModuleList } from './projectModulesQuery';
import { projectHomeWorkspacePath, type ProjectWorkspaceTab } from './workspaceRouting';

const ProjectOverviewWorkbench = lazy(() => import('./ProjectOverviewWorkbench').then((module) => ({ default: module.ProjectOverviewWorkbench })));
const ProjectStructureWorkbench = lazy(() => import('./ProjectStructureWorkbench').then((module) => ({ default: module.ProjectStructureWorkbench })));
const ArchitectureWorkbench = lazy(() => import('./ArchitectureWorkbench').then((module) => ({ default: module.ArchitectureWorkbench })));
const IntakeWorkbench = lazy(() => import('./IntakeWorkbench').then((module) => ({ default: module.IntakeWorkbench })));

export function ProjectWorkspaceNavigation({ projectCode, tab, moduleCount }: { projectCode: string; tab: ProjectWorkspaceTab; moduleCount?: number }) {
  const locale = useLocale();
  return <div className="shrink-0 border-b border-slate-200 bg-white px-4 sm:px-6">
    <nav aria-label={t("项目工作台视图")} className="mx-auto flex max-w-[1360px] flex-wrap items-stretch justify-between gap-x-1 sm:justify-start sm:gap-x-6">
      {([
        { id: 'overview', label: t('概览') },
        { id: 'structure', label: t('功能模块') },
        { id: 'architecture', label: t('架构设计') },
        { id: 'intake', label: t('代码规格') },
      ] as const).map(item => <a key={item.id} href={projectHomeWorkspacePath(projectCode, item.id)}
        aria-current={tab === item.id ? 'page' : undefined}
        className={`inline-flex min-h-10 items-center whitespace-nowrap border-b-2 px-0.5 py-2 text-xs font-semibold sm:px-1 sm:py-3 sm:text-sm ${tab === item.id ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
        {item.id === 'intake' && locale === 'en-US' ? <>
          <span className="max-[380px]:sr-only">{item.label}</span>
          <span className="min-[380px]:hidden" aria-hidden="true">Code specs</span>
        </> : item.label}
        {item.id === 'structure' && moduleCount !== undefined && <span className="ml-2 hidden text-xs font-normal text-slate-500 sm:inline">{moduleCount}</span>}
      </a>)}
    </nav>
  </div>;
}

export function ProjectWorkspace({ projectCode, tab = 'overview', documentCode, viewerCode }: { projectCode: string; viewerCode?: string; tab?: ProjectWorkspaceTab; documentCode?: string }) {
  useLocale();
  const modulesQuery = useProjectModuleList(projectCode, tab === 'structure');
  return <section className="flex min-h-0 min-w-0 flex-1 flex-col">
    <ProjectWorkspaceNavigation projectCode={projectCode} tab={tab} moduleCount={modulesQuery.data?.length} />
    <Suspense fallback={<div className="flex flex-1 items-center justify-center p-8 text-sm text-slate-500">{t("正在加载项目内容…")}</div>}>
      {tab === 'overview' ? <ProjectOverviewWorkbench projectCode={projectCode} viewerCode={viewerCode} /> : tab === 'structure' ? <ProjectStructureWorkbench projectCode={projectCode} /> : tab === 'intake' ? <IntakeWorkbench projectCode={projectCode} /> : <ArchitectureWorkbench projectCode={projectCode} documentCode={documentCode} />}
    </Suspense>
  </section>;
}
