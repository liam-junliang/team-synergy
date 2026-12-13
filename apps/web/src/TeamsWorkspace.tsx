import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type DragEvent as ReactDragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  addTeamMember,
  createProject,
  createTeam,
  listProjects,
  listTeamMembers,
  listTeams,
  listTeamProjectGovernance,
  getTeamMemberRemovalImpact,
  type Member,
  listUserDirectory,
  currentPrincipalCode,
  storedAuthUser,
  removeTeamMember,
  reorderProjects,
  reorderTeams,
  updateProject,
  updateProjectStatus,
  renameTeam,
  updateTeamMemberRole,
  type AddTeamMemberInput,
  type ProjectMemberPolicy,
  type CreateProjectInput,
  type CreateTeamInput,
  type ProjectSummary,
  type TeamSummary,
} from './api';
import { canManageMember, canProject, moveItemByCode, moveItemByOffset, projectPolicyDescription, projectPolicyLabel, roleMeta } from './projectManagement';
import { navigateWorkspace } from './workspaceNavigation';
import { agentFleetWorkspacePath, projectWorkspacePath, taskBoardPath } from './workspaceRouting';
import { filterSwitchableProjects, isExternalProject, projectTeamName } from './projectSwitching';
import { PersonSearchSelect } from './PersonSearchSelect';
import { WorkspaceDialog } from './WorkspaceDialog';
import { ProjectRepositoriesDialog } from './ProjectRepositoriesDialog';
import { FormSelect } from './FormSelect';
import { OwnershipTransferPanel } from './OwnershipTransferPanel';
import { TaskRefreshWarning, TaskSyncBoundary, transientTaskError } from './taskRefresh';

const EMPTY_TEAM = { name: '' } satisfies CreateTeamInput;
const EMPTY_PROJECT: CreateProjectInput = { team_code: '', name: '', description: '', member_policy: 'team_read' };
type TeamMemberForm = { user_code: string; role: AddTeamMemberInput['role'] };
const EMPTY_MEMBER: TeamMemberForm = { user_code: '', role: 'member' };
type ProjectScope = { kind: 'all' | 'external' } | { kind: 'team'; teamCode: string };

