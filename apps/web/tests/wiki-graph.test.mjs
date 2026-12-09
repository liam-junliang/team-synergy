import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';

let vite, routing, navigation, switching, layout, api, projectGraphUi, personalGraphUi, agentUi;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false },
  });
  [routing, navigation, switching, layout, api, projectGraphUi, personalGraphUi, agentUi] = await Promise.all([
    'workspaceRouting.ts',
    'workspaceNavigation.ts',
    'projectSwitching.ts',
    'wikiGraphLayout.ts',
    'wikiGraphApi.ts',
    'WikiKnowledgeGraph.tsx',
    'PersonalMemoryGraph.tsx',
    'AgentWorkspace.tsx',
  ].map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => { await vite?.close(); });

const sampleProjectGraph = {
  projectCode: 'PROJ0000000000000001',
  projectName: '示例项目',
  canWrite: true,
  nodes: [
    { key: 'root:project:PROJ0000000000000001', kind: 'project_root', code: 'PROJ0000000000000001', title: '示例项目', summary: '根', state: 'structure', inDegree: 0, outDegree: 0 },
    { key: 'folder:FOLD0000000000000001', kind: 'folder', code: 'FOLD0000000000000001', title: '架构设计', summary: '系统目录', state: 'structure', parentKey: 'root:project:PROJ0000000000000001', inDegree: 0, outDegree: 0 },
    { key: 'material:requirement:REQ00000000000000001', kind: 'material_requirement', code: 'REQ00000000000000001', title: '退款需求规范', summary: '超过七天需人工审核', state: 'documented', sourceKind: 'requirement', path: 'requirement/REQ00000000000000001.md', revision: 2, sourceCitation: 'REV00000000000000001', parentKey: 'root:project:PROJ0000000000000001', inDegree: 1, outDegree: 0 },
    { key: 'material:architecture:ARCH0000000000000001', kind: 'material_architecture', code: 'ARCH0000000000000001', title: '支付架构图', summary: '支付和退款服务拓扑', state: 'documented', sourceKind: 'architecture', path: 'architecture/ARCH0000000000000001.md', revision: 1, sourceCitation: 'REV00000000000000002', parentKey: 'folder:FOLD0000000000000001', inDegree: 0, outDegree: 1 },
  ],
  edges: [
    { id: 'h:root->folder', source: 'root:project:PROJ0000000000000001', target: 'folder:FOLD0000000000000001', origin: 'hierarchy', relationType: 'contains' },
    { id: 'h:folder->arch', source: 'folder:FOLD0000000000000001', target: 'material:architecture:ARCH0000000000000001', origin: 'hierarchy', relationType: 'contains' },
    { id: 'm:LINK0000000000000001', linkCode: 'LINK0000000000000001', source: 'material:architecture:ARCH0000000000000001', target: 'material:requirement:REQ00000000000000001', origin: 'manual', relationType: 'depends_on', note: '遵循退款规则', targetObservedRevision: 1, targetCurrentRevision: 2, targetRevisionDrift: true },
  ],
  counts: { nodes: 4, materials: 2, decisions: 0, experiences: 0, digests: 0, folders: 1, modules: 0, edges: 3, hierarchyEdges: 2, extractedEdges: 0, manualEdges: 1 },
  truncated: false,
  observedAt: '2026-12-09T02:00:00Z',
};

test('Agent Integration Memory route parses memory_view and node, and project switching clears previous node', () => {
  assert.ok(routing.AGENT_WORKSPACE_TABS.includes('memory'));
  const path = routing.agentMemoryWorkspacePath({ projectCode: 'P1' }, { view: 'projects', node: 'material:project:CODE1' });
  assert.equal(routing.isWorkspacePath(path), true);
  const parsed = routing.parseWorkspacePath(path);
  assert.deepEqual(parsed, { view: 'agent', agentTab: 'memory', projectCode: 'P1', memoryView: 'projects', memoryNode: 'material:project:CODE1' });
  const switched = routing.parseWorkspacePath(switching.projectSwitchPath(parsed, 'P2'));
  assert.deepEqual(switched, { view: 'agent', agentTab: 'memory', projectCode: 'P2', memoryView: 'projects' });
});

