import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { onlineManager, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, routing, navigation, switching, layout, api, projectGraphUi, personalGraphUi, agentUi;
before(async () => {
  vite = await createSsrServer();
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

const wikiNode = sampleProjectGraph.nodes[2];
const updatedNode = { ...wikiNode, revision: 3, sourceCitation: 'REV00000000000000003', title: 'New title' };
const wikiSource = node => ({ nodeKey: node.key, kind: node.kind, revision: node.revision, state: node.state,
  sourceCitation: node.sourceCitation, body: 'Source body ' + node.revision, title: node.title, truncated: false,
  citations: ['PRIVATE-CITATION'], evidence: [{ quote: 'Private quote', source: 'EVIDENCE', outcome: 'support' }] });

// Drive the actual disclosure control and preserve its state while the graph or readback cache changes.
function renderReadback(t, { node = wikiNode, source = wikiSource(node), steps = [], open = '回读原件内容' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false } } });
  t.after(() => client.clear());
  const ownerCode = 'ALICE', projectCode = sampleProjectGraph.projectCode;
  const key = value => api.projectWikiNodeSourceKey(ownerCode, projectCode, value.key, value);
  const graphKey = api.projectWikiGraphKey(ownerCode, projectCode);
  const graph = value => client.setQueryData(graphKey, { ...sampleProjectGraph, nodes: [value], edges: [] });
  const query = value => client.getQueryCache().find({ queryKey: value ? key(value) : graphKey, exact: true });
  graph(node);
  client.setQueryData(key(node), source);
  let index = 0;
  function Probe() {
    const [, advance] = useState(0);
    const tree = projectGraphUi.WikiKnowledgeGraph({ ownerCode, projectCode, initialNodeKey: node.key });
    const nodes = item => Array.isArray(item) ? item.flatMap(nodes) : item?.props ? [item, ...nodes(item.props.children)] : [];
    const button = text => nodes(tree).find(item => item.type === 'button' && item.props.children === text);
    const step = steps[index - 1];
    if (index === 0) button(open).props.onClick();
    if (step) { step({ client, graph, query, key, button }); advance(index); }
    index++;
    return tree;
  }
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
}

test('Wiki readback follows a refreshed revision of the same node without reusing the old body or citations', t => {
  const before = renderReadback(t);
  assert.match(before, /Source body 2/);
  assert.match(before, /复制引用码/);
  const refresh = ({ graph, button }) => {
    assert.ok(button('刷新图谱'));
    graph(updatedNode);
  };
  const waiting = renderReadback(t, { steps: [refresh] });
  assert.match(waiting, /New title/);
  assert.doesNotMatch(waiting, /Source body 2|Private quote|PRIVATE-CITATION|REV00000000000000001/);
  const current = renderReadback(t, { steps: [refresh, ({ client, key }) => client.setQueryData(key(updatedNode), wikiSource(updatedNode))] });
  assert.match(current, /Source body 3/);
  assert.match(current, /REV00000000000000003/);
  assert.doesNotMatch(current, /Source body 2/);
});

test('Wiki readback blocks copying when the first response has a new citation or a different identity', t => {
  for (const mismatch of [wikiSource(updatedNode), { nodeKey: 'unrelated' }, { kind: 'project_experience' },
    { revision: 1 }, { sourceCitation: undefined }, { state: 'withdrawn' }]) {
    const html = renderReadback(t, { source: { ...wikiSource(wikiNode), ...mismatch } });
    assert.doesNotMatch(html, /Source body|Private quote|PRIVATE-CITATION|复制引用码|REV00000000000000001/);
    assert.match(html, /重新同步图谱和原件/);
  }
  const collapsed = renderReadback(t, { source: wikiSource(updatedNode), steps: [({ button }) => button('收起原件内容').props.onClick()] });
  assert.doesNotMatch(collapsed, /复制引用码|REV00000000000000001/);
});

test('Wiki readback keeps source caches distinct across readers, projects, nodes, citation changes and revision changes', () => {
  const key = (owner, project, node) => api.projectWikiNodeSourceKey(owner, project, node.key, node);
  const current = key('ALICE', 'P1', wikiNode);
  assert.notDeepEqual(current, key('BOB', 'P1', wikiNode));
  assert.notDeepEqual(current, key('ALICE', 'P2', wikiNode));
  for (const changed of [{ key: 'other' }, { sourceCitation: updatedNode.sourceCitation }, { revision: updatedNode.revision }]) {
    assert.notDeepEqual(current, key('ALICE', 'P1', { ...wikiNode, ...changed }));
  }
});

