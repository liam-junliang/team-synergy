import type { DeliveryResponsibility } from '../../../packages/contracts/src/task-web-workflow';
import type { A2ACollabScope } from '../../../packages/contracts/src/agent-network';
import { isPublicCode } from '../../../packages/contracts/src/public-code.ts';

export const PROJECT_SECTIONS = ['overview', 'documents', 'understanding', 'plan', 'requirements', 'design', 'board', 'testing', 'defects', 'handovers'] as const;
export type ProjectSection = (typeof PROJECT_SECTIONS)[number];
export type BoardFocus = 'all' | DeliveryResponsibility | 'attention';
export type WorkspaceView = 'teams' | 'account' | 'agent' | 'admin' | ProjectSection;
export type AdminSection = 'teams' | 'users' | 'settings' | 'plugins';
export type PluginWorkspaceView = 'market' | 'my' | 'project';
export type AgentMemoryView = 'overview' | 'episodes' | 'projects' | 'personal' | 'experiences' | 'processing';
export type RequirementTopicTarget = { code: string; entryCode?: string; origin?: 'memory' | { threadCode: string } };
type RequirementOrigin = { topic?: RequirementTopicTarget; taskCode?: string; prototypeCode?: string; threadCode?: string };
export type ProjectWorkspaceTab = 'overview' | 'structure' | 'architecture' | 'intake';
export const AGENT_WORKSPACE_TABS = ['fleet', 'collab', 'memory'] as const;
export const LIBRARY_WORKSPACE_TABS = ['skills', 'plugins'] as const;
export const MCP_CONSENT_PATH = '/agent/connect/authorize';
type AgentWorkspaceTab = (typeof AGENT_WORKSPACE_TABS)[number] | (typeof LIBRARY_WORKSPACE_TABS)[number];
export type AgentWorkspaceContext = { projectCode?: string; teamCode?: string; agentReturnPath?: string };

export function agentContextForProject(context: AgentWorkspaceContext, projectCode?: string): AgentWorkspaceContext {
  if (!projectCode) return {};
  if (context.projectCode !== projectCode) return { projectCode };
  return { projectCode, teamCode: context.teamCode, agentReturnPath: context.agentReturnPath };
}
type AgentDrawer = 'connect' | 'guide';
export type AgentGoal = 'delivery' | 'materials' | 'tools';

function isAgentWorkspaceTab(tab: string | undefined): tab is AgentWorkspaceTab {
  return AGENT_WORKSPACE_TABS.some(section => section === tab) || LIBRARY_WORKSPACE_TABS.some(section => section === tab);
}

export interface WorkspaceRoute {
  view: WorkspaceView;
  projectCode?: string;
  documentCode?: string;
  folderCode?: string;
  createDocument?: boolean;
  handoverCode?: string;
  taskCode?: string;
  defectCode?: string | null;
  prototypeCode?: string | null;
  boardFocus?: BoardFocus;
  boardFeature?: string | null;
  createTask?: boolean;
  projectTab?: ProjectWorkspaceTab;
  repositories?: true;
  requirementsTab?: 'ideas' | 'topics' | 'documents' | 'checklist';
  topicTarget?: RequirementTopicTarget | 'invalid';
  requirementTarget?: ({ code: string } & RequirementOrigin) | 'invalid';
  documentVersion?: { revision: number; taskCode?: string } | 'invalid';
  testingTab?: 'cases' | 'assets' | 'executions';
  testingCode?: string;
  testingRevision?: string;
  testingResult?: string;
  agentTab?: AgentWorkspaceTab | 'authorize' | 'mcp-consent';
  agentDrawer?: AgentDrawer;
  agentSetup?: 'capture' | 'local';
  agentGoal?: AgentGoal;
  agentConnectCode?: string;
  agentPanel?: 'equipment';
  agentCollabScope?: A2ACollabScope;
  agentSessions?: true;
  agentSessionFilter?: 'pending' | 'active' | 'closed';
  agentSessionCode?: string;
  agentSessionPanel?: 'messages' | 'decisions' | 'activity';
  createAgentSession?: true;
  sessionInitiatorCode?: string;
  invalidAgentSession?: true;
  agentThreadCode?: string;
  agentCollabSearch?: string;
  authorizationCode?: string;
  mcpConsentRequest?: string;
  teamCode?: string;
  agentReturnPath?: string;
  adminTab?: AdminSection;
  pluginView?: PluginWorkspaceView;
  pluginCode?: string;
  pluginRevision?: number;
  pluginSkillCode?: string;
  skillCode?: string;
  skillRevision?: number;
  memoryView?: AgentMemoryView;
  memoryNode?: string | null;
  experienceCode?: string | null;
  memorySources?: true;
  memoryTree?: true;
  personalMemoryProject?: string;
  understandingRepository?: string;
  understandingRun?: string;
  understandingNode?: string;
  understandingView?: string;
}