test('tree-seeded force layout is deterministic and filterProjectGraphData supports skeleton toggle and hop focus', () => {
  const first = layout.computeTreeSeededForceLayout(sampleProjectGraph.nodes, sampleProjectGraph.edges);
  const second = layout.computeTreeSeededForceLayout(sampleProjectGraph.nodes, sampleProjectGraph.edges);
  assert.deepEqual(first.nodes.map(n => [n.node.key, n.x, n.y]), second.nodes.map(n => [n.node.key, n.x, n.y]));

  const noSkeleton = layout.filterProjectGraphData(sampleProjectGraph, {
    showHierarchy: false, category: 'all', search: '退款', selectedKey: undefined, focusMode: 'all',
  });
  assert.equal(noSkeleton.nodes.length, 2);
  assert.equal(noSkeleton.edges.length, 1);
  assert.equal(noSkeleton.matchedKeys.has('material:requirement:REQ00000000000000001'), true);

  const hop1 = layout.filterProjectGraphData(sampleProjectGraph, {
    showHierarchy: false, category: 'all', search: '', selectedKey: 'material:architecture:ARCH0000000000000001', focusMode: 'hop1',
  });
  assert.equal(hop1.nodes.length, 2);
});

test('WikiKnowledgeGraph and PersonalMemoryGraph render PG-first badges, drift alerts, and isolated one-way jump cards', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(api.projectWikiGraphKey('ALICE', sampleProjectGraph.projectCode), sampleProjectGraph);
  client.setQueryData(api.personalWikiGraphKey('ALICE'), {
    ownerCode: 'ALICE',
    nodes: [
      { key: 'root:account:ALICE', kind: 'account_root', code: 'ALICE', title: 'Alice 的个人记忆', summary: '私有', state: 'structure' },
      { key: 'personal-group:global', kind: 'personal_group_global', code: 'global', title: '跨项目全局偏好', summary: '全局', parentKey: 'root:account:ALICE', state: 'structure' },
      {
        key: 'personal_experience:EXP00000000000000001', kind: 'personal_experience', code: 'EXP00000000000000001',
        title: 'Gateway (v2.1): 超时', summary: '调大连接池', parentKey: 'root:account:ALICE', state: 'clue',
        projectRefs: [
          { projectCode: sampleProjectGraph.projectCode, projectName: '示例项目', nodeKey: 'material:architecture:ARCH0000000000000001', source: 'REV00000000000000002', kind: 'memory', outcome: 'support', title: '支付架构图', quote: '拓扑', readable: true },
          { projectCode: 'REVOKED0000000000001', projectName: '无权项目', source: 'REV99999999999999999', kind: 'memory', outcome: 'support', quote: '旧记录', readable: false },
        ],
      },
    ],
    edges: [
      { id: 'p:1', source: 'root:account:ALICE', target: 'personal-group:global', relationType: 'contains' },
      { id: 'p:2', source: 'root:account:ALICE', target: 'personal_experience:EXP00000000000000001', relationType: 'contains' },
    ],
    counts: { globalPreferences: 1, projectPreferences: 0, personalExperiences: 1, projects: 1 },
    truncated: false,
    observedAt: '2026-12-09T02:00:00Z',
  });
  try {
    const html = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client },
      createElement(projectGraphUi.WikiKnowledgeGraph, {
        ownerCode: 'ALICE',
        projectCode: sampleProjectGraph.projectCode,
        initialNodeKey: 'material:architecture:ARCH0000000000000001',
      }),
    ));
    assert.match(html, /PG-First/);
    assert.match(html, /支付架构图/);
    assert.match(html, /回读原件内容/);
    assert.match(html, /关联对象已升版/);
    assert.match(html, /确认已核对/);
    assert.match(html, /\+ 添加人工关联/);

    // On remount with cached data before refetch settles, PersonalMemoryGraph blocks stale projectRefs flash (P2-#1)
    const remountHtml = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client },
      createElement(personalGraphUi.PersonalMemoryGraph, { ownerCode: 'ALICE' }),
    ));
    assert.match(remountHtml, /正在加载个人记忆树图/);
    assert.doesNotMatch(remountHtml, /支付架构图|无权项目/);

    // Once fetch is settled (not in-flight), PersonalMemoryGraph renders isolated personal tree & badges
    const settledClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
    settledClient.setQueryData(api.personalWikiGraphKey('ALICE'), client.getQueryData(api.personalWikiGraphKey('ALICE')));
    try {
      const personalHtml = renderToStaticMarkup(createElement(
        QueryClientProvider,
        { client: settledClient },
        createElement(personalGraphUi.PersonalMemoryGraph, { ownerCode: 'ALICE' }),
      ));
      assert.match(personalHtml, /仅本人可见 · 与项目图谱物理隔离/);
      assert.match(personalHtml, /跨项目全局偏好/);
    } finally {
      settledClient.clear();
    }

    // AgentWorkspace renders MemoryCenterWorkbench on agentTab='memory'
    const workspaceHtml = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client },
      createElement(agentUi.AgentWorkspace, {
        route: { view: 'agent', agentTab: 'memory', projectCode: sampleProjectGraph.projectCode, memoryView: 'projects' },
        user: { code: 'ALICE', account: 'alice', display_name: 'Alice' },
      }),
    ));
    assert.match(workspaceHtml, /AGENT 集成 · 记忆与知识图谱/);
  } finally {
    client.clear();
  }
});