test('Wiki readback offers an English recovery action without copying the mismatched citation', async t => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    setLocale('en-US', false);
    const html = renderReadback(t, { open: 'Read original source', source: wikiSource(updatedNode) });
    assert.match(html, /The source and the graph do not match/);
    assert.match(html, /Refresh graph and source/);
    assert.doesNotMatch(html, /Copy citation code|Source body|Private quote|PRIVATE-CITATION/);
  } finally { setLocale('zh-CN', false); }
});

test('Wiki readback retries an open, failed source once if the refreshed graph has the same revision', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  for (const status of [403, 503]) {
    const requests = [];
    const html = renderReadback(t, { steps: [
      ({ query }) => query(wikiNode).setState({ status: 'error', error: new ApiError('temporarily_unavailable', 'Failed', status) }),
      ({ query, key, button, client }) => {
        const graph = query();
        graph.fetch = async () => { requests.push('graph'); return graph.state.data; };
        const source = query(wikiNode);
        source.fetch = async () => { requests.push('source'); return source.state.data; };
        // Server rendering has no subscriptions. Keep this cached source active as in a mounted screen.
        t.after(new QueryObserver(client, { queryKey: key(wikiNode), refetchOnMount: false }).subscribe(() => {}));
        button(status === 403 ? '重试' : '重新同步图谱和原件').props.onClick();
      },
    ] });
    assert.doesNotMatch(html, /Source body|Private quote|PRIVATE-CITATION|复制引用码/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['graph', 'source']);
  }
});

test('Wiki readback supports a digest without a numeric revision and hides cached text during revalidation', t => {
  const node = { key: 'digest:D', kind: 'project_digest', code: 'D', state: 'digest', sourceCitation: 'D', title: 'Digest', summary: 'Brief' };
  const valid = renderReadback(t, { node, source: { ...wikiSource(node), body: 'Checked digest' } });
  assert.match(valid, /Checked digest/);
  assert.match(valid, /复制引用码/);
  const waiting = renderReadback(t, { steps: [({ query }) => query(wikiNode).setState({ fetchStatus: 'fetching' })] });
  assert.doesNotMatch(waiting, /Source body|Private quote|PRIVATE-CITATION|复制引用码/);
});

test('Wiki readback removes cached project text and citation controls while offline or denied', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  for (const target of [undefined, wikiNode]) {
    for (const state of [{ fetchStatus: 'paused' }, { status: 'error', error: new ApiError('project_forbidden', 'Denied', 403) }]) {
      const html = renderReadback(t, { steps: [({ query }) => query(target).setState(state)] });
      assert.doesNotMatch(html, /退款需求规范|Source body|Private quote|PRIVATE-CITATION|复制引用码|REV00000000000000001/);
      assert.match(html, /重试|恢复连接/);
    }
  }
  try {
    const html = renderReadback(t, { steps: [() => onlineManager.setOnline(false)] });
    assert.doesNotMatch(html, /退款需求规范|Source body|Private quote|PRIVATE-CITATION|复制引用码/);
    assert.match(html, /恢复连接/);
  } finally { onlineManager.setOnline(true); }
});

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
    assert.match(workspaceHtml, /<h1[^>]*>记忆中心<\/h1>/);
    assert.match(workspaceHtml, /<button[^>]*aria-pressed="true"[^>]*>项目记忆<\/button>/);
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
    assert.equal(currentPath, '/library/skills?project=P2');
    assert.equal(routes.length, 2);
  } finally {
    unregister();
    stop();
  }
});

function graphRender(view, data, props = {}, search = '') {
  const personal = view === 'personal';
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(personal ? api.personalWikiGraphKey('ALICE') : api.projectWikiGraphKey('ALICE', sampleProjectGraph.projectCode), data);
  try {
    const Component = personal ? personalGraphUi.PersonalMemoryGraph : projectGraphUi.WikiKnowledgeGraph;
    const input = { ownerCode: 'ALICE', projectCode: sampleProjectGraph.projectCode, ...props };
    function Search() {
      const tree = Component(input);
      const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
      const field = nodes(tree).find(node => node.props.type === 'search');
      if (field.props.value !== search) field.props.onChange({ target: { value: search } });
      return tree;
    }
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, search ? createElement(Search) : createElement(Component, input)));
  } finally { client.clear(); }
}