function readRequirementOrigin(params: URLSearchParams): RequirementOrigin {
  const sources = ['topic', 'from_task', 'from_design', 'from_thread'].filter(key => params.has(key));
  if (sources.length !== 1) return {};
  const source = sources[0];
  if (source === 'topic') {
    const topic = readTopicTarget(params);
    return topic === 'invalid' ? {} : { topic };
  }
  const code = singleCode(params, source);
  if (!code) return {};
  if (source === 'from_task') return { taskCode: code };
  return source === 'from_design' ? { prototypeCode: code } : { threadCode: code };
}

function singleCode(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1 && /^[A-Za-z0-9_-]{1,80}$/.test(values[0]) ? values[0] : undefined;
}

function readTopicTarget(params: URLSearchParams): RequirementTopicTarget | 'invalid' {
  const code = singleCode(params, 'topic');
  const entryCode = singleCode(params, 'entry');
  if (!code || (params.has('entry') && !entryCode) || params.getAll('tab').length !== 1) return 'invalid';
  const target: RequirementTopicTarget = { code };
  if (entryCode) target.entryCode = entryCode;
  const threadCode = singleCode(params, 'thread');
  if (threadCode && !params.has('from')) target.origin = { threadCode };
  if (singleCode(params, 'from') === 'memory' && !params.has('thread')) target.origin = 'memory';
  return target;
}

