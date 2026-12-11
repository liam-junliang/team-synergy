import type { A2ACollabScope } from '../../../packages/contracts/src/agent-network';

export const PROJECT_SECTIONS = ['overview', 'documents', 'understanding', 'plan', 'requirements', 'design', 'board', 'testing', 'defects', 'handovers'] as const;
export type ProjectSection = (typeof PROJECT_SECTIONS)[number];
export type WorkspaceView = 'teams' | 'account' | 'agent' | 'admin' | ProjectSection;
export type AdminSection = 'teams' | 'users' | 'settings' | 'plugins';
export type PluginWorkspaceView = 'market' | 'my' | 'project';
export type AgentMemoryView = 'overview' | 'projects' | 'personal' | 'experiences' | 'processing';
export type ProjectWorkspaceTab = 'overview' | 'structure' | 'architecture' | 'intake';
export const AGENT_WORKSPACE_TABS = ['collab', 'fleet', 'skills', 'plugins', 'memory'] as const;
export const MCP_CONSENT_PATH = '/agent/connect/authorize';
type AgentWorkspaceTab = (typeof AGENT_WORKSPACE_TABS)[number];
type AgentWorkspaceContext = { projectCode?: string; teamCode?: string; agentReturnPath?: string };
type AgentDrawer = 'connect' | 'guide';

function isAgentWorkspaceTab(tab: string | undefined): tab is AgentWorkspaceTab {
  return AGENT_WORKSPACE_TABS.some(section => section === tab);
}