const personalTrip = {
  ownerCode: 'ALICE', nodes: [{ key: 'personal_experience:EXP', kind: 'personal_experience', code: 'EXP',
    title: 'Replay notice', summary: 'QA', revision: 1, state: 'clue', projectName: 'Harbor', projectCode: 'HARBOR',
    applicability: 'project', projectRefs: [{ projectCode: 'HARBOR', title: 'Source manual', nodeKey: 'material:project:DOC',
      source: 'DOC', kind: 'memory', outcome: 'context', readable: true }] },
    { key: 'personal_preference:OTHER', code: 'OTHER', kind: 'personal_preference', title: 'Preference', summary: 'Other subject', state: 'active' }],
  edges: [], counts: { globalPreferences: 1, projectPreferences: 0, personalExperiences: 1 },
};

test('个人树恢复列表检索或显式树图模式，适用项目来自条目，资料详情仅提供一次返回操作', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const initialNodeKey = personalTrip.nodes[0].key;
  const browser = globalThis.window;
  try {
    for (const language of ['zh-CN', 'en-US']) {
      setLocale(language, false);
      const initialView = { search: ' Replay ', viewMode: 'list' };
      const html = graphRender('personal', personalTrip, { initialNodeKey, initialView });
      assert.match(html, /type="search"[^>]*value=" Replay "/);
      assert.doesNotMatch(html, /Other subject|仅当前项目|This project only/);
      assert.match(html, language === 'zh-CN' ? /仅适用于「Harbor」/ : /Applies only to Harbor/);
      assert.match(html, language === 'zh-CN' ? /第 1 版/ : /Version 1/);
      assert.match(html, language === 'zh-CN' ? /清空搜索/ : /Clear search/);
      const returnAction = createElement('button', null, 'BACK-TO-TREE');
      const project = graphRender('project', sampleProjectGraph, { initialNodeKey: sampleProjectGraph.nodes[2].key, returnAction });
      assert.equal(project.split('BACK-TO-TREE').length, 2);
      assert.match(project, /<aside[^>]*>[\s\S]*BACK-TO-TREE[\s\S]*<\/aside>/);
      assert.match(project, language === 'zh-CN' ? /第 2 版/ : /Version 2/);
      const missing = graphRender('project', sampleProjectGraph, { initialNodeKey: 'material:project:MISSING', returnAction });
      assert.equal(missing.split('BACK-TO-TREE').length, 2);
    }
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    const graph = graphRender('personal', personalTrip, { initialNodeKey, initialView: { search: 'Replay', viewMode: 'graph' } });
    assert.match(graph, /<svg/);
    assert.doesNotMatch(graph, /type="search"/);
  } finally {
    if (browser) globalThis.window = browser;
    else delete globalThis.window;
    setLocale('zh-CN', false);
  }
});

test('个人树实际点击引用会传递检索状态，找不到原节点时可清除定位与筛选', t => {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  t.after(() => client.clear());
  client.setQueryData(api.personalWikiGraphKey('ALICE'), personalTrip);
  const ownerCode = 'ALICE', initialView = { search: '  Replay ', viewMode: 'list' };
  const snapshots = [];
  function Probe({ missing }) {
    const [, advance] = useState(0);
    const tree = personalGraphUi.PersonalMemoryGraph({ ownerCode, initialView, initialNodeKey: missing ? 'removed' : personalTrip.nodes[0].key,
      onJumpToProjectNode: (...args) => snapshots.push(args) });
    const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
    const button = label => nodes(tree).find(node => node.type === 'button' && [node.props.children].flat().includes(label));
    if (!missing) button('在项目知识图谱中查看').props.onClick();
    else if (button('清除定位')) {
      button('清除定位').props.onClick();
      advance(1);
    }
    return tree;
  }
  const render = missing => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe, { missing })));
  render(false);
  assert.deepEqual(snapshots, [['HARBOR', 'material:project:DOC', personalTrip.nodes[0].key, initialView]]);
  const restored = render(true);
  assert.match(restored, /Other subject/);
  assert.doesNotMatch(restored, /当前树图中未找到|value="  Replay "/);
});