export function parseWorkspacePath(pathname: string): WorkspaceRoute {
  const [path, query = ''] = (migratedAgentWorkspacePath(pathname) ?? pathname).split('#', 1)[0].split('?');
  const parts = (path ?? '').split('/').filter(Boolean);
  if (parts[0] === 'admin') {
    return { view: 'admin', adminTab: parts[1] === 'settings' || parts[1] === 'users' || parts[1] === 'plugins' ? parts[1] : 'teams' };
  }
  if (path === MCP_CONSENT_PATH || path === `${MCP_CONSENT_PATH}/`) {
    const requests = new URLSearchParams(query).getAll('request');
    const request = requests.length === 1 && /^[a-f0-9]{64}$/.test(requests[0]) ? requests[0] : undefined;
    return { view: 'agent', agentTab: 'mcp-consent', ...(request ? { mcpConsentRequest: request } : {}) };
  }
  if (parts[0] === 'agent' && parts[1] === 'authorize') {
    const code = new URLSearchParams(query).get('code')?.trim().toUpperCase();
    return { view: 'agent', agentTab: 'authorize', ...(code ? { authorizationCode: code.slice(0, 32) } : {}) };
  }
  if (isAgentWorkspaceTab(parts[1]) && parts[0] === (LIBRARY_WORKSPACE_TABS.some(tab => tab === parts[1]) ? 'library' : 'agent')) {
    const params = new URLSearchParams(query);
    const projectCode = params.get('project') || undefined;
    const teamCode = params.get('team') || undefined;
    const returnPath = params.get('return');
    const route: WorkspaceRoute = { view: 'agent', agentTab: parts[1], ...(projectCode ? { projectCode } : {}), ...(teamCode ? { teamCode } : {}),
      ...(returnPath && safeAgentReturnPath(returnPath, projectCode) === returnPath ? { agentReturnPath: returnPath } : {}) };
    if (route.agentTab === 'collab') {
      if (params.get('view') === 'sessions') {
        route.agentSessions = true;
        const task = singleCode(params, 'task');
        const session = singleCode(params, 'session');
        const filter = singleCode(params, 'filter');
        const panel = singleCode(params, 'panel');
        const agent = singleCode(params, 'agent');
        const create = singleCode(params, 'create') === '1';
        // A stale or ambiguous deep link must never silently pick another project, session or initiator.
        if (params.getAll('view').length !== 1 || (params.has('project') && !singleCode(params, 'project'))
          || (params.has('task') && !task) || (params.has('session') && (!session || create))
          || (params.has('create') && !create) || (params.has('agent') && (!agent || !create))) {
          route.invalidAgentSession = true;
          return route;
        }
        if (task) route.taskCode = task;
        if (!session && !create && (filter === 'pending' || filter === 'active' || filter === 'closed')) route.agentSessionFilter = filter;
        if (session) {
          route.agentSessionCode = session;
          if (panel === 'messages' || panel === 'decisions' || panel === 'activity') route.agentSessionPanel = panel;
        }
        if (create) route.createAgentSession = true;
        if (agent) route.sessionInitiatorCode = agent;
        return route;
      }
      const scope = params.get('scope');
      if (scope === 'all' || scope === 'pending' || scope === 'public' || scope === 'private') route.agentCollabScope = scope;
      const task = params.get('task');
      const thread = params.get('thread');
      const search = params.get('q');
      if (task) route.taskCode = task;
      if (thread) route.agentThreadCode = thread;
      if (search) route.agentCollabSearch = search;
    }
    if (route.agentTab === 'fleet') {
      const drawer = params.get('drawer');
      const setup = params.get('setup');
      if (setup === 'capture' || setup === 'local') route.agentSetup = setup;
      if (drawer === 'connect' || drawer === 'guide') route.agentDrawer = drawer;
      else if (route.agentSetup) route.agentDrawer = 'connect';
      if (!route.agentDrawer && params.getAll('panel').length === 1 && params.get('panel') === 'equipment') {
        route.agentPanel = 'equipment';
        const skill = singleCode(params, 'skill');
        if (skill) {
          route.skillCode = skill;
          const revisions = params.getAll('revision');
          if (revisions.length === 1 && /^[1-9]\d*$/.test(revisions[0]) && Number.isSafeInteger(Number(revisions[0]))) {
            route.skillRevision = Number(revisions[0]);
          }
        }
      }
      const goal = params.get('goal');
      if (route.agentDrawer === 'connect') {
        if (route.agentSetup !== 'capture' && params.has('agent')) {
          // Preserve an invalid target. Never turn a malformed project link into account setup.
          const invalidProject = params.has('project') && !singleCode(params, 'project');
          route.agentConnectCode = invalidProject ? '' : singleCode(params, 'agent') ?? '';
        } else if (goal === 'materials' || goal === 'tools') route.agentGoal = goal;
      }
    }
    if (route.agentTab === 'plugins') {
      const view = params.get('view');
      if (view === 'market' || view === 'my' || view === 'project') route.pluginView = view;
      const skill = params.get('skill');
      if (skill && /^[A-Za-z0-9_-]{1,80}$/.test(skill)) route.pluginSkillCode = skill;
      const codes = params.getAll('plugin');
      if (codes.length === 1 && /^[A-Za-z0-9_-]{1,80}$/.test(codes[0])) {
        route.pluginCode = codes[0];
        const revision = Number(params.get('revision'));
        if (Number.isSafeInteger(revision) && revision > 0) route.pluginRevision = revision;
      }
    }
    if (route.agentTab === 'skills') {
      const code = params.get('skill');
      if (code && /^[A-Za-z0-9_-]{1,80}$/.test(code)) route.skillCode = code;
    }
    if (route.agentTab === 'memory') {
      const view = params.get('memory_view') ?? params.get('view');
      if (view === 'overview' || view === 'episodes' || view === 'projects' || view === 'personal' || view === 'experiences' || view === 'processing') {
        route.memoryView = view;
      }
      const nodes = params.getAll('node');
      if (nodes.length && (!route.memoryView || route.memoryView === 'projects')) {
        route.memoryNode = nodes.length === 1 && /^[A-Za-z0-9:_-]{3,80}$/u.test(nodes[0]) ? nodes[0] : null;
      }
      if (route.memoryView === 'experiences' && params.has('experience')) {
        const root = singleCode(params, 'experience');
        const projectOnly = !params.has('scope') || singleCode(params, 'scope') === 'project';
        // Distinguish a broken link from browsing without a target.
        route.experienceCode = singleCode(params, 'project') && params.getAll('memory_view').length === 1
          && !params.has('view') && projectOnly && isPublicCode(root) ? root : null;
      }
      if (route.memoryView === 'projects' && !nodes.length && params.get('panel') === 'sources') route.memorySources = true;
      if (route.memoryView === 'personal' && params.getAll('panel').length === 1 && params.get('panel') === 'tree') route.memoryTree = true;
      const sourceProject = params.get('source_project');
      if (route.memoryView === 'personal' && sourceProject) route.personalMemoryProject = sourceProject;
    }
    return route;
  }
  if (parts[0] === 'projects' && parts[1]) {
    let projectCode: string;
    try { projectCode = decodeURIComponent(parts[1]); } catch { return { view: 'teams' }; }
    if (parts[2] === 'baselines') {
      return { view: 'requirements', projectCode, requirementsTab: 'documents' };
    }
    const section = PROJECT_SECTIONS.includes(parts[2] as ProjectSection) ? parts[2] as ProjectSection : 'overview';
    const route: WorkspaceRoute = { view: section, projectCode };
    if (section === 'design') {
      const params = new URLSearchParams(query);
      if (params.has('prototype')) route.prototypeCode = singleCode(params, 'prototype') ?? null;
    }
    if (section === 'understanding') {
      const params = new URLSearchParams(query);
      route.understandingRepository = params.get('repository') || undefined;
      route.understandingRun = params.get('run') || undefined;
      route.understandingNode = params.get('node') || undefined;
      route.understandingView = params.get('view') || undefined;
    }
    if (section === 'testing') {
      const params = new URLSearchParams(query);
      const tab = params.get('tab');
      route.testingTab = tab === 'assets' || tab === 'executions' ? tab : 'cases';
      const itemCode = params.get('item');
      if (itemCode) route.testingCode = itemCode;
      if (route.testingTab !== 'executions' && itemCode && params.has('revision')) route.testingRevision = params.get('revision') ?? '';
      if (route.testingTab === 'executions' && itemCode && params.has('result')) route.testingResult = params.get('result') ?? '';
    }
    if (section === 'overview') {
      const params = new URLSearchParams(query);
      const tab = params.get('tab');
      const documentCode = params.get('document');
      if (tab === 'structure' || tab === 'architecture' || tab === 'intake') route.projectTab = tab;
      if (tab === 'architecture' && documentCode) route.documentCode = documentCode;
      if (parts[2] === 'overview' && parts.length === 3 && !params.has('tab') &&
        params.getAll('repositories').length === 1 && params.get('repositories') === '1') route.repositories = true;
    }
    if (section === 'documents') {
      const params = new URLSearchParams(query);
      const documentCode = params.get('document');
      const folderCode = params.get('folder');
      if (documentCode) route.documentCode = documentCode;
      if (folderCode) route.folderCode = folderCode;
      if (folderCode && params.get('create') === 'document') route.createDocument = true;
    }
    if (section === 'handovers') {
      const handoverCode = new URLSearchParams(query).get('handover');
      if (handoverCode) route.handoverCode = handoverCode;
    }
    if (section === 'defects') {
      const params = new URLSearchParams(query);
      if (params.has('defect')) route.defectCode = singleCode(params, 'defect') ?? null;
    }
    if (section === 'board') {
      const params = new URLSearchParams(query);
      const tasks = params.getAll('task');
      if (params.has('feature')) route.boardFeature = singleCode(params, 'feature') ?? null;
      const focus = params.getAll('focus');
      if (focus.length === 1 && (focus[0] === 'execution' || focus[0] === 'review' || focus[0] === 'coordination' || focus[0] === 'attention')) route.boardFocus = focus[0];
      if (tasks.length === 1 && tasks[0]) route.taskCode = tasks[0];
      if (route.boardFeature !== null && !tasks.length && params.getAll('create').length === 1 && params.get('create') === 'task') route.createTask = true;
    }
    if (section === 'requirements') {
      const params = new URLSearchParams(query);
      const documentCode = params.get('document');
      const tab = params.get('tab');
      if (tab === 'structure') return { view: 'overview', projectCode, projectTab: 'structure' };
      if (tab === 'topics' && (params.has('topic') || params.has('entry') || params.has('thread') || params.get('from') === 'memory')) {
        route.topicTarget = readTopicTarget(params);
      }
      route.requirementsTab = tab === 'topics'
        ? 'topics'
        : tab === 'documents'
          ? 'documents'
          : tab === 'checklist' || tab === 'table'
            ? 'checklist'
            : 'ideas';
      if (route.requirementsTab === 'checklist' && params.has('requirement')) {
        const code = singleCode(params, 'requirement');
        route.requirementTarget = code && params.getAll('tab').length === 1
          ? { code, ...readRequirementOrigin(params) } : 'invalid';
      }
      if (documentCode) {
        route.documentCode = documentCode;
        if (!tab) route.requirementsTab = 'documents';
      }
      if ((!tab || tab === 'documents') && params.has('revision')) {
        route.requirementsTab = 'documents';
        const raw = params.get('revision') ?? '';
        const revision = Number(raw);
        const taskCode = singleCode(params, 'from_task');
        route.documentVersion = params.getAll('document').length === 1 && documentCode?.trim()
          && params.getAll('revision').length === 1 && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(revision)
          ? { revision, ...(taskCode && { taskCode }) } : 'invalid';
      }
    }
    return route;
  }
  if (parts[0] === 'account') return { view: 'account' };
  return { view: 'teams' };
}