export interface WorkspaceRoute {
  view: WorkspaceView;
  projectCode?: string;
  documentCode?: string;
  folderCode?: string;
  createDocument?: boolean;
  handoverCode?: string;
  taskCode?: string;
  projectTab?: ProjectWorkspaceTab;
  requirementsTab?: 'ideas' | 'topics' | 'documents' | 'checklist';
  testingTab?: 'cases' | 'assets' | 'executions';
  testingCode?: string;
  testingRevision?: string;
  agentTab?: AgentWorkspaceTab | 'authorize' | 'mcp-consent';
  agentDrawer?: AgentDrawer;
  agentSetup?: 'capture';
  agentCollabScope?: A2ACollabScope;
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
  memoryView?: AgentMemoryView;
  memoryNode?: string;
  personalMemoryProject?: string;
  understandingRepository?: string;
  understandingRun?: string;
  understandingNode?: string;
  understandingView?: string;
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
  if (parts[0] === 'agent' && isAgentWorkspaceTab(parts[1])) {
    const params = new URLSearchParams(query);
    const projectCode = params.get('project') || undefined;
    const teamCode = params.get('team') || undefined;
    const returnPath = params.get('return');
    const route: WorkspaceRoute = { view: 'agent', agentTab: parts[1], ...(projectCode ? { projectCode } : {}), ...(teamCode ? { teamCode } : {}),
      ...(returnPath && safeAgentReturnPath(returnPath, projectCode) === returnPath ? { agentReturnPath: returnPath } : {}) };
    if (route.agentTab === 'collab') {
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
      if (params.get('setup') === 'capture') route.agentSetup = 'capture';
      if (drawer === 'connect' || drawer === 'guide') route.agentDrawer = drawer;
      else if (route.agentSetup) route.agentDrawer = 'connect';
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
      if (view === 'overview' || view === 'projects' || view === 'personal' || view === 'experiences' || view === 'processing') {
        route.memoryView = view;
      }
      const node = params.get('node');
      if (node && /^[A-Za-z0-9:_-]{3,80}$/u.test(node)) route.memoryNode = node;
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
      if (route.testingTab === 'assets' && itemCode && params.has('revision')) route.testingRevision = params.get('revision') ?? '';
    }
    if (section === 'overview') {
      const params = new URLSearchParams(query);
      const tab = params.get('tab');
      const documentCode = params.get('document');
      if (tab === 'structure' || tab === 'architecture' || tab === 'intake') route.projectTab = tab;
      if (tab === 'architecture' && documentCode) route.documentCode = documentCode;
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
    if (section === 'board') {
      const tasks = new URLSearchParams(query).getAll('task');
      if (tasks.length === 1 && tasks[0]) route.taskCode = tasks[0];
    }
    if (section === 'requirements') {
      const params = new URLSearchParams(query);
      const documentCode = params.get('document');
      const tab = params.get('tab');
      if (tab === 'structure') return { view: 'overview', projectCode, projectTab: 'structure' };
      route.requirementsTab = tab === 'topics'
        ? 'topics'
        : tab === 'documents'
          ? 'documents'
          : tab === 'checklist' || tab === 'table'
            ? 'checklist'
            : 'ideas';
      if (documentCode) {
        route.documentCode = documentCode;
        if (!tab) route.requirementsTab = 'documents';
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

export function taskWorkspacePath(projectCode: string, taskCode: string): string {
  return `${projectWorkspacePath(projectCode, 'board')}?${new URLSearchParams({ task: taskCode })}`;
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
  if (path?.startsWith('/') && !path.startsWith('//') && !path.startsWith('/agent/') && !path.includes('\\') && isWorkspacePath(path)) {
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
  return `/agent/${tab}${params.size ? `?${params}` : ''}`;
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

export function agentFleetWorkspacePath(context: AgentWorkspaceContext = {}, selection: { drawer?: AgentDrawer; setup?: 'capture' } = {}): string {
  const url = new URL(agentWorkspacePath('fleet', context), 'https://workspace.invalid');
  if (selection.drawer) url.searchParams.set('drawer', selection.drawer);
  if (selection.setup) url.searchParams.set('setup', selection.setup);
  return url.pathname + url.search;
}

export function pluginWorkspacePath(
  context: { projectCode?: string; teamCode?: string; agentReturnPath?: string } = {},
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
  context: { projectCode?: string; teamCode?: string; agentReturnPath?: string } = {},
  selection: { view?: AgentMemoryView; node?: string; sourceProject?: string } = {},
): string {
  const url = agentWorkspacePath('memory', context);
  const values = new URLSearchParams();
  if (selection.view) values.set('memory_view', selection.view);
  if (selection.node) values.set('node', selection.node);
  if (selection.view === 'personal' && selection.sourceProject) values.set('source_project', selection.sourceProject);
  return values.size ? url + (url.includes('?') ? '&' : '?') + values.toString() : url;
}

export function testingWorkspacePath(projectCode: string, tab: 'cases' | 'assets' | 'executions' = 'cases', code?: string, revision?: number): string {
  const params = new URLSearchParams({ tab });
  if (code) params.set('item', code);
  if (revision !== undefined) params.set('revision', String(revision));
  return `${projectWorkspacePath(projectCode, 'testing')}?${params}`;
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

export function requirementWorkspacePath(projectCode: string, options: { documentCode?: string; tab?: 'ideas' | 'topics' | 'documents' | 'checklist' | 'structure' } = {}): string {
  if (options.tab === 'structure') return projectHomeWorkspacePath(projectCode, 'structure');
  const params = new URLSearchParams();
  if (options.tab && options.tab !== 'ideas') params.set('tab', options.tab);
  if (options.documentCode && !options.tab) params.set('tab', 'documents');
  if (options.documentCode) params.set('document', options.documentCode);
  const query = params.size ? `?${params.toString()}` : '';
  return `${projectWorkspacePath(projectCode, 'requirements')}${query}`;
}

/** Recognize UI locations exactly; never swallow API, asset or download paths. */
export function isWorkspacePath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  if (pathname === MCP_CONSENT_PATH || pathname === `${MCP_CONSENT_PATH}/`) return true;
  if (/^\/(?:teams\/?|account\/?)?$/.test(pathname)) return true;
  if (/^\/(?:account\/memory|agent)\/?$/.test(pathname)) return true;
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