export function TeamsWorkspace({ account = storedAuthUser()?.account }: { account?: string } = {}) {
  useLocale();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<ProjectScope>({ kind: 'all' });
  const [search, setSearch] = useState('');
  const [teamsExpanded, setTeamsExpanded] = useState(false);
  const [teamForm, setTeamForm] = useState(EMPTY_TEAM);
  const [projectForm, setProjectForm] = useState(EMPTY_PROJECT);
  const [editingProjectCode, setEditingProjectCode] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('');
  const [projectDescription, setProjectDescription] = useState('');
  const [repositoryCode, setRepositoryCode] = useState<string>();
  const [teamDialog, setTeamDialog] = useState<'create' | 'first' | null>(null);
  const [managementTeam, setManagementTeam] = useState<TeamSummary | null>(null);
  const [draggingTeamCode, setDraggingTeamCode] = useState<string | null>(null);
  const [teamDropTargetCode, setTeamDropTargetCode] = useState<string | null>(null);
  const [draggingProjectCode, setDraggingProjectCode] = useState<string | null>(null);
  const [projectDropTargetCode, setProjectDropTargetCode] = useState<string | null>(null);
  const teamsQuery = useQuery({ queryKey: ['teams'], queryFn: listTeams });
  const teams = useMemo(() => teamsQuery.data ?? [], [teamsQuery.data]);
  const selectedTeam = scope.kind === 'team' ? teams.find((team) => team.code === scope.teamCode) ?? null : null;
  const currentUserCode = currentPrincipalCode();

  useEffect(() => {
    if (teamsQuery.isSuccess && scope.kind === 'team' && !selectedTeam) setScope({ kind: 'all' });
  }, [teamsQuery.isSuccess, selectedTeam, scope]);

  const projectsQueryKey = ['projects', 'all', currentUserCode] as const;
  const projectsQuery = useQuery({
    queryKey: projectsQueryKey,
    queryFn: () => listProjects(),
  });
  const allProjects = useMemo(() => (projectsQuery.data ?? []).filter(project => project.status === 'active'), [projectsQuery.data]);
  const firstVisit = scope.kind === 'all' && teamsQuery.isSuccess && projectsQuery.isSuccess &&
    teams.length === 0 && allProjects.length === 0;
  const externalProjects = allProjects.filter((project) => isExternalProject(project, teams, teamsQuery.isSuccess) === true);
  const externalIdentityUnknown = allProjects.some((project) => isExternalProject(project, teams, teamsQuery.isSuccess) === undefined);
  const scopedProjects = scope.kind === 'team' ? allProjects.filter((project) => project.team_code === scope.teamCode)
    : scope.kind === 'external' ? externalProjects : allProjects;
  const searching = Boolean(search.trim());
  const projects = searching ? filterSwitchableProjects(scopedProjects, teams, search) : scopedProjects;
  const canSort = !!selectedTeam && !searching && projectsQuery.isSuccess && teamsQuery.isSuccess;
  const managedTeams = teams.filter(isTeamManager);
  function showScope(next: ProjectScope) {
    setScope(next);
    setSearch('');
    setTeamsExpanded(false);
    setDraggingProjectCode(null);
    setProjectDropTargetCode(null);
  }

  const retryTeams = transientTaskError(teamsQuery.error) ? teamsQuery.refetch : undefined;
  const retryProjects = transientTaskError(projectsQuery.error) ? projectsQuery.refetch : undefined;
  const repositoryProject = (projectsQuery.isSuccess || retryProjects) && scopedProjects.find(project =>
    project.code === repositoryCode && canProject(project, 'read'));
  const editingProject = editingProjectCode && scopedProjects.find(project => project.code === editingProjectCode);

  // Discard a form if access changes. A temporary outage keeps its draft, with writes disabled.
  if (managementTeam && ((!teamsQuery.isSuccess && !retryTeams) || selectedTeam?.code !== managementTeam.code ||
      selectedTeam.role !== managementTeam.role || isTeamManager(selectedTeam) !== isTeamManager(managementTeam))) {
    setManagementTeam(null);
  }
  if (projectForm.team_code && ((!teamsQuery.isSuccess && !retryTeams) ||
      selectedTeam?.code !== projectForm.team_code || !isTeamManager(selectedTeam))) {
    setProjectForm(EMPTY_PROJECT);
  }
  if (editingProjectCode && ((!projectsQuery.isSuccess && !retryProjects) || !editingProject ||
      (!canProject(editingProject, 'manage') && !canProject(editingProject, 'archive')))) {
    setEditingProjectCode(null);
    setProjectName('');
    setProjectDescription('');
  }
  if (repositoryCode && !repositoryProject) setRepositoryCode(undefined);

  const createTeamMutation = useMutation({
    mutationFn: createTeam,
    onSuccess: (team) => {
      setTeamForm(EMPTY_TEAM);
      setTeamDialog(null);
      queryClient.setQueryData<TeamSummary[]>(['teams'], (previous = []) => [...previous.filter((item) => item.code !== team.code), team]);
      showScope({ kind: 'team', teamCode: team.code });
      if (teamDialog === 'first' && isTeamManager(team)) {
        createProjectMutation.reset();
        setProjectForm({ ...EMPTY_PROJECT, team_code: team.code });
      }
      void queryClient.invalidateQueries({ queryKey: ['teams'] });
    },
  });
  const createProjectMutation = useMutation({
    mutationFn: createProject,
    onSuccess: (project) => {
      setProjectForm(EMPTY_PROJECT);
      queryClient.setQueryData<ProjectSummary[]>(projectsQueryKey, (previous = []) => [
        project, ...previous.filter(item => item.code !== project.code),
      ]);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['teams'] });
      navigateWorkspace(projectWorkspacePath(project.code));
    },
  });
  const updateProjectMutation = useMutation({
    mutationFn: ({ projectCode, name, description }: { projectCode: string; name: string; description: string | null }) => updateProject(projectCode, { name, description }),
    onSuccess: (project) => {
      setEditingProjectCode(null);
      setProjectName('');
      setProjectDescription('');
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project', project.code] });
    },
  });
  const updateProjectStatusMutation = useMutation({
    mutationFn: (projectCode: string) => updateProjectStatus(projectCode, 'archived'),
    onSuccess: (project) => {
      setEditingProjectCode(null);
      setProjectName('');
      setProjectDescription('');
      queryClient.setQueriesData<ProjectSummary[]>({ queryKey: ['projects'] }, (previous) => previous?.filter(item => item.code !== project.code));
      queryClient.setQueryData(['project', project.code], project);
      void queryClient.invalidateQueries({ queryKey: ['teams'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project', project.code] });
      void queryClient.invalidateQueries({ queryKey: ['team-projects-governance'] });
    },
  });
  const reorderTeamsMutation = useMutation({
    mutationFn: reorderTeams,
    onMutate: async (teamCodes) => {
      await queryClient.cancelQueries({ queryKey: ['teams'] });
      const previous = queryClient.getQueryData<TeamSummary[]>(['teams']) ?? [];
      const byCode = new Map(previous.map((team) => [team.code, team]));
      queryClient.setQueryData<TeamSummary[]>(['teams'], teamCodes.map((code) => byCode.get(code)).filter((team): team is TeamSummary => Boolean(team)));
      return { previous };
    },
    onError: (_error, _teamCodes, context) => {
      if (context?.previous) queryClient.setQueryData(['teams'], context.previous);
    },
  });
  const reorderProjectsMutation = useMutation({
    mutationFn: ({ teamCode, projectCodes }: { teamCode: string; projectCodes: string[] }) => reorderProjects(teamCode, projectCodes),
    onMutate: async ({ teamCode, projectCodes }) => {
      const queryKey = projectsQueryKey;
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ProjectSummary[]>(queryKey) ?? [];
      const byCode = new Map(previous.map((project) => [project.code, project]));
      const reordered = projectCodes.map((code) => byCode.get(code)).filter((project): project is ProjectSummary => Boolean(project));
      let next = 0;
      queryClient.setQueryData<ProjectSummary[]>(queryKey, previous.map((project) => project.team_code === teamCode ? reordered[next++] ?? project : project));
      return { previous, queryKey };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) queryClient.setQueryData(context.queryKey, context.previous);
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: ['projects'] }); },
  });
  function submitTeam(event: FormEvent) {
    event.preventDefault();
    if (!teamForm.name.trim() || createTeamMutation.isPending) return;
    createTeamMutation.mutate({ name: teamForm.name.trim() });
  }
  function submitProject(event: FormEvent) {
    event.preventDefault();
    if (!teamsQuery.isSuccess || selectedTeam?.code !== projectForm.team_code || !isTeamManager(selectedTeam)
      || !projectForm.name.trim() || createProjectMutation.isPending) return;
    createProjectMutation.mutate({
      team_code: selectedTeam.code,
      name: projectForm.name.trim(),
      description: projectForm.description?.trim() || undefined,
      member_policy: projectForm.member_policy ?? 'team_read',
    });
  }
  const savingProject = updateProjectMutation.isPending || updateProjectStatusMutation.isPending;
  const canSaveProject = projectsQuery.isSuccess && !savingProject && Boolean(projectName.trim()) && editingProject &&
    canProject(editingProject, 'manage') && (projectName.trim() !== editingProject.name || (projectDescription.trim() || null) !== editingProject.description);
  function submitProjectInfo(event: FormEvent) {
    event.preventDefault();
    if (!canSaveProject || !editingProject) return;
    updateProjectMutation.mutate({
      projectCode: editingProject.code,
      name: projectName.trim(),
      description: projectDescription.trim() || null,
    });
  }

  function openTeamDialog() {
    createTeamMutation.reset();
    setTeamDialog(firstVisit ? 'first' : 'create');
  }
  function closeTeamDialog() {
    createTeamMutation.reset();
    setTeamForm(EMPTY_TEAM);
    setTeamDialog(null);
  }
  function openProjectDialog() {
    if (!selectedTeam || !isTeamManager(selectedTeam)) return;
    createProjectMutation.reset();
    setProjectForm({ ...EMPTY_PROJECT, team_code: selectedTeam.code });
  }
  function closeProjectDialog() {
    createProjectMutation.reset();
    setProjectForm(EMPTY_PROJECT);
  }
  function openProjectEdit(project: ProjectSummary) {
    if (!canProject(project, 'manage') && !canProject(project, 'archive')) return;
    updateProjectMutation.reset();
    updateProjectStatusMutation.reset();
    setEditingProjectCode(project.code);
    setProjectName(project.name);
    setProjectDescription(project.description ?? '');
  }
  function closeProjectEdit() {
    updateProjectMutation.reset();
    updateProjectStatusMutation.reset();
    setEditingProjectCode(null);
    setProjectName('');
    setProjectDescription('');
  }

  function archiveProject(project: ProjectSummary) {
    if (!projectsQuery.isSuccess || savingProject || project.status !== 'active' || !canProject(project, 'archive')) return;
    if (!window.confirm(t("确认归档项目「{p0}」？\n归档后仅系统管理员可以恢复项目。", { p0: project.name }))) return;
    updateProjectStatusMutation.mutate(project.code);
  }

  function commitTeamOrder(nextTeams: TeamSummary[]) {
    if (reorderTeamsMutation.isPending || nextTeams.every((team, index) => team.code === teams[index]?.code)) return;
    reorderTeamsMutation.mutate(nextTeams.map((team) => team.code));
  }
  function commitProjectOrder(nextProjects: ProjectSummary[]) {
    if (!canSort || !selectedTeam || nextProjects.length !== scopedProjects.length || reorderProjectsMutation.isPending || nextProjects.every((project, index) => project.code === projects[index]?.code)) return;
    reorderProjectsMutation.mutate({ teamCode: selectedTeam.code, projectCodes: nextProjects.map((project) => project.code) });
  }
  function dropTeam(event: ReactDragEvent, targetCode: string) {
    event.preventDefault();
    if (draggingTeamCode) commitTeamOrder(moveItemByCode(teams, draggingTeamCode, targetCode));
    setDraggingTeamCode(null);
    setTeamDropTargetCode(null);
  }
  function dropProject(event: ReactDragEvent, targetCode: string) {
    event.preventDefault();
    if (draggingProjectCode) commitProjectOrder(moveItemByCode(projects, draggingProjectCode, targetCode));
    setDraggingProjectCode(null);
    setProjectDropTargetCode(null);
  }
  function moveTeamWithKeyboard(event: ReactKeyboardEvent, teamCode: string) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    commitTeamOrder(moveItemByOffset(teams, teamCode, event.key === 'ArrowUp' ? -1 : 1));
  }
  function moveProjectWithKeyboard(event: ReactKeyboardEvent, projectCode: string) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    commitProjectOrder(moveItemByOffset(projects, projectCode, event.key === 'ArrowUp' ? -1 : 1));
  }

  return (
    <>
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 px-4 py-5 sm:px-6 sm:py-6">
      <section className={firstVisit ? 'mx-auto max-w-4xl sm:pt-[7vh]' : 'mx-auto max-w-[1440px]'}>
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="ui-page-title">{t('团队与项目')}</h1>
            {!firstVisit && <p className="ui-page-description hidden sm:block">{t('打开项目查看我的待办，或让 Agent 先梳理项目进展。')}</p>}
          </div>
          <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath({ agentReturnPath: '/teams' }, { drawer: 'connect' })}>{t('接入 Agent')}</a>
        </header>
        {firstVisit ? <section className="ui-surface overflow-hidden" aria-labelledby="first-project-title">
          <div className="border-b border-slate-200 px-5 py-5 sm:px-7 sm:py-6">
            <h2 id="first-project-title" className="text-lg font-semibold text-slate-950">{t('还没有可访问的项目')}</h2>
            <p className="mt-1 text-sm leading-6 text-slate-600">{t('进入项目后，可以查看待办、分配任务，或让 Agent 先读一份项目简报。')}</p>
          </div>
          <div className="grid divide-y divide-slate-200 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <section className="flex min-w-0 flex-col items-start gap-2 p-5 sm:p-7">
              <h3 className="ui-section-title">{t('发起新项目')}</h3>
              <p className="mb-2 flex-1 text-sm leading-6 text-slate-600">{t('先创建团队，再设置项目名称和访问范围。进入项目首页后，就可以创建第一个任务。')}</p>
              <button type="button" onClick={openTeamDialog} aria-label={t('创建第一个团队')} className="ui-button ui-button-primary h-10 text-sm">
                <PlusWorkspaceIcon />{t('创建第一个团队')}
              </button>
            </section>
            <section className="flex min-w-0 flex-col items-start gap-2 p-5 sm:p-7">
              <h3 className="ui-section-title">{t('加入已有项目')}</h3>
              <p className="text-sm leading-6 text-slate-600">{t('请项目负责人添加你的账号。获得权限后，刷新列表即可进入项目。')}</p>
              {account && <code className="mb-2 max-w-full select-all break-all rounded-md bg-slate-100 px-2 py-1 text-sm text-slate-800">{account}</code>}
              <button type="button" disabled={teamsQuery.isFetching || projectsQuery.isFetching} className="ui-button ui-button-secondary mt-auto h-10 text-sm"
                onClick={() => { void teamsQuery.refetch(); void projectsQuery.refetch(); }}>{t('刷新项目列表')}</button>
            </section>
          </div>
        </section> : <div className="grid items-start gap-4 lg:grid-cols-[18rem_minmax(0,1fr)] xl:grid-cols-[20rem_minmax(0,1fr)]">
          <aside className="min-w-0 space-y-3">
            <nav aria-label={t('项目范围')} className="ui-surface grid grid-cols-2 gap-1 p-1.5 lg:grid-cols-1">
              <button type="button" aria-label={t('全部项目')} aria-pressed={scope.kind === 'all'} onClick={() => showScope({ kind: 'all' })} className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm font-semibold ${scope.kind === 'all' ? 'bg-cyan-50 text-cyan-800' : 'text-slate-700 hover:bg-slate-50'}`}>
                <span>{t('全部项目')}</span><span className="text-xs font-normal">{projectsQuery.isSuccess ? allProjects.length : '—'}</span>
              </button>
              <button type="button" aria-label={t('外部协作')} aria-pressed={scope.kind === 'external'} onClick={() => showScope({ kind: 'external' })} className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm font-semibold ${scope.kind === 'external' ? 'bg-cyan-50 text-cyan-800' : 'text-slate-700 hover:bg-slate-50'}`}>
                <span>{t('外部协作')}</span><span className="text-xs font-normal">{projectsQuery.isSuccess && !externalIdentityUnknown ? externalProjects.length : '—'}</span>
              </button>
            </nav>
            <section className="ui-surface overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                <h2 className="text-sm font-semibold text-slate-800">
                  <span className="hidden lg:inline">{t('我的团队')}</span>
                  <button type="button" aria-expanded={teamsExpanded} aria-controls="my-teams" onClick={() => setTeamsExpanded(value => !value)}
                    className="flex min-h-8 items-center gap-1 text-cyan-800 lg:hidden">
                    {t('我的团队')} <span aria-hidden="true">{teamsExpanded ? '▴' : '▾'}</span>
                  </button>
                </h2>
                <div className="flex items-center gap-1.5">
                  {teamsQuery.isSuccess && <span className="inline-flex h-7 items-center rounded-lg bg-slate-100 px-2 text-[11px] font-medium text-slate-500">{t("{count} 个团队", { count: teams.length })}</span>}
                  <button type="button" onClick={openTeamDialog} className="ui-button ui-button-secondary ui-button-compact"><PlusWorkspaceIcon />{t("创建团队")}</button>
                </div>
              </div>
              <div id="my-teams" className={`divide-y divide-slate-100 border-t border-slate-200 ${teamsExpanded || teamsQuery.isError ? '' : 'hidden lg:block'}`}>
                {teamsQuery.isLoading && <p className="p-4 text-sm text-slate-500">{t('正在加载团队…')}</p>}
                {teamsQuery.error && <div role="alert" className="space-y-2 p-4 text-sm text-red-700"><p>{t('团队加载失败：')}{teamsQuery.error.message}</p><button type="button" onClick={() => void teamsQuery.refetch()} className="ui-button ui-button-secondary">{t('重新读取团队')}</button></div>}
                {teamsQuery.isSuccess && teams.map((team) => (
                  <div
                    key={team.code}
                    onDragEnter={() => setTeamDropTargetCode(team.code)}
                    onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
                    onDrop={(event) => dropTeam(event, team.code)}
                    className={`group/team relative transition ${draggingTeamCode === team.code ? 'opacity-45' : ''} ${draggingTeamCode && teamDropTargetCode === team.code ? 'bg-cyan-50 ring-2 ring-inset ring-cyan-300' : ''}`}
                  >
                    <button type="button" aria-label={t('查看团队项目：{name}', { name: team.name })} aria-pressed={selectedTeam?.code === team.code} onClick={() => showScope({ kind: 'team', teamCode: team.code })} className={`w-full px-4 py-3 pr-12 text-left transition ${selectedTeam?.code === team.code ? 'bg-cyan-50' : 'hover:bg-slate-50'}`}>
                      <span className="block break-words font-semibold text-slate-800">{team.name}</span>
                      <span className="ui-meta mt-1 flex flex-wrap items-center justify-between gap-x-1"><code className="break-all">{team.code}</code><span>{t("{projects} 项目 · {members} 成员", { projects: team.projects_count, members: team.members_count })}</span></span>
                    </button>
                    <button type="button" draggable={teams.length > 1 && !reorderTeamsMutation.isPending} disabled={teams.length < 2 || reorderTeamsMutation.isPending} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', team.code); setDraggingTeamCode(team.code); }} onDragEnd={() => { setDraggingTeamCode(null); setTeamDropTargetCode(null); }} onKeyDown={(event) => moveTeamWithKeyboard(event, team.code)} aria-label={t("调整团队顺序：{p0}", { p0: team.name })} title={t("拖动排序；聚焦后按上下方向键移动")} className="absolute right-2.5 top-2.5 grid h-7 w-7 cursor-grab place-items-center rounded-md text-slate-300 opacity-0 transition hover:bg-white hover:text-slate-600 hover:shadow-sm focus:cursor-grabbing focus:bg-white focus:text-cyan-700 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-cyan-400 group-hover/team:opacity-100 disabled:cursor-default disabled:opacity-0"><DragHandleIcon /></button>
                  </div>
                  ))}
                {teamsQuery.isSuccess && teams.length === 0 && <p className="p-5 text-sm leading-6 text-slate-500">{t('尚未加入团队，仍可访问获授权的项目。')}</p>}
              </div>
              {reorderTeamsMutation.error && <p role="alert" className="border-t border-red-100 bg-red-50 px-4 py-2 text-xs text-red-700">{t("团队排序保存失败：")}{reorderTeamsMutation.error.message}</p>}
            </section>
          </aside>

          <section className="min-w-0 space-y-4">
            {selectedTeam && teamsQuery.isSuccess && <section className="ui-surface flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <h2 className="ui-section-title break-words">{selectedTeam.name}</h2>
                <p className="ui-help break-all">{roleMeta(selectedTeam.role).label} · <code>{selectedTeam.code}</code></p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setManagementTeam(selectedTeam)} className="ui-button ui-button-secondary"><ManageWorkspaceIcon />{t('团队管理')}</button>
                {isTeamManager(selectedTeam) && <button type="button" aria-label={t('创建项目')} onClick={openProjectDialog}
                  className="ui-button ui-button-primary"><PlusWorkspaceIcon />{t('创建项目')}</button>}
              </div>
            </section>}
            <section className="ui-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <h2 className="ui-section-title">{t(scope.kind === 'all' ? '全部项目' : scope.kind === 'external' ? '外部协作' : '项目')}</h2>
                  {projectsQuery.isSuccess && <span role="status" className="ui-help">{t('{count} 个项目', { count: projects.length })}</span>}
                </div>
                {projectsQuery.isSuccess && scopedProjects.length > 0 && <div className="flex w-full items-center gap-2 sm:w-auto">
                  <input type="search" className="form-control form-control-compact min-w-0 sm:w-64" aria-label={t('搜索项目')}
                    placeholder={t('项目名称、团队或编码')} value={search} onChange={event => setSearch(event.target.value)} />
                  {searching && <button type="button" className="ui-next-action shrink-0" onClick={() => setSearch('')}>{t('清除搜索')}</button>}
                </div>}
              </div>
              {scope.kind === 'external' && <p className="ui-help mt-2">{t('你未加入所属团队，但已获授权访问这些项目。')}</p>}
              {projectsQuery.isLoading && <p className="py-8 text-center text-sm text-slate-500">{t('正在加载项目…')}</p>}
              {projectsQuery.error && <div role="alert" className="mt-4 space-y-2 rounded-xl bg-red-50 p-4 text-sm text-red-700"><p>{t('项目列表读取失败')}: {projectsQuery.error.message}</p><button type="button" onClick={() => void projectsQuery.refetch()} className="ui-button ui-button-secondary">{t('重新读取项目')}</button></div>}
              {scope.kind === 'external' && projectsQuery.isSuccess && externalIdentityUnknown && <p role="status" className="mt-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">{t('部分项目的协作身份暂时无法确认，可在全部项目中访问。')}</p>}
              <div className="mt-4 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))]">
                {!projectsQuery.error && projects.map((project) => (
                  <article
                    key={project.code}
                    onDragEnter={() => setProjectDropTargetCode(project.code)}
                    onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
                    onDrop={(event) => dropProject(event, project.code)}
                    className={`group relative flex min-w-0 flex-col justify-between rounded-xl border border-slate-200 transition hover:border-cyan-300 hover:shadow-sm ${draggingProjectCode === project.code ? 'opacity-45' : ''} ${draggingProjectCode && projectDropTargetCode === project.code ? 'ring-2 ring-cyan-300 ring-offset-2' : ''}`}
                  >
                    <a href={projectWorkspacePath(project.code)} className="block min-w-0 flex-1 rounded-xl p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2">
                      <div className="flex flex-wrap items-center gap-2 pr-7"><h3 className="font-bold text-slate-900 group-hover:text-cyan-800 [overflow-wrap:anywhere]">{project.name} <span aria-hidden="true" className="text-cyan-700">→</span></h3>{isExternalProject(project, teams, teamsQuery.isSuccess) === true && <span className="rounded-md bg-cyan-50 px-2 py-0.5 text-xs font-medium text-cyan-800">{t('外部协作')}</span>}</div>
                      <p className="mt-2 break-words text-xs text-slate-500">{t('所属团队：{name}', { name: projectTeamName(project, teams) })}</p>
                      <code className="mt-1 block break-all text-xs text-slate-500">{project.code}</code>
                      {project.description && <p className="mt-3 line-clamp-2 break-words text-sm leading-5 text-slate-700">{project.description}</p>}
                      <p className="ui-help mt-3">{t("{count} 名项目成员 · {role}", { count: project.members_count ?? 0, role: roleMeta(project.role).label })}</p>
                    </a>
                    {canSort && <button type="button" draggable={projects.length > 1 && !reorderProjectsMutation.isPending} disabled={projects.length < 2 || reorderProjectsMutation.isPending} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', project.code); setDraggingProjectCode(project.code); }} onDragEnd={() => { setDraggingProjectCode(null); setProjectDropTargetCode(null); }} onKeyDown={(event) => moveProjectWithKeyboard(event, project.code)} aria-label={t("调整项目顺序：{p0}", { p0: project.name })} title={projects.length > 1 ? t("拖动排序；聚焦后按上下方向键移动") : t("当前只有一个项目")} className="absolute right-3 top-3 grid h-7 w-7 cursor-grab place-items-center rounded-md bg-white/90 text-slate-300 opacity-0 transition hover:text-slate-600 hover:shadow-sm focus:cursor-grabbing focus:text-cyan-700 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-cyan-400 group-hover:opacity-100 disabled:cursor-default disabled:opacity-30"><DragHandleIcon /></button>}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-3 py-2">
                      <div className="flex flex-wrap gap-3">
                        <a className="ui-next-action min-h-8" href={taskBoardPath(project.code)}>{t('任务看板')}</a>
                        <a className="ui-next-action min-h-8" href={agentFleetWorkspacePath({ projectCode: project.code, agentReturnPath: projectWorkspacePath(project.code) }, { drawer: 'connect' })}>{t('接入 Agent')}</a>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                      <button type="button" aria-label={t("代码仓库：{p0}", { p0: project.name })} title={t("查看和管理项目代码仓库")} onClick={() => setRepositoryCode(project.code)} className="ui-button ui-button-secondary ui-button-compact"><RepositoryWorkspaceIcon />{t("仓库")}</button>
                      {(canProject(project, 'manage') || canProject(project, 'archive')) && <button type="button" aria-label={t("编辑项目：{p0}", { p0: project.name })} title={t("编辑项目信息")} onClick={() => openProjectEdit(project)} className="ui-button ui-button-secondary ui-button-compact"><EditWorkspaceIcon />{t("编辑")}</button>}
                      </div>
                    </div>
                  </article>
                ))}
                {projectsQuery.isSuccess && projects.length === 0 && !(scope.kind === 'external' && externalIdentityUnknown) &&
                  <div className="col-span-full space-y-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-5 text-center sm:p-8">
                    <h3 className="font-semibold text-slate-900">{t(searching ? '没有匹配的项目' : scope.kind === 'all' ? '还没有可访问的项目' : scope.kind === 'external' ? '暂无外部协作项目' : '该团队内暂无你可访问的项目。')}</h3>
                    {searching ? <p className="ui-help">{t('换个名称或编码，或清除搜索查看当前范围的项目。')}</p>
                      : scope.kind === 'team' && selectedTeam ? <p className="text-sm text-slate-600">{t(isTeamManager(selectedTeam)
                        ? '用上方的「创建项目」设置访问范围，然后就能添加第一个任务。' : '请团队负责人创建项目，或请项目负责人添加你的账号。')}</p>
                      : <>
                        <p className="text-sm text-slate-600">{t('已有项目？请项目负责人添加你的账号，授权后刷新项目列表。')}</p>
                        <div className="flex flex-wrap justify-center gap-2">
                          {scope.kind === 'all' && teamsQuery.isSuccess && managedTeams.map(team =>
                            <button type="button" key={team.code} className="ui-button ui-button-primary max-w-full" onClick={() => showScope({ kind: 'team', teamCode: team.code })}>
                              <span className="truncate">{t('在「{team}」中开始', { team: team.name })}</span>
                            </button>)}
                          <button type="button" disabled={projectsQuery.isFetching} className="ui-button ui-button-secondary" onClick={() => void projectsQuery.refetch()}>{t('刷新项目列表')}</button>
                        </div>
                      </>}
                  </div>}
              </div>
              {reorderProjectsMutation.error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{t("项目排序保存失败：")}{reorderProjectsMutation.error.message}</p>}
            </section>

          </section>
        </div>}
      </section>
    </main>

    {teamDialog && (
      <WorkspaceDialog id="create-team-dialog" title={t("创建团队")} description={t(teamDialog === 'first' ? '你将成为团队负责人。下一步设置项目，也可以稍后再建。' : '创建者将自动成为团队的唯一负责人。')} dismissDisabled={createTeamMutation.isPending} onClose={closeTeamDialog}>
        <form onSubmit={submitTeam} className="space-y-4">
          <label className="block text-sm font-semibold text-slate-700">{t("团队名称")} <input name="team-name" autoFocus required value={teamForm.name} onChange={(event) => setTeamForm((value) => ({ ...value, name: event.target.value }))} placeholder={t("例如：平台研发团队")} className="form-control mt-1.5" />
          </label>
          {createTeamMutation.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{createTeamMutation.error.message}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={closeTeamDialog} disabled={createTeamMutation.isPending} className="ui-button ui-button-secondary">{t("取消")}</button>
            <button disabled={createTeamMutation.isPending || !teamForm.name.trim()} className="ui-button ui-button-primary">{createTeamMutation.isPending ? t("创建中…") : t(teamDialog === 'first' ? '创建团队并继续' : '创建团队')}</button>
          </div>
        </form>
      </WorkspaceDialog>
    )}

    {projectForm.team_code && selectedTeam && (
      <WorkspaceDialog id="create-project-dialog" title={t("创建项目")} description={t('项目将归属团队「{team}」。创建后进入项目首页。', { team: selectedTeam.name })} dismissDisabled={createProjectMutation.isPending} onClose={closeProjectDialog}>
        <form onSubmit={submitProject} className="space-y-4">
          {retryTeams && <TaskRefreshWarning retry={retryTeams} />}
          <label className="block text-sm font-semibold text-slate-700">{t("项目名称")} <input name="project-name" autoFocus required value={projectForm.name} onChange={(event) => setProjectForm((value) => ({ ...value, name: event.target.value }))} placeholder={t("例如：Team Synergy")} className="form-control mt-1.5" />
          </label>
          <label className="block text-sm font-semibold text-slate-700">{t("项目简介")} <span className="font-normal text-slate-400">{t("（可选）")}</span>
            <textarea rows={3} value={projectForm.description ?? ''} onChange={(event) => setProjectForm((value) => ({ ...value, description: event.target.value }))} placeholder={t("简要说明项目目标、服务对象或协作范围")} className="mt-1.5 w-full resize-none rounded-lg border border-slate-300 px-3 py-2.5 text-sm leading-6 outline-none focus:border-cyan-600 focus:ring-2 focus:ring-cyan-100" />
          </label>
          <div className="space-y-2"><label className="block text-sm font-semibold text-slate-700">{t('项目访问方式')}</label><FormSelect value={projectForm.member_policy ?? 'team_read'} options={(['private', 'team_read', 'team_write'] as const).map((value) => ({ value, label: projectPolicyLabel(value) }))} onChange={(value) => setProjectForm((form) => ({ ...form, member_policy: value as ProjectMemberPolicy }))} ariaLabel={t('项目访问方式')} placeholder={t('项目访问方式')} /><p className="ui-help">{projectPolicyDescription(projectForm.member_policy ?? 'team_read')}</p></div>
          {createProjectMutation.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{createProjectMutation.error.message}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={closeProjectDialog} disabled={createProjectMutation.isPending} className="ui-button ui-button-secondary">{t("取消")}</button>
            <button disabled={!teamsQuery.isSuccess || createProjectMutation.isPending || !projectForm.name.trim() || !isTeamManager(selectedTeam)} className="ui-button ui-button-primary">{createProjectMutation.isPending ? t("创建中…") : t("创建项目")}</button>
          </div>
        </form>
      </WorkspaceDialog>
    )}

    {editingProject && (
      <WorkspaceDialog id="edit-project-dialog" title={t("编辑项目信息")} description={t("维护项目名称和简介；项目编码和所属团队不会改变。")} onClose={closeProjectEdit} dismissDisabled={savingProject}>
        <form onSubmit={submitProjectInfo} className="space-y-4">
          {retryProjects && <TaskRefreshWarning retry={retryProjects} />}
          <section className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <div className="flex items-center justify-between gap-3 text-xs"><span className="text-slate-500">{t("所属团队")}</span><strong className="text-slate-700">{projectTeamName(editingProject, teams)}</strong></div>
            <div className="mt-2 flex items-center justify-between gap-3 text-xs"><span className="text-slate-500">{t("项目编码")}</span><code className="text-slate-500">{editingProject.code}</code></div>
          </section>
          <label className="block text-sm font-semibold text-slate-700">{t("项目名称")} <input autoFocus required aria-label={t("项目名称")} value={projectName} disabled={savingProject} onChange={(event) => { setProjectName(event.target.value); updateProjectMutation.reset(); }} className="form-control mt-1.5" />
          </label>
          <label className="block text-sm font-semibold text-slate-700">{t("项目简介")} <span className="font-normal text-slate-400">{t("（可选）")}</span>
            <textarea rows={4} aria-label={t("项目简介")} value={projectDescription} disabled={savingProject} onChange={(event) => { setProjectDescription(event.target.value); updateProjectMutation.reset(); }} placeholder={t("简要说明项目目标、服务对象或协作范围")} className="mt-1.5 w-full resize-none rounded-lg border border-slate-300 px-3 py-2.5 text-sm leading-6 outline-none focus:border-cyan-600 focus:ring-2 focus:ring-cyan-100" />
          </label>
          {updateProjectMutation.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{updateProjectMutation.error.message}</p>}
          {updateProjectStatusMutation.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{updateProjectStatusMutation.error.message}</p>}
          <div className="flex items-center justify-between gap-3 pt-2">
            {editingProject.status === 'active' && canProject(editingProject, 'archive') && <button type="button" onClick={() => archiveProject(editingProject)} disabled={!projectsQuery.isSuccess || savingProject} className="ui-button ui-button-danger">{updateProjectStatusMutation.isPending ? t("处理中…") : t("归档项目")}</button>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={closeProjectEdit} disabled={savingProject} className="ui-button ui-button-secondary">{t("取消")}</button>
              <button disabled={!canSaveProject} className="ui-button ui-button-strong">{updateProjectMutation.isPending ? t("保存中…") : t("保存修改")}</button>
            </div>
          </div>
        </form>
      </WorkspaceDialog>
    )}

    {repositoryProject && <ProjectRepositoriesDialog key={repositoryProject.code + ':' + canProject(repositoryProject, 'manage')} project={repositoryProject} retry={retryProjects} onClose={() => setRepositoryCode(undefined)} />}

    {managementTeam && selectedTeam && <TeamManagementDialog key={selectedTeam.code} team={selectedTeam} retry={retryTeams}
      onClose={() => setManagementTeam(null)} />}
    </>
  );
}

function PlusWorkspaceIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function ManageWorkspaceIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><circle cx="7" cy="7" r="2.5" stroke="currentColor" strokeWidth="1.5" /><path d="M2.5 15c.5-2.5 2-3.8 4.5-3.8S11 12.5 11.5 15M13 6.5h4m-2-2v4m-2 4h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function EditWorkspaceIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M13.5 3.5 16.5 6.5M4 16l.7-3.2L13.8 3.7a1.2 1.2 0 0 1 1.7 0l.8.8a1.2 1.2 0 0 1 0 1.7l-9.1 9.1L4 16Z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function RepositoryWorkspaceIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M4 5.5h12v3H4v-3Zm0 6h12v3H4v-3Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><circle cx="6.5" cy="7" r=".7" fill="currentColor" /><circle cx="6.5" cy="13" r=".7" fill="currentColor" /></svg>;
}

function DragHandleIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4"><circle cx="7" cy="5" r="1.2" /><circle cx="13" cy="5" r="1.2" /><circle cx="7" cy="10" r="1.2" /><circle cx="13" cy="10" r="1.2" /><circle cx="7" cy="15" r="1.2" /><circle cx="13" cy="15" r="1.2" /></svg>;
}


export function isTeamManager(team: TeamSummary | null | undefined): boolean {
  return Boolean(team && (team.capabilities ? team.capabilities.manage : team.role === 'owner' || team.role === 'admin'));
}

type TeamMemberChange =
  | { action: 'add'; member: TeamMemberForm }
  | { action: 'role'; memberCode: string; role: AddTeamMemberInput['role'] }
  | { action: 'remove'; memberCode: string };

export function TeamManagementDialog({ team, retry, onClose }: { team: TeamSummary; retry?: () => void; onClose: () => void }) {
  useLocale();
  const queryClient = useQueryClient();
  const currentUserCode = currentPrincipalCode();
  const [panel, setPanel] = useState<'members' | 'details' | 'projects'>('members');
  const [memberForm, setMemberForm] = useState(EMPTY_MEMBER);
  const [teamName, setTeamName] = useState(team.name);
  const [removal, setRemoval] = useState<Member | null>(null);
  const mayManage = isTeamManager(team);
  if (panel === 'projects' && !mayManage) setPanel('members');
  const mayManageMembers = mayManage && (team.capabilities?.manage_members ?? true);
  const mayManageAdmins = mayManageMembers && (team.capabilities?.manage_admins ?? (team.role === 'owner' && !team.ownership_pending));
  const membersKey = ['team-members', team.code] as const;
  const membersQuery = useQuery({ queryKey: membersKey, queryFn: () => listTeamMembers(team.code) });
  const directoryQuery = useQuery({ queryKey: ['user-directory'], queryFn: listUserDirectory, enabled: mayManageMembers && panel === 'members' });
  const members = membersQuery.isSuccess ? membersQuery.data : [];
  const directoryReady = mayManageMembers && membersQuery.isSuccess && directoryQuery.isSuccess;
  const memberCodes = new Set(members.map(member => member.code));
  const availableUsers = directoryReady ? directoryQuery.data.filter(user => !memberCodes.has(user.code)) : [];
  const mayEditMember = (member: Member) => mayManageMembers && member.code !== currentUserCode &&
    canManageMember(mayManageAdmins ? 'owner' : 'admin', member);
  const removingMember = removal && !retry && members.find(member => member.code === removal.code &&
    member.role === removal.role && member.effective_role === removal.effective_role && mayEditMember(member));
  if (removal && !removingMember) setRemoval(null);
  const validSelection = availableUsers.some(user => user.code === memberForm.user_code);
  if ((memberForm.user_code && !validSelection) || (memberForm.role === 'admin' && !mayManageAdmins)) {
    setMemberForm(EMPTY_MEMBER);
  }

  const renameTeamMutation = useMutation({
    mutationFn: (name: string) => renameTeam(team.code, name),
    onSuccess: updated => {
      setTeamName(updated.name);
      void queryClient.invalidateQueries({ queryKey: ['teams'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });
  const change = useMutation({
    mutationFn: async (input: TeamMemberChange) => {
      if (input.action === 'add') await addTeamMember(team.code, input.member);
      else if (input.action === 'role') await updateTeamMemberRole(team.code, input.memberCode, input.role);
      else await removeTeamMember(team.code, input.memberCode);
    },
    onSuccess: (_, input) => {
      if (input.action === 'add') setMemberForm(EMPTY_MEMBER);
      if (input.action === 'remove') setRemoval(null);
    },
    onSettled: async (_, _error, input) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: membersKey }),
        queryClient.invalidateQueries({ queryKey: ['teams'] }),
        ...(input.action === 'remove' ? [queryClient.invalidateQueries({ queryKey: ['projects'] })] : []),
      ]);
    },
  });
  const canAdd = !retry && validSelection && !change.isPending && (memberForm.role === 'member' || (memberForm.role === 'admin' && mayManageAdmins));
  function submitMember(event: FormEvent) {
    event.preventDefault();
    if (canAdd) change.mutate({ action: 'add', member: memberForm });
  }
  const canRename = !retry && mayManage && !renameTeamMutation.isPending && Boolean(teamName.trim()) && teamName.trim() !== team.name;
  function submitTeamName(event: FormEvent) {
    event.preventDefault();
    if (canRename) renameTeamMutation.mutate(teamName.trim());
  }

  return <>
    <WorkspaceDialog id="team-management-dialog" title={t("团队管理")} description={t("管理「{p0}」的成员与权限。", { p0: team.name })} onClose={onClose} dismissDisabled={renameTeamMutation.isPending || change.isPending} size="panel">
      <TaskSyncBoundary retry={retry}>
      <div className="space-y-4">
        <div className="ui-segmented" role="group" aria-label={t('团队管理')}>
          <button type="button" className="ui-segmented-item" aria-pressed={panel === 'members'} onClick={() => setPanel('members')}>{t('团队成员')}</button>
          <button type="button" className="ui-segmented-item" aria-pressed={panel === 'details'} onClick={() => setPanel('details')}>{t('团队信息')}</button>
          {mayManage && <button type="button" className="ui-segmented-item" aria-pressed={panel === 'projects'} onClick={() => setPanel('projects')}>{t('项目归属')}</button>}
        </div>
        {panel === 'details' && <section className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><h3 className="font-bold text-slate-900">{t("团队信息")}</h3><p className="mt-1 text-xs text-slate-500">{t("团队编码固定不变。负责人和管理员可以修改团队名称。")}</p></div>
              <code className="break-all rounded-md bg-white px-2.5 py-1 text-xs text-slate-500">{team.code}</code>
            </div>
          {mayManage ? (
            <form onSubmit={submitTeamName} className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className="min-w-0 flex-1 text-sm font-semibold text-slate-700">{t("团队名称")} <input required aria-label={t("团队名称")} value={teamName} disabled={renameTeamMutation.isPending} onChange={(event) => { setTeamName(event.target.value); renameTeamMutation.reset(); }} className="mt-1.5 h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm outline-none focus:border-cyan-600 focus:ring-2 focus:ring-cyan-100" />
              </label>
              <button disabled={!canRename} className="ui-button ui-button-strong !h-10 self-end">{renameTeamMutation.isPending ? t("保存中…") : t("保存名称")}</button>
            </form>
          ) : (
            <p className="mt-3 text-sm font-semibold text-slate-700">{team.name}</p>
          )}
          {renameTeamMutation.error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{renameTeamMutation.error.message}</p>}
          {renameTeamMutation.isSuccess && <p role="status" className="mt-3 text-xs font-semibold text-emerald-700">{t("团队名称已更新。")}</p>}
        </section>}
        {membersQuery.isSuccess && <OwnershipTransferPanel pendingOnly={panel !== 'details'} scope="team" scopeCode={team.code} teamCode={team.code} ownerCode={team.owner_code} createdByCode={team.created_by_code} pending={team.ownership_pending} mayTransfer={team.capabilities?.transfer ?? (team.role === 'owner' && !team.ownership_pending)} actorRole={team.role} members={members} />}
        {mayManage && panel === 'projects' && <TeamProjectsGovernance teamCode={team.code} />}
        {panel === 'members' && <>
          {mayManageMembers ? (
            <form onSubmit={submitMember} className="rounded-xl bg-slate-50 p-4">
              <h3 className="font-bold text-slate-900">{t("新增团队成员")}</h3>
              <p className="mt-1 text-xs text-slate-500">{t("搜索已有账号并选择角色。新账号需由系统管理员开通。")}</p>
              <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_140px_auto]">
                <PersonSearchSelect
                  required
                  size="roomy"
                  showDetails
                  disabled={change.isPending || !availableUsers.length}
                  value={memberForm.user_code}
                  options={availableUsers}
                  onChange={(user_code) => setMemberForm((value) => ({ ...value, user_code }))}
                  ariaLabel={t("选择团队成员")}
                  placeholder={t("搜索并选择用户")}
                  searchPlaceholder={t("搜索姓名、账号或编码")}
                  emptyMessage={directoryQuery.isLoading ? t("正在加载用户目录…") : t("没有可添加的用户")}
                />
                <select aria-label={t("成员权限")} disabled={change.isPending || !availableUsers.length} value={memberForm.role} onChange={(event) => setMemberForm((value) => ({ ...value, role: event.target.value as AddTeamMemberInput['role'] }))} className="form-control h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm outline-none focus:border-cyan-600 focus:ring-2 focus:ring-cyan-100">
                  <option value="member">{roleMeta("member").label}</option>
                  {mayManageAdmins && <option value="admin">{roleMeta("admin").label}</option>}
                </select>
                <button disabled={!canAdd} className="ui-button ui-button-primary !h-10">{change.isPending && change.variables.action === 'add' ? t("添加中…") : t("添加成员")}</button>
              </div>
              {directoryQuery.isLoading && <p role="status" className="mt-2 text-xs text-slate-500">{t("正在加载用户目录…")}</p>}
              {directoryQuery.error && <p role="alert" className="mt-2 text-xs text-red-700">
                {t("用户目录加载失败：")}{directoryQuery.error.message}{' '}
                <button type="button" className="ui-next-action" onClick={() => void directoryQuery.refetch()}>{t("重试")}</button>
              </p>}
              {directoryReady && !availableUsers.length && <p role="status" className="ui-help mt-2">
                {t("没有可添加的账号。请联系系统管理员为新成员开通或启用账号。")}{' '}
                <button type="button" className="ui-next-action" disabled={directoryQuery.isFetching || membersQuery.isFetching}
                  onClick={() => { void directoryQuery.refetch(); void membersQuery.refetch(); }}>{t("重试")}</button>
              </p>}
              {change.error && change.variables.action === 'add' && <p role="alert" className="mt-3 text-xs text-red-700">{change.error.message}</p>}
            </form>
          ) : (
            <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">{t("只有团队负责人和管理员可以添加成员或修改权限。")}</p>
          )}
          <section>
            <div className="flex items-center justify-between gap-3">
              <div><h3 className="font-bold text-slate-900">{t("团队成员")}</h3><p className="mt-1 text-xs text-slate-500">{t("负责人可以调整管理员。负责人和管理员都能管理普通成员。")}</p></div>
              {membersQuery.isSuccess && <span className="shrink-0 rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600">{t("{count} 人", { count: members.length })}</span>}
            </div>
            <div className="mt-3 divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
              {membersQuery.isLoading && <p className="p-5 text-center text-sm text-slate-400">{t("正在加载成员…")}</p>}
              {membersQuery.error && <p role="alert" className="p-4 text-sm text-red-700">
                {t("成员加载失败：")}{membersQuery.error.message}{' '}
                <button type="button" className="ui-next-action" onClick={() => void membersQuery.refetch()}>{t("重试")}</button>
              </p>}
              {members.map((member) => {
                const nextRole = member.role === 'admin' ? 'member' : 'admin';
                const mayEdit = mayEditMember(member);
                const updating = change.isPending && change.variables.action === 'role' && change.variables.memberCode === member.code;
                const removing = change.isPending && change.variables.action === 'remove' && change.variables.memberCode === member.code;
                const account = member.account ?? (directoryReady ? directoryQuery.data.find(user => user.code === member.code)?.account : undefined);
                return (
                  <div key={member.code} className="flex flex-wrap items-center justify-between gap-3 bg-white px-4 py-3">
                    <div className="min-w-0"><p className="break-words text-sm font-semibold text-slate-800">{member.display_name}{account && <span className="ml-2 font-normal text-cyan-700">@{account}</span>}</p><code className="break-all text-xs text-slate-500">{member.code}</code></div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${member.role === 'owner' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{roleMeta(member.role).label}</span>
                      {mayEdit && (
                        <>
                          {mayManageAdmins && <button type="button" disabled={change.isPending} onClick={() => change.mutate({ action: 'role', memberCode: member.code, role: nextRole })} className="ui-button ui-button-secondary ui-button-compact">{updating ? t("更新中…") : member.role === 'admin' ? t("设为成员") : t("设为管理员")}</button>}
                          <button type="button" disabled={change.isPending} onClick={() => {
                            change.reset();
                            setRemoval(member);
                          }} className="ui-button ui-button-danger ui-button-compact">
                            {removing ? t("移出中…") : t("移出")}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {change.error && change.variables.action === 'role' && <p role="alert" className="mt-3 text-xs text-red-700">{change.error.message}</p>}
          </section>
        </>}
      </div>
      </TaskSyncBoundary>
    </WorkspaceDialog>
    {removingMember && <TeamMemberRemovalDialog teamCode={team.code} member={removingMember}
      pending={change.isPending} error={change.error} onClose={() => setRemoval(null)}
      onConfirm={() => change.mutate({ action: 'remove', memberCode: removingMember.code })} />}
  </>;
}

function TeamMemberRemovalDialog({ teamCode, member, pending, error, onClose, onConfirm }: { teamCode: string; member: Member; pending: boolean; error: Error | null; onClose: () => void; onConfirm: () => void }) {
  useLocale();
  const impact = useQuery({ queryKey: ['team-member-removal-impact', teamCode, member.code], queryFn: () => getTeamMemberRemovalImpact(teamCode, member.code), staleTime: 0 });
  const blocked = (impact.data?.blocked_owned_projects.length ?? 0) > 0 || (impact.data?.open_tasks.length ?? 0) > 0 || (impact.data?.active_runs?.length ?? 0) > 0;
  return <WorkspaceDialog id="team-member-removal" title={t('移出团队成员')} description={member.display_name} dismissDisabled={pending} onClose={onClose}>
    <div className="space-y-4"><p className="ui-help">{t('移出团队将撤销团队继承权限及本团队项目的单独授权。需要继续外部协作时，由项目负责人重新授权。')}</p>
      {impact.isPending && <p className="ui-help">{t('正在检查权限影响…')}</p>}{impact.error && <p role="alert" className="text-sm text-rose-700">
        {impact.error.message}{' '}<button type="button" className="ui-next-action" onClick={() => void impact.refetch()}>{t('重试')}</button>
      </p>}
      {impact.isSuccess && <><h3 className="text-sm font-semibold text-slate-800">{t('受影响的项目')}</h3><ul className="max-h-56 space-y-2 overflow-y-auto">{impact.data.projects.map((project) => <li key={project.project_code} className="flex justify-between gap-3 rounded-lg bg-slate-50 p-3 text-sm"><span className="break-words">{project.name}</span><span className="shrink-0 text-xs text-slate-500">{roleMeta(project.role).label}</span></li>)}</ul>{impact.data.projects.length === 0 && <p className="ui-help">{t('没有需要撤销的项目权限。')}</p>}
        {impact.data.blocked_owned_projects.length > 0 && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"><p>{t('必须先转移以下项目的负责人：')}</p><ul className="mt-2 list-inside list-disc">{impact.data.blocked_owned_projects.map((project) => <li key={project.project_code}>{project.name}</li>)}</ul></div>}
        {impact.data.open_tasks.length > 0 && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"><p>{t('必须先交接以下进行中的工作：')}</p><ul className="mt-2 list-inside list-disc">{impact.data.open_tasks.map((task) => <li key={task.task_code}>{task.title ?? task.task_code}</li>)}</ul></div>}
        {(impact.data.active_runs?.length ?? 0) > 0 && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"><p>{t('必须先交接以下进行中的工作：')}</p><ul className="mt-2 list-inside list-disc">{impact.data.active_runs.map((run) => <li key={run.run_code}>{run.task_code} · {run.run_code}</li>)}</ul></div>}
      </>}
      {error && <p role="alert" className="text-sm text-rose-700">{error.message}</p>}
      <div className="flex justify-end gap-2"><button type="button" onClick={onClose} disabled={pending} className="ui-button ui-button-secondary">{t('取消')}</button><button type="button" disabled={pending || !impact.isSuccess || impact.isFetching || blocked} onClick={onConfirm} className="ui-button ui-button-danger">{pending ? t('移出中…') : t('确认移出')}</button></div>
    </div>
  </WorkspaceDialog>;
}


export function TeamProjectsGovernance({ teamCode }: { teamCode: string }) {
  const projects = useQuery({ queryKey: ['team-projects-governance', teamCode], queryFn: () => listTeamProjectGovernance(teamCode) });
  const activeProjects = projects.isSuccess ? projects.data.filter(project => project.status === 'active') : [];
  return <section className="space-y-3 rounded-xl border border-slate-200 p-4">
    <h3 className="text-sm font-bold text-slate-900">{t('团队项目归属')}</h3>
    <p className="ui-help">{t('你可以查看各项目的负责人。已获项目访问权限的项目可以直接打开。')}</p>
    {projects.isPending && <p className="ui-help">{t('加载中…')}</p>}
    {projects.error && <p role="alert" className="text-xs text-rose-700">
      {projects.error.message}{' '}<button type="button" className="ui-next-action" onClick={() => void projects.refetch()}>{t('重试')}</button>
    </p>}
    {projects.isSuccess && activeProjects.length === 0 && <p className="ui-help">{t('此团队暂无项目。')}</p>}
    <ul className="max-h-64 divide-y divide-slate-100 overflow-y-auto">{activeProjects.map(project => <li key={project.project_code} className="flex items-center justify-between gap-3 py-3">
      <div className="min-w-0"><p className="break-words text-sm font-semibold text-slate-800">{project.name}</p><p className="ui-help mt-1">{t('项目负责人：{name}', { name: project.owner_name || project.owner_user_code || t('待确认唯一负责人') })}</p></div>
      {project.can_access ? <a href={projectWorkspacePath(project.project_code)} className="ui-button ui-button-secondary ui-button-compact shrink-0">{t('打开项目')}</a> : <span className="shrink-0 text-xs text-slate-500">{t('未获项目访问权限')}</span>}
    </li>)}</ul>
  </section>;
}