export function projectWorkspacePath(projectCode: string, section: ProjectSection = 'overview'): string {
  return `/projects/${encodeURIComponent(projectCode)}/${section}`;
}

export function designWorkspacePath(projectCode: string, prototypeCode?: string): string {
  const base = projectWorkspacePath(projectCode, 'design');
  return prototypeCode ? `${base}?${new URLSearchParams({ prototype: prototypeCode })}` : base;
}

export function defectWorkspacePath(projectCode: string, defectCode?: string): string {
  const base = projectWorkspacePath(projectCode, 'defects');
  return defectCode ? base + '?' + new URLSearchParams({ defect: defectCode }) : base;
}

export function taskBoardPath(projectCode: string, focus: BoardFocus = 'all', selection?: { task: string } | { create: 'task' }, featureCode?: string): string {
  const params = new URLSearchParams(selection);
  if (focus !== 'all') params.set('focus', focus);
  if (featureCode) params.set('feature', featureCode);
  return projectWorkspacePath(projectCode, 'board') + (params.size ? '?' + params : '');
}

export function taskWorkspacePath(projectCode: string, taskCode: string, focus?: BoardFocus, featureCode?: string): string {
  return taskBoardPath(projectCode, focus, { task: taskCode }, featureCode);
}

export function personalMemoryWorkspacePath(projectCode?: string): string {
  return agentMemoryWorkspacePath({}, { view: 'personal', sourceProject: projectCode });
}