test('列表已无权或历史引用与旧可读标记冲突时，个人条目仍可查看，但原项目与引文不可恢复', () => {
  const original = structuredClone(personalTrip);
  for (const historical of [true, false]) {
    const data = structuredClone(personalTrip);
    const entry = data.nodes[0];
    entry.historicalProject = historical;
    entry.projectRefs[0].quote = 'Hidden evidence';
    const html = graphRender('personal', data, {
      initialNodeKey: entry.key, readableProjects: [{ code: historical ? 'HARBOR' : 'OTHER' }], onJumpToProjectNode() {},
    });
    assert.match(html, /Replay notice/);
    assert.match(html, /仅限原项目/);
    assert.match(html, /历史项目 · HARBOR/);
    assert.doesNotMatch(html, /Harbor|Source manual|Hidden evidence|在项目知识图谱中查看/);
    assert.equal(entry.projectRefs[0].readable, true);
  }
  assert.deepEqual(personalTrip, original);
});

test('个人与项目的证据标签区分背景、反证、待核验和无权引用，不能用旧引文补全不可读资料', async () => {
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const ref = { projectCode: 'PROJ', title: 'Case A', nodeKey: 'material:project:ABC', source: 'REV', quote: 'A quote', readable: true };
  const node = { kind: 'personal_experience', key: 'private', code: 'A', title: 'Record A', summary: 'Context', state: 'clue',
    projectRefs: [
      { ...ref, outcome: 'support' },
      { ...ref, outcome: 'contradict' },
      { ...ref, outcome: 'context' },
      { ...ref, outcome: 'support', requiresReview: true },
      { ...ref, outcome: 'support', readable: false, quote: 'Private text', title: 'Private title', source: 'Private source', projectName: 'Private name' },
    ] };
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const html = graphRender('personal', { ownerCode: 'ALICE', nodes: [node], edges: [], truncated: true,
        counts: { globalPreferences: 0, projectPreferences: 0, personalExperiences: 1 } },
        { initialNodeKey: node.key, onJumpToProjectNode() {} });
      for (const expected of ['支持证据', '反证', '背景线索', '观察结果待复核', '来源已不可用', '仅显示部分记忆，请在卡片管理中查找其他条目。']) {
        assert.equal(html.split(t(expected)).length, 2, expected);
      }
      assert.equal(html.split(t('在项目知识图谱中查看')).length, 5);
      assert.doesNotMatch(html, /Private text|Private title|Private source|Private name/);
      if (locale === 'en-US') assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); }
});