test('workspaceNavigation guard blocks in-app navigation and popstate when personal draft is dirty', () => {
  const listeners = new Map();
  let currentPath = '/agent/memory?project=P1&memory_view=personal';
  const pushCalls = [];
  const browser = {
    location: {
      origin: 'https://platform.example.com',
      get href() { return 'https://platform.example.com' + currentPath; },
      get pathname() { return new URL(this.href).pathname; },
      get search() { return new URL(this.href).search; },
      get hash() { return new URL(this.href).hash; },
    },
    history: {
      state: null,
      pushState(_state, _title, url) { currentPath = String(url); pushCalls.push(currentPath); },
      replaceState(_state, _title, url) { currentPath = String(url); },
    },
    document: { addEventListener() {}, removeEventListener() {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatchEvent(event) { listeners.get(event.type)?.(event); return true; },
  };
  const routes = [];
  const stop = navigation.listenWorkspaceNavigation(route => routes.push(route), browser);
  let allow = false;
  const unregister = navigation.registerWorkspaceNavigationGuard(() => allow);
  try {
    // Blocked programmatic SPA navigation (top-bar project switch / tab switch)
    assert.equal(navigation.navigateWorkspace('/agent/skills?project=P2', {}, browser), false);
    assert.equal(currentPath, '/agent/memory?project=P1&memory_view=personal');
    assert.equal(routes.length, 1);

    // Blocked browser Back (popstate) restores previous location without calling onRoute
    currentPath = '/agent/connect?project=P1';
    listeners.get('popstate')?.();
    assert.equal(currentPath, '/agent/memory?project=P1&memory_view=personal');
    assert.equal(routes.length, 1);

    // Allowing navigation proceeds cleanly
    allow = true;
    assert.equal(navigation.navigateWorkspace('/agent/skills?project=P2', {}, browser), true);
    assert.equal(currentPath, '/agent/skills?project=P2');
    assert.equal(routes.length, 2);
  } finally {
    unregister();
    stop();
  }
});