export function codeUnderstandingPath(projectCode: string, selection: { repository?: string; run?: string; node?: string; view?: string } = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(selection)) if (value) params.set(key, value);
  return `${projectWorkspacePath(projectCode, 'understanding')}${params.size ? `?${params}` : ''}`;
}

export function safeAgentReturnPath(path?: string | null, projectCode?: string): string {
  if (path?.startsWith('/') && !path.startsWith('//') && !path.startsWith('/agent/') && !path.startsWith('/library/') && !path.includes('\\') && isWorkspacePath(path)) {
    const route = parseWorkspacePath(path);
    if (route.view !== 'agent' && (!projectCode || route.projectCode === projectCode)) return path;
  }
  return projectCode ? projectWorkspacePath(projectCode) : '/teams';
}

export function agentWorkspacePath(tab: AgentWorkspaceTab = 'collab', context: AgentWorkspaceContext = {}): string {
  const params = new URLSearchParams();
  if (context.projectCode) params.set('project', context.projectCode);
  if (context.teamCode) params.set('team', context.teamCode);
  if (context.agentReturnPath) params.set('return', safeAgentReturnPath(context.agentReturnPath, context.projectCode));
  const area = LIBRARY_WORKSPACE_TABS.some(item => item === tab) ? 'library' : 'agent';
  return `/${area}/${tab}${params.size ? `?${params}` : ''}`;
}