test('英文项目图谱只翻译系统结构和标题模板，目录、文档、模块和引文里的用户文字逐字保留', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const project = sampleProjectGraph.projectCode;
  const rows = [
    ['project_root', 'root:project:' + project, project, '项目演进摘要', '项目 项目演进摘要（' + project + '）知识图谱根节点'],
    ['folder', 'folder:F1', 'F1', '架构设计', '系统目录 · 架构设计'],
    ['folder', 'folder:F2', 'F2', '项目排障经验', '文档文件夹 · 项目排障经验'],
    ['module', 'module:M', 'M', '功能名', '功能模块 · 功能名'],
    ['memory_cluster', 'cluster:decisions', 'decisions', '议题讨论与已确认方案', '项目协作记忆中当前有效的讨论记录与已确认方案'],
    ['memory_cluster', 'cluster:experiences', 'experiences', '项目排障经验', '按独立实测证据分级的项目共享排障与操作经验'],
    ['memory_cluster', 'cluster:digests', 'digests', '项目演进摘要', '强制 [source: CODE] 引用守恒的项目阶段性演进摘要'],
    ['material_project', 'material:project:D', 'D', '议题讨论与已确认方案', '系统目录 · 架构设计', 'documented'],
    ['topic_decision', 'decision:T', 'T', '已确认方案 · 讨论记录 · 原文{code}', '讨论记录 · 原文{code}', 'confirmed'],
    ['topic_decision', 'decision:U', 'U', '讨论记录 · 用户文字', '用户文字', 'discussed'],
    ['project_digest', 'digest:G', 'G', '演进摘要 (2026-01-01 ~ 2026-02-03)', '来自团队：项目演进摘要', 'digest'],
    ['project_experience', 'experience:E', 'E', '系统 (v1): 讨论记录', '建议：发生异常时保留 观察：用户原文', 'verified'],
  ];
  const data = { ...sampleProjectGraph, edges: [], nodes: rows.map(([kind, key, code, title, summary, state = 'structure']) => ({
    kind, key, code, title, summary, state, inDegree: 0, outDegree: 0,
  })) };
  const original = structuredClone(data);
  const browser = globalThis.window;
  try {
    await setLocale('en-US', false);
    const svg = graphRender('project', data, { initialNodeKey: rows[0][1] });
    assert.match(svg, /Knowledge graph for 项目演进摘要/);
    assert.match(svg, /aria-label="Project evolution digests"/);
    assert.match(svg, /<title>Confirmed proposal · 讨论记录 · 原文\{code\}<\/title>/);
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    const list = graphRender('project', data);
    for (const value of [
      'System folder · 架构设计', 'Document folder · 项目排障经验', '功能模块 · 功能名',
      'Discussions and confirmed proposals', 'Current discussions and confirmed proposals',
      'Project troubleshooting experiences', 'Project troubleshooting and operational guidance',
      'Project evolution digests', 'Project progress summaries with verified [source: CODE] citations',
      '议题讨论与已确认方案', '系统目录 · 架构设计', 'Confirmed proposal · 讨论记录 · 原文{code}',
      'Discussion record · 用户文字', 'Evolution digest (2026-01-01 ~ 2026-02-03)',
      '来自团队：项目演进摘要', '系统 (v1): 讨论记录', 'Recommendation · 发生异常时保留 观察：用户原文',
    ]) assert.ok(list.includes(value), value);
    assert.doesNotMatch(list, /按独立实测证据分级|强制 \[source: CODE\]|项目协作记忆中当前有效/);
    const found = graphRender('project', data, {}, 'verified [source: code]');
    assert.match(found, /Project evolution digests/);
    assert.doesNotMatch(found, /Project troubleshooting experiences|讨论记录 · 原文/);
    assert.deepEqual(data, original);
    await setLocale('zh-CN', false);
    const restored = graphRender('project', data);
    assert.match(restored, /按独立实测证据分级/);
    assert.doesNotMatch(restored, /Confirmed proposal|Project evolution digests/);
  } finally {
    if (browser) globalThis.window = browser;
    else delete globalThis.window;
    await setLocale('zh-CN', false);
  }
});

test('个人树英文化保留昵称、项目名和偏好原文，只转换系统构造的引用标签', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const ref = { projectCode: 'PROJECT', source: 'SOURCE', title: '已确认方案 · 本人原文', kind: 'memory', outcome: 'support',
    quote: '讨论记录 · 不改引文', readable: true };
  const data = { ownerCode: 'ALICE', nodes: [
    { key: 'root:account:ALICE', kind: 'account_root', code: 'ALICE', title: '中文{name} 的个人记忆',
      summary: '账号私有记忆树（与项目共享知识图谱物理隔离，仅本人可见）', state: 'structure' },
    { key: 'personal-group:global', kind: 'personal_group_global', code: 'global', title: '跨项目全局偏好',
      summary: '适用于账号所有项目的个人工作习惯与风格偏好', state: 'structure' },
    { key: 'personal-group:project:PROJECT', kind: 'personal_group_project', code: 'PROJECT', projectName: '项目演进摘要',
      title: '项目演进摘要', summary: '项目「项目演进摘要」下的个人偏好与个人排障经验', state: 'structure' },
    { key: 'personal_preference:P', kind: 'personal_preference', code: 'P', title: '跨项目全局偏好',
      summary: '建议：偏好原文', state: 'active' },
    { key: 'personal_experience:E', kind: 'personal_experience', code: 'E', title: '排障经验', summary: '建议：工作习惯',
      state: 'verified', projectRefs: [{ ...ref, nodeKey: 'decision:SOURCE' }, { ...ref, nodeKey: 'material:project:SOURCE' }] },
  ], edges: [], counts: { globalPreferences: 1, projectPreferences: 0, personalExperiences: 1, projects: 1 } };
  const original = structuredClone(data);
  const browser = globalThis.window;
  try {
    await setLocale('en-US', false);
    const svg = graphRender('personal', data, { initialNodeKey: data.nodes[0].key });
    assert.match(svg, /aria-label="Personal memory of 中文\{name\}"/);
    assert.match(svg, /<title>Global account preference<\/title>/);
    assert.match(svg, /Only you can see this tree/);
    assert.doesNotMatch(svg, /账号私有记忆树|的个人记忆/);
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    const list = graphRender('personal', data, { initialNodeKey: data.nodes[4].key, onJumpToProjectNode() {} });
    for (const value of [
      'Global account preference', 'Work habits and preferences across all projects',
      'Personal preferences and troubleshooting experiences for 项目演进摘要', '跨项目全局偏好',
      '建议：偏好原文', '排障经验', 'Recommendation · 工作习惯', 'Confirmed proposal · 本人原文',
      '已确认方案 · 本人原文', '讨论记录 · 不改引文',
    ]) assert.ok(list.includes(value), value);
    const found = graphRender('personal', data, {}, 'work habits');
    assert.match(found, /Global account preference/);
    assert.doesNotMatch(found, /偏好原文|项目演进摘要/);
    assert.deepEqual(data, original);
  } finally {
    if (browser) globalThis.window = browser;
    else delete globalThis.window;
    await setLocale('zh-CN', false);
  }
});