export function agentCollabWorkspacePath(context: AgentWorkspaceContext = {}, selection: {
  taskCode?: string; threadCode?: string; scope?: A2ACollabScope; q?: string;
} = {}): string {
  const url = new URL(agentWorkspacePath('collab', context), 'https://workspace.invalid');
  if (selection.taskCode) url.searchParams.set('task', selection.taskCode);
  if (selection.threadCode) url.searchParams.set('thread', selection.threadCode);
  if (selection.scope) url.searchParams.set('scope', selection.scope);
  if (selection.q) url.searchParams.set('q', selection.q);
  return url.pathname + url.search;
}

export function agentSessionWorkspacePath(context: AgentWorkspaceContext = {}, selection: {
  taskCode?: string; sessionCode?: string; create?: boolean; initiatorCode?: string; panel?: WorkspaceRoute['agentSessionPanel'];
  filter?: WorkspaceRoute['agentSessionFilter'];
} = {}): string {
  const url = new URL(agentCollabWorkspacePath(context, { taskCode: selection.taskCode }), 'https://workspace.invalid');
  url.searchParams.set('view', 'sessions');
  if (selection.create) {
    url.searchParams.set('create', '1');
    if (selection.initiatorCode) url.searchParams.set('agent', selection.initiatorCode);
  } else if (selection.sessionCode) {
    url.searchParams.set('session', selection.sessionCode);
    if (selection.panel) url.searchParams.set('panel', selection.panel);
  } else if (selection.filter) {
    url.searchParams.set('filter', selection.filter);
  }
  return url.pathname + url.search;
}

export function agentFleetWorkspacePath(context: AgentWorkspaceContext = {}, selection: {
  panel?: 'equipment'; skillCode?: string; skillRevision?: number;
  drawer?: AgentDrawer; setup?: WorkspaceRoute['agentSetup']; goal?: AgentGoal; agentCode?: string;
} = {}): string {
  const url = new URL(agentWorkspacePath('fleet', context), 'https://workspace.invalid');
  if (selection.panel === 'equipment' && !selection.drawer && !selection.setup) {
    url.searchParams.set('panel', selection.panel);
    if (isPublicCode(selection.skillCode)) {
      url.searchParams.set('skill', selection.skillCode);
      if (selection.skillRevision && Number.isSafeInteger(selection.skillRevision) && selection.skillRevision > 0) {
        url.searchParams.set('revision', String(selection.skillRevision));
      }
    }
  }
  if (selection.drawer) url.searchParams.set('drawer', selection.drawer);
  if (selection.setup) url.searchParams.set('setup', selection.setup);
  if (selection.drawer === 'connect') {
    if (selection.setup !== 'capture' && selection.agentCode) url.searchParams.set('agent', selection.agentCode);
    else if (selection.goal && selection.goal !== 'delivery') url.searchParams.set('goal', selection.goal);
  }
  return url.pathname + url.search;
}

export function pluginWorkspacePath(
  context: AgentWorkspaceContext = {},
  selection: { view?: PluginWorkspaceView; code?: string; revision?: number; skillCode?: string } = {},
): string {
  const url = agentWorkspacePath('plugins', context);
  const values = new URLSearchParams();
  if (selection.view) values.set('view', selection.view);
  if (selection.skillCode) values.set('skill', selection.skillCode);
  if (selection.code) values.set('plugin', selection.code);
  if (selection.code && selection.revision) values.set('revision', String(selection.revision));
  return values.size ? url + (url.includes('?') ? '&' : '?') + values.toString() : url;
}

export function agentMemoryWorkspacePath(
  context: AgentWorkspaceContext = {},
  selection: { view?: AgentMemoryView; node?: string; experienceCode?: string; showSources?: boolean; showTree?: boolean; sourceProject?: string } = {},
): string {
  const url = agentWorkspacePath('memory', context);
  const values = new URLSearchParams();
  if (selection.view) values.set('memory_view', selection.view);
  if (selection.view === 'experiences' && context.projectCode && isPublicCode(selection.experienceCode)) values.set('experience', selection.experienceCode);
  if (selection.node && (!selection.view || selection.view === 'projects')) values.set('node', selection.node);
  else if (selection.view === 'projects' && selection.showSources) values.set('panel', 'sources');
  else if (selection.view === 'personal' && selection.showTree) values.set('panel', 'tree');
  if (selection.view === 'personal' && selection.sourceProject) values.set('source_project', selection.sourceProject);
  return values.size ? url + (url.includes('?') ? '&' : '?') + values.toString() : url;
}

export function testingWorkspacePath(projectCode: string, tab: 'cases' | 'assets' | 'executions' = 'cases', code?: string, revision?: number): string {
  const params = new URLSearchParams({ tab });
  if (code) params.set('item', code);
  if (revision !== undefined) params.set('revision', String(revision));
  return `${projectWorkspacePath(projectCode, 'testing')}?${params}`;
}

export function testResultWorkspacePath(projectCode: string, execution: string, result: string): string {
  return testingWorkspacePath(projectCode, 'executions', execution) + '&' + new URLSearchParams({ result });
}

export function taskArtifactTestingPath(artifact: { project_code: string; uri: string }, projectCode: string): string | undefined {
  if (artifact.project_code !== projectCode) return undefined;
  const asset = /^tsp:test-asset\/([0-9A-HJKMNP-TV-Z]{20})@([1-9]\d*)$/.exec(artifact.uri);
  if (asset) {
    const revision = Number(asset[2]);
    return Number.isSafeInteger(revision) ? testingWorkspacePath(projectCode, 'assets', asset[1], revision) : undefined;
  }
  const execution = /^tsp:test-execution\/([0-9A-HJKMNP-TV-Z]{20})$/.exec(artifact.uri);
  return execution ? testingWorkspacePath(projectCode, 'executions', execution[1]) : undefined;
}

export function projectRepositoriesWorkspacePath(projectCode: string): string {
  return projectWorkspacePath(projectCode) + '?repositories=1';
}

export function projectHomeWorkspacePath(projectCode: string, tab: ProjectWorkspaceTab = 'overview', documentCode?: string): string {
  const params = new URLSearchParams();
  if (tab !== 'overview') params.set('tab', tab);
  if (tab === 'architecture' && documentCode) params.set('document', documentCode);
  return `${projectWorkspacePath(projectCode)}${params.size ? `?${params.toString()}` : ''}`;
}

/** Keep old functional-module bookmarks, including query context and heading fragments. */
export function migratedProjectStructurePath(path: string): string | null {
  const url = new URL(path, 'https://workspace.invalid');
  if (!/^\/projects\/[^/]+\/requirements\/?$/.test(url.pathname) || url.searchParams.get('tab') !== 'structure') return null;
  if (!isWorkspacePath(url.pathname)) return null;
  url.pathname = url.pathname.replace(/\/requirements\/?$/, '/overview');
  return `${url.pathname}${url.search}${url.hash}`;
}