test('无效图谱链接不会调淡所有节点，也不会把截断数据误报为删除', () => {
  for (const value of ['?node=invalid%2Fcode', '?node=abc&node=def', '?node=']) {
    assert.equal(routing.parseWorkspacePath('/agent/memory'+value+'&project=P1&memory_view=projects&panel=sources').memoryNode, null);
  }
  for (const truncated of [true, false]) {
    const html = graphRender('project', { ...sampleProjectGraph, truncated }, { initialNodeKey: 'material:project:ABSENT' });
    assert.match(html, /role="alert"/);
    assert.match(html, truncated ? /当前图谱只显示部分资料/ : /未找到链接指向的资料/);
    assert.match(html, /清除定位/);
    assert.doesNotMatch(html, /opacity="0\.2"|回读原件内容|已删除/);
  }
  assert.match(graphRender('project', sampleProjectGraph, { initialNodeKey: null }), /图谱链接无效/);
});

test('大图和窄屏默认显示可操作的列表，搜索可以缩小到匹配项', () => {
  const data = { ownerCode: 'ALICE', nodes: Array.from({ length: 104 }, (_, i) => ({
    key: 'item-' + i, title: 'Policy #' + i, code: 'P-' + i, kind: 'personal_preference', summary: 'Memo', state: 'active',
  })), edges: [], counts: { globalPreferences: 104, projectPreferences: 0, personalExperiences: 0 } };
  const browser = globalThis.window;
  try {
    const html = graphRender('personal', data);
    assert.match(html, /type="search"/);
    assert.match(html, /Policy #103/);
    assert.doesNotMatch(html, /<svg/);
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    const project = graphRender('project', sampleProjectGraph, { initialNodeKey: sampleProjectGraph.nodes[2].key });
    assert.match(project, /图谱节点与双链列表/);
    assert.match(project, /aria-pressed="true"[^>]*>[\s\S]*退款需求规范/);
    assert.doesNotMatch(project, /项目资料 Wiki 关联网络图/);
    assert.match(graphRender('personal', { ...data, nodes: data.nodes.slice(0, 2) }), /Policy #1/);
  } finally {
    if (browser) globalThis.window = browser;
    else delete globalThis.window;
  }
});

test('树图能随页面刷新恢复，项目切换不携带个人来源与搜索', () => {
  const path = routing.agentMemoryWorkspacePath({ projectCode: 'P1' }, { view: 'personal', showTree: true, node: undefined });
  assert.equal(path, '/agent/memory?project=P1&memory_view=personal&panel=tree');
  const parsed = routing.parseWorkspacePath(path + '&node=personal_preference:OTHER&search=word');
  assert.equal(parsed.memoryTree, true);
  assert.equal(parsed.memoryNode, undefined);
  assert.equal(switching.projectSwitchPath(parsed, 'P2'), '/agent/memory?project=P2&memory_view=personal&panel=tree');
  assert.equal(routing.parseWorkspacePath(path + '&panel=sources').memoryTree, undefined);
  assert.equal(routing.parseWorkspacePath(path.replace('personal', 'projects')).memoryTree, undefined);
});