export function migratedAgentWorkspacePath(path: string): string | null {
  if (/^\/agent\/(skills|plugins)\/?(?:[?#]|$)/.test(path)) return path.replace('/agent/', '/library/');
  if (!/^\/(?:agent(?:\/(?:connect|guide))?|account\/memory)\/?(?:[?#]|$)/.test(path)) return null;
  const url = new URL(path, 'https://workspace.invalid');
  const pathname = url.pathname.replace(/\/$/, '');
  if (pathname === '/agent') url.pathname = '/agent/collab';
  else if (pathname === '/account/memory') {
    url.pathname = '/agent/memory';
    const sourceProject = url.searchParams.get('project');
    if (sourceProject) {
      url.searchParams.delete('project');
      url.searchParams.set('source_project', sourceProject);
      if (!url.searchParams.has('memory_view') && !url.searchParams.has('view')) url.searchParams.set('memory_view', 'personal');
    }
  }
  else {
    url.pathname = '/agent/fleet';
    url.searchParams.set('drawer', pathname === '/agent/connect' ? 'connect' : 'guide');
  }
  return url.pathname + url.search + url.hash;
}

export function projectDocumentWorkspacePath(projectCode: string, documentCode: string): string {
  return `${projectWorkspacePath(projectCode, 'documents')}?${new URLSearchParams({ document: documentCode }).toString()}`;
}

export function projectFolderWorkspacePath(projectCode: string, folderCode: string, createDocument = false): string {
  const params = new URLSearchParams({ folder: folderCode });
  if (createDocument) params.set('create', 'document');
  return `${projectWorkspacePath(projectCode, 'documents')}?${params.toString()}`;
}

export function requirementWorkspacePath(projectCode: string, options: RequirementOrigin & {
  documentCode?: string; tab?: WorkspaceRoute['requirementsTab'] | 'structure';
  requirementCode?: string; revision?: number;
} = {}): string {
  if (options.tab === 'structure') return projectHomeWorkspacePath(projectCode, 'structure');
  const params = new URLSearchParams();
  const tab = options.tab ?? (options.requirementCode ? 'checklist' : options.topic ? 'topics' : options.documentCode ? 'documents' : 'ideas');
  if (tab !== 'ideas') params.set('tab', tab);
  if (options.documentCode) params.set('document', options.documentCode);
  if (tab === 'documents' && options.documentCode && options.revision !== undefined) {
    params.set('revision', String(options.revision));
    if (options.taskCode) params.set('from_task', options.taskCode);
  }
  if (tab === 'checklist' && options.requirementCode) {
    params.set('requirement', options.requirementCode);
    if (!options.topic) {
      if (options.taskCode) params.set('from_task', options.taskCode);
      else if (options.prototypeCode) params.set('from_design', options.prototypeCode);
      else if (options.threadCode) params.set('from_thread', options.threadCode);
    }
  }
  if (options.topic && (tab === 'topics' || (tab === 'checklist' && options.requirementCode))) {
    const { code, entryCode, origin } = options.topic;
    params.set('topic', code);
    if (entryCode) params.set('entry', entryCode);
    if (origin === 'memory') params.set('from', origin);
    else if (origin) params.set('thread', origin.threadCode);
  }
  const query = params.size ? `?${params.toString()}` : '';
  return `${projectWorkspacePath(projectCode, 'requirements')}${query}`;
}

/** Recognize UI locations exactly; never swallow API, asset or download paths. */
export function isWorkspacePath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  if (pathname === MCP_CONSENT_PATH || pathname === `${MCP_CONSENT_PATH}/`) return true;
  if (/^\/(?:teams\/?|account\/?)?$/.test(pathname)) return true;
  if (/^\/(?:account\/memory|agent)\/?$/.test(pathname)) return true;
  if (/^\/library\/(skills|plugins)\/?$/.test(pathname)) return true;
  const agent = /^\/agent\/([^/]+)\/?$/.exec(pathname);
  if (agent) return agent[1] === 'authorize' || agent[1] === 'connect' || agent[1] === 'guide' || isAgentWorkspaceTab(agent[1]);
  if (/^\/admin(?:\/(?:teams|users|settings|plugins))?\/?$/.test(pathname)) return true;
  const match = /^\/projects\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!match) return false;
  try { decodeURIComponent(match[1]); } catch { return false; }
  return !match[2] || PROJECT_SECTIONS.includes(match[2] as ProjectSection)
    || ['baselines', 'orchestration', 'acceptance'].includes(match[2]);
}

export function legacyWorkspacePath(hash: string): string | null {
  const path = hash.startsWith('#/') ? hash.slice(1) : '';
  return isWorkspacePath(path) ? path : null;
}

export function workspaceShareUrl(path: string, baseUrl: string): string {
  return new URL(path, baseUrl).href;
}

export function workspacePathAfterLogin(href: string, isSystemAdmin: boolean): string {
  const location = new URL(href);
  const legacy = legacyWorkspacePath(location.hash);
  const consent = parseWorkspacePath(`${location.pathname}${location.search}`);
  if (consent.agentTab === 'mcp-consent') return MCP_CONSENT_PATH + (consent.mcpConsentRequest ? `?request=${consent.mcpConsentRequest}` : '');
  if (legacy) return isSystemAdmin && parseWorkspacePath(legacy).view === 'teams' ? '/admin/teams' : migratedAgentWorkspacePath(legacy) ?? legacy;
  if (isSystemAdmin && /^\/(?:teams\/?)?$/.test(location.pathname)) return '/admin/teams';
  if (location.pathname !== '/' && isWorkspacePath(location.pathname)) {
    const path = `${location.pathname}${location.search}${location.hash}`;
    return migratedAgentWorkspacePath(path) ?? path;
  }
  return isSystemAdmin ? '/admin/teams' : '/teams';
}
