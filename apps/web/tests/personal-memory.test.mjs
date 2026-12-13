import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';
import { parseWorkspacePath, isWorkspacePath, personalMemoryWorkspacePath, workspacePathAfterLogin } from '../src/workspaceRouting.ts';

let vite, ui, api, i18n, ApiError;
const originalFetch = globalThis.fetch;
before(async () => {
  vite = await createSsrServer();
  [ui, api, i18n, { ApiError }] = await Promise.all(['PersonalMemoryWorkbench.tsx', 'personalMemoryApi.ts', 'i18n.ts', 'apiError.ts'].map(file => vite.ssrLoadModule(`/src/${file}`)));
});
after(async () => { await vite?.close(); });
afterEach(() => { globalThis.fetch = originalFetch; i18n.setLocale('zh-CN', false); });
const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
const memory = (changes = {}) => ({
  source: 'MEMORY-A', revisionSource: 'REVISION-2', revision: 2, text: '我偏好先说明原因，再给出实现。', status: 'active',
  applicability: 'project', projectCode: 'PROJECT-A', projectName: '开发协作项目', createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T01:00:00Z',
  provenance: { receiptCode: 'RECEIPT-A', sessionId: 'my-session', eventId: 'turn-8' },
  projection: { status: 'synced', operation: 'upsert', generation: 1, cleanupPending: false },
  history: [{ source: 'REVISION-2', revision: 2, text: '我偏好先说明原因，再给出实现。', status: 'active', reason: '纠正说明顺序', createdAt: '2026-11-11T01:00:00Z' }],
  ...changes,
});

function renderWorkbench(owner, value, options = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  if (value) {
    client.setQueryData(api.personalMemoryListKey(owner, 'all', options.project), { items: [value], truncated: false });
    client.setQueryData(api.personalMemoryDetailKey(owner, value.source), value);
  } else if (options.empty) client.setQueryData(api.personalMemoryListKey(owner, 'all', options.project), { items: [], truncated: false });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ui.PersonalMemoryWorkbench,
    { ownerCode: options.renderOwner ?? owner, initialProject: options.project, context: options.context,
      teamCode: options.teamCode, agentReturnPath: options.agentReturnPath }))); }
  finally { client.clear(); }
}

test('old account memory links resolve to Agent Center and retain the personal source filter', async () => {
  assert.equal(isWorkspacePath('/account/memory'), true);
  assert.equal(isWorkspacePath('/account/memory/extra'), false);
  assert.deepEqual(parseWorkspacePath('/account/memory'), { view: 'agent', agentTab: 'memory' });
  assert.deepEqual(parseWorkspacePath('/account/memory?project=PROJECT-A'), {
    view: 'agent', agentTab: 'memory', memoryView: 'personal', personalMemoryProject: 'PROJECT-A',
  });
  assert.equal(personalMemoryWorkspacePath('项目/A'), '/agent/memory?memory_view=personal&source_project=%E9%A1%B9%E7%9B%AE%2FA');
  for (const admin of [false, true]) assert.equal(workspacePathAfterLogin('http://localhost/account/memory', admin), '/agent/memory');
  const agent = await readFile(new URL('../src/AgentWorkspace.tsx', import.meta.url), 'utf8');
  assert.match(agent, /<MemoryCenterWorkbench\s+key=\{user.code\}\s+ownerCode=\{user.code\}/);
});

test('details keep ownership and applicability distinct and expose source, revisions and cleanup truth', () => {
  const value = memory({ projection: { status: 'needs_reconcile', operation: 'upsert', generation: 2, cleanupPending: true, lastError: 'mapping_missing' } });
  const html = renderWorkbench('ALICE', value);
  assert.match(html, /仅本人可见/);
  assert.match(html, /仅当前项目/);
  assert.match(html, /PROJECT-A/);
  assert.match(html, /来源项目|开发协作项目/);
  assert.match(html, /来源会话|my-session/);
  assert.match(html, /turn-8/);
  assert.match(html, /REVISION-2/);
  assert.match(html, /修订历史|纠正说明顺序/);
  assert.match(html, /同步待恢复|mapping_missing/);
  assert.match(html, /旧版本已停用，存储副本仍在清理/);
  assert.doesNotMatch(html, /团队共享|Tencent|API Key/);
});

test('private caches are owner-scoped and empty/loading states remain usable', () => {
  assert.doesNotMatch(renderWorkbench('ALICE', memory(), { renderOwner: 'BOB' }), /我偏好先说明原因/);
  assert.match(renderWorkbench('ALICE', null), /正在读取个人记忆/);
  const empty = renderWorkbench('ALICE', null, { empty: true });
  assert.match(empty, /这里还没有记忆/);
  assert.match(empty, /<option value="all" selected="">全部记忆<\/option>/);
  const html = renderToStaticMarkup(createElement(ui.PersonalMemoryDetails, {
    value: memory({ status: 'withdrawn', projection: { status: 'synced', operation: 'delete', generation: 3, cleanupPending: false } }), onEdit() {}, onWithdraw() {},
  }));
  assert.match(html, /这条记忆已停用/);
  assert.match(html, /编辑并恢复/);
  assert.doesNotMatch(html, />撤回<|共享检索可用/);
});

test('empty personal memory keeps the active project separate from its private source filter', () => {
  const context = { projectCode: 'ACTIVE', projects: [{ code: 'ACTIVE', name: '当前项目' }], serviceEnabled: true };
  const html = renderWorkbench('ALICE', null, { empty: true, project: 'PAST', context });
  assert.doesNotMatch(html, /选择一条记忆查看内容|所选个人记忆|project=PAST&amp;drawer/);
  assert.match(html, /href="\/agent\/memory\?project=ACTIVE&amp;memory_view=personal"/);
  const all = renderWorkbench('ALICE', null, { empty: true, context });
  assert.match(all, /href="\/agent\/fleet\?project=ACTIVE&amp;drawer=connect&amp;setup=capture"/);
  assert.match(all, /href="\/agent\/memory\?project=ACTIVE&amp;memory_view=processing"/);
  const paused = renderWorkbench('ALICE', null, { empty: true, context: { ...context, serviceEnabled: false } });
  assert.match(paused, /服务接收开关未开启/);
  assert.doesNotMatch(paused, /setup=capture/);
});

test('source reset, capture setup and processing retain the active team and safe project return path', () => {
  const options = { empty: true, teamCode: 'TEAM', agentReturnPath: '/projects/ACTIVE/board',
    context: { projectCode: 'ACTIVE', projects: [{ code: 'ACTIVE', name: '开发' }], serviceEnabled: true } };
  const filter = renderWorkbench('ALICE', null, { ...options, project: 'PAST' });
  const all = renderWorkbench('ALICE', null, options);
  for (const [html, expected] of [[filter, ['personal']], [all, ['capture', 'processing']]]) {
    const links = [...html.matchAll(/href="(\/agent\/[^"]+)"/g)].map(match => parseWorkspacePath(match[1].replaceAll('&amp;', '&')));
    assert.deepEqual(links.map(link => link.memoryView ?? link.agentSetup), expected);
    for (const link of links) {
      assert.equal(link.projectCode, 'ACTIVE');
      assert.equal(link.teamCode, 'TEAM');
      assert.equal(link.agentReturnPath, options.agentReturnPath);
      assert.equal(link.personalMemoryProject, undefined);
    }
  }
  assert.doesNotMatch(renderWorkbench('ALICE', null, { ...options, agentReturnPath: 'https://invalid.example' }), /invalid.example/);
});

const button = (nodes, text) => nodes.find(node => node.type === 'button' && node.props.children === text)?.props;
const detail = nodes => nodes.find(node => node.type === ui.PersonalMemoryDetails)?.props;
function pageClient() {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } } });
  function seed(cursor, sources, nextCursor, status = 'all', project, search) {
    const items = sources.map(source => memory({ source, text: source }));
    for (const item of items) client.setQueryData(api.personalMemoryDetailKey('ALICE', item.source), item);
    client.setQueryData(api.personalMemoryListKey('ALICE', status, project, cursor, search), { items, truncated: Boolean(nextCursor), nextCursor });
  }
  seed(undefined, ['ONE', 'SECOND-ROW'], 'ANCHOR-1');
  seed('ANCHOR-1', ['TWO'], 'ANCHOR-2');
  seed('ANCHOR-2', ['THREE']);
  return { client, seed };
}

function renderSteps(client, render, ...steps) {
  function Probe() {
    const [index, advance] = useState(0);
    const tree = render();
    steps[index]?.(elements(tree));
    if (index < steps.length) advance(index + 1);
    return tree;
  }
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))); }
  finally { client.clear(); }
}

test('paging follows the opaque next cursor and previous stack, clears selection and resets when filters change', () => {
  const { client, seed } = pageClient();
  seed(undefined, ['WITHDRAWN'], undefined, 'withdrawn');
  seed(undefined, ['FILTERED'], undefined, 'all', 'PROJECT-A');
  let project;
  const forward = nodes => button(nodes, '下一页').onClick();
  const back = nodes => button(nodes, '上一页').onClick();
  const filter = (nodes, value) => nodes.find(node => node.props['aria-label'] === '记忆状态').props.onChange({ target: { value } });
  const html = renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE', initialProject: project }),
    nodes => { assert.ok(button(nodes, '上一页')?.disabled); nodes.filter(node => node.props['aria-pressed'] !== undefined)[1].props.onClick(); },
    nodes => { assert.equal(detail(nodes).value.source, 'SECOND-ROW'); forward(nodes); },
    nodes => { assert.equal(detail(nodes).value.source, 'TWO'); forward(nodes); },
    nodes => { assert.equal(detail(nodes).value.source, 'THREE'); assert.ok(button(nodes, '下一页').disabled); back(nodes); },
    nodes => { assert.equal(detail(nodes).value.source, 'TWO'); back(nodes); },
    nodes => { assert.equal(detail(nodes).value.source, 'ONE'); forward(nodes); },
    nodes => filter(nodes, 'withdrawn'),
    nodes => { assert.equal(detail(nodes).value.source, 'WITHDRAWN'); filter(nodes, 'all'); },
    nodes => { assert.equal(detail(nodes).value.source, 'ONE'); forward(nodes); },
    () => { project = 'PROJECT-A'; },
    nodes => { assert.equal(detail(nodes).value.source, 'FILTERED'); project = undefined; },
    nodes => assert.equal(detail(nodes).value.source, 'ONE'));
  assert.match(html, /第 1 页/);
  assert.doesNotMatch(html, /这里只显示部分记忆/);
});

test('an invalid cursor can restart the list, an empty last page can go back and neither leaks old details', async () => {
  for (const invalid of [true, false]) {
    const { client, seed } = pageClient();
    const key = api.personalMemoryListKey('ALICE', 'all', undefined, 'ANCHOR-2');
    if (invalid) await assert.rejects(client.fetchQuery({ queryKey: key, staleTime: 0, queryFn: async () => { throw new ApiError('memory_invalid', 'invalid', 422); } }));
    else seed('ANCHOR-2', []);
    const next = nodes => button(nodes, '下一页').onClick();
    renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE' }), next, next,
      nodes => {
        assert.equal(detail(nodes), undefined);
        assert.equal(nodes.some(node => node.type === 'a' && node.props.href?.includes('setup=capture')), false);
        button(nodes, invalid ? '回到第一页' : '上一页').onClick();
      },
      nodes => assert.equal(detail(nodes).value.source, invalid ? 'ONE' : 'TWO'));
  }
});

test('old servers without a next cursor keep the filter hint and network failures retain retry', async () => {
  const { client } = pageClient();
  client.setQueryData(api.personalMemoryListKey('ALICE', 'all'), { items: [memory()], truncated: true });
  const legacy = renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE' }));
  assert.match(legacy, /这里只显示部分记忆/);
  assert.doesNotMatch(legacy, /下一页/);
  const pages = pageClient();
  const key = api.personalMemoryListKey('ALICE', 'all', undefined, 'ANCHOR-1');
  await assert.rejects(pages.client.fetchQuery({ queryKey: key, staleTime: 0, queryFn: async () => { throw new Error('offline'); } }));
  const failed = renderSteps(pages.client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE' }),
    nodes => button(nodes, '下一页').onClick());
  assert.match(failed, />重试<\/button>/);
  assert.doesNotMatch(failed, /回到第一页|TWO|记忆详情/);
});

test('paging and clearing the source stay locked throughout edit and withdrawal', () => {
  for (const action of ['onEdit', 'onWithdraw']) {
    const { client, seed } = pageClient();
    seed(undefined, ['ONE'], 'ANCHOR-1', 'all', 'PROJECT-A');
    seed('ANCHOR-1', ['TWO'], 'ANCHOR-2', 'all', 'PROJECT-A');
    renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE', initialProject: 'PROJECT-A' }),
      nodes => button(nodes, '下一页').onClick(),
      nodes => detail(nodes)[action](),
      nodes => {
        for (const text of ['上一页', '下一页']) assert.ok(button(nodes, text).disabled);
        assert.ok(nodes.filter(node => node.type === 'select').every(node => node.props.disabled));
        assert.ok(!nodes.some(node => node.type === 'a' && node.props.children === '查看全部个人记忆' && node.props.href));
        const editor = nodes.find(node => node.type === ui.PersonalMemoryEditor || node.type === ui.PersonalMemoryWithdrawal);
        assert.equal(editor.props.value.source, 'TWO');
        editor.props.onCancel();
      },
      nodes => { assert.equal(button(nodes, '上一页').disabled, false); assert.equal(button(nodes, '下一页').disabled, false); });
  }
});

test('only flagged historical project labels are translated, stale directory names are masked, user text stays literal', () => {
  const value = memory({ historicalProject: true, projectName: '历史项目', text: '历史项目' });
  const context = { projects: [{ code: 'PROJECT-A', name: '目录中的旧名称' }, { code: 'OTHER', name: '历史项目' }] };
  for (const [locale, label] of [['zh-CN', '历史项目'], ['en-US', 'Historical project']]) {
    i18n.setLocale(locale, false);
    const html = renderWorkbench('ALICE', value, { project: 'PROJECT-A', context });
    assert.ok(html.split(label + ' · PROJECT-A').length >= 4);
    assert.match(html, locale === 'zh-CN' ? /仅限原项目/ : /Original project only/);
    assert.match(html, /<option value="OTHER">历史项目<\/option>/);
    assert.match(html, />历史项目<\/p>/);
    assert.doesNotMatch(html, /目录中的旧名称/);
    const real = renderWorkbench('ALICE', memory({ projectName: '历史项目' }));
    assert.match(real, /<option value="PROJECT-A">历史项目<\/option>/);
    assert.doesNotMatch(real, /历史项目 · PROJECT-A|Historical project · PROJECT-A/);
    const account = renderToStaticMarkup(createElement(ui.PersonalMemoryDetails, { value: { ...value, applicability: 'account' } }));
    assert.ok(account.includes(label + ' · PROJECT-A'));
    assert.doesNotMatch(account, /仅限原项目|Original project only/);
  }
});

test('personal graph labels distinguish historical groups, node sources and citations without translating user titles', async () => {
  const { PersonalMemoryGraph } = await vite.ssrLoadModule('/src/PersonalMemoryGraph.tsx');
  const { personalWikiGraphKey } = await vite.ssrLoadModule('/src/wikiGraphApi.ts');
  const historical = { projectCode: 'PAST-A', projectName: '历史项目', historicalProject: true };
  const nodes = [
    { key: 'root', kind: 'account_root', title: 'Alice', summary: '' },
    { key: 'current', parentKey: 'root', kind: 'personal_group_project', projectCode: 'ACTIVE', title: '历史项目', summary: '用户原文' },
    { key: 'group', parentKey: 'root', kind: 'personal_group_project', ...historical, title: '历史项目', summary: '后端历史分组占位' },
    { key: 'exp', parentKey: 'group', kind: 'personal_experience', ...historical, title: '历史项目', summary: '保留用户经验',
      projectRefs: [{ ...historical, projectCode: 'PAST-B', readable: false, source: 'REF', quote: '', outcome: 'support' }] },
  ];
  const render = (...steps) => {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    client.setQueryData(personalWikiGraphKey('ALICE'), { ownerCode: 'ALICE', nodes,
      edges: nodes.slice(1).map(node => ({ id: node.key, source: node.parentKey, target: node.key })),
      counts: { globalPreferences: 0, projectPreferences: 0, personalExperiences: 1 } });
    return renderSteps(client, () => PersonalMemoryGraph({ ownerCode: 'ALICE' }), ...steps);
  };
  i18n.setLocale('en-US', false);
  assert.match(render(), /Historical project · PAST-A/);
  const list = render(tree => tree.find(node => node.props.personal && node.props.onChange).props.onChange('list'),
    tree => tree.filter(node => node.type === 'li').at(-1).props.children.props.onClick());
  assert.match(list, /Historical project · PAST-A/);
  assert.match(list, /Historical project · PAST-B/);
  assert.match(list, /<h3[^>]*>历史项目<\/h3>/);
  assert.match(list, /保留用户经验/);
  assert.doesNotMatch(list, /后端历史分组占位|Historical project · ACTIVE/);
});

test('changing the private source filter does not leave a selected memory from the previous project open', () => {
  const owner = 'ALICE', one = memory(), two = memory({ source: 'MEMORY-B', projectCode: 'PROJECT-B', text: '来自先前项目的偏好' });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(api.personalMemoryListKey(owner, 'all'), { items: [one, two] });
  client.setQueryData(api.personalMemoryListKey(owner, 'all', 'PROJECT-A'), { items: [one] });
  for (const item of [one, two]) client.setQueryData(api.personalMemoryDetailKey(owner, item.source), item);
  let stage = 0;
  function Probe() {
    const tree = ui.PersonalMemoryWorkbench({ ownerCode: owner, initialProject: stage === 2 ? 'PROJECT-A' : undefined });
    const [, rerender] = useState(0);
    if (stage === 0) {
      stage++;
      elements(tree).filter(node => node.type === 'button' && typeof node.props['aria-pressed'] === 'boolean')[1].props.onClick();
    } else if (stage === 1) {
      stage++;
      assert.ok(elements(tree).some(node => node.props.value?.source === two.source));
      rerender(1);
    }
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.equal(stage, 2);
    assert.match(html, /我偏好先说明原因/);
    assert.doesNotMatch(html, /来自先前项目的偏好/);
  } finally { client.clear(); }
});

test('an approved source change cannot keep an old edit or withdrawal target, even during the first render', () => {
  for (const [begin, form] of [['onEdit', ui.PersonalMemoryEditor], ['onWithdraw', ui.PersonalMemoryWithdrawal]]) {
    const { client, seed } = pageClient();
    seed(undefined, ['MEMORY-B'], undefined, 'all', 'PROJECT-B');
    seed(undefined, ['MEMORY-A'], undefined, 'all', 'PROJECT-A');
    let project = 'PROJECT-B';
    const html = renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE', initialProject: project }),
      nodes => detail(nodes)[begin](),
      nodes => {
        assert.equal(nodes.find(node => node.type === form).props.value.source, 'MEMORY-B');
        project = 'PROJECT-A';
      },
      nodes => {
        assert.ok(!nodes.some(node => node.type === form));
        assert.equal(detail(nodes).value.source, 'MEMORY-A');
      });
    assert.doesNotMatch(html, /MEMORY-B|完成或取消当前操作/);
  }
});

test('fresh personal memory defaults to all and switches active and withdrawn records without crossing owners', () => {
  const owner = 'FILTER-OWNER', active = memory(), withdrawn = memory({ source: 'MEMORY-WITHDRAWN', status: 'withdrawn', text: '已撤回的个人偏好' });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  for (const [status, items] of [['all', [active, withdrawn]], ['active', [active]], ['withdrawn', [withdrawn]]]) {
    client.setQueryData(api.personalMemoryListKey(owner, status), { items, truncated: false });
  }
  for (const item of [active, withdrawn]) client.setQueryData(api.personalMemoryDetailKey(owner, item.source), item);
  const statuses = ['all', 'active', 'withdrawn', 'all'];
  const rows = [[active, withdrawn], [active], [withdrawn], [active, withdrawn]];
  let stage = 0;
  function FilterProbe() {
    const tree = ui.PersonalMemoryWorkbench({ ownerCode: owner });
    const nodes = elements(tree);
    const select = nodes.find(node => node.type === 'select' && node.props['aria-label'] === '记忆状态');
    assert.equal(select.props.value, statuses[stage]);
    const listed = nodes.filter(node => node.type === 'button' && typeof node.props['aria-pressed'] === 'boolean');
    assert.deepEqual(listed.map(node => elements(node).find(child => child.type === 'p').props.children), rows[stage].map(item => item.text));
    if (stage < statuses.length - 1) select.props.onChange({ target: { value: statuses[++stage] } });
    return tree;
  }
  try {
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(FilterProbe)));
    assert.equal(stage, 3);
    const other = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ui.PersonalMemoryWorkbench, { ownerCode: 'OTHER-OWNER' })));
    assert.doesNotMatch(other, /我偏好先说明原因|已撤回的个人偏好/);
  } finally { client.clear(); }
});

test('editor preserves its draft across a newer revision and only adopts the new witness after explicit review', () => {
  let value = memory(), stage = 0;
  function Probe() {
    const [, rerender] = useState(0);
    const tree = ui.PersonalMemoryEditor({ value, onSave: async () => {}, onCancel() {}, onRefresh: async () => {} });
    const nodes = elements(tree);
    const content = nodes.find(node => node.type === 'textarea');
    if (stage === 0) { stage++; content.props.onChange({ target: { value: '保留我的未保存草稿' } }); }
    else if (stage === 1) { stage++; value = memory({ revision: 3, revisionSource: 'REVISION-3', text: '另一会话的新内容' }); rerender(1); }
    else if (stage === 2) {
      stage++;
      assert.equal(content.props.value, '保留我的未保存草稿');
      assert.equal(nodes.find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true);
      nodes.find(node => node.type === 'button' && node.props.children === '已核对，以当前版本继续保存草稿').props.onClick();
    } else {
      assert.equal(content.props.value, '保留我的未保存草稿');
      assert.equal(nodes.find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, false);
    }
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Probe));
  assert.equal(stage, 3);
  assert.match(html, /保留我的未保存草稿/);
});

test('editor submission preserves expected revision and scope; duplicate submit sends only once', async () => {
  const calls = [];
  function Probe() {
    const tree = ui.PersonalMemoryEditor({ value: memory(), onSave: async input => { calls.push(input); }, onCancel() {}, onRefresh: async () => {} });
    const nodes = elements(tree);
    const content = nodes.find(node => node.type === 'textarea');
    if (content.props.value !== '我的新草稿') content.props.onChange({ target: { value: '我的新草稿' } });
    else if (!calls.length) { tree.props.onSubmit({ preventDefault() {} }); tree.props.onSubmit({ preventDefault() {} }); }
    return tree;
  }
  renderToStaticMarkup(createElement(Probe));
  await Promise.resolve();
  assert.deepEqual(calls, [{ expectedRevision: 2, text: '我的新草稿' }]);
});

test('withdrawal freezes the version shown at confirmation and refuses a concurrent update', () => {
  let value = memory(), stage = 0, calls = 0;
  function Probe() {
    const [, rerender] = useState(0);
    const tree = ui.PersonalMemoryWithdrawal({ value, onWithdraw: async () => { calls++; }, onCancel() {} });
    if (!stage) { stage++; value = memory({ revision: 3 }); rerender(1); }
    else {
      tree.props.onSubmit({ preventDefault() {} });
      assert.equal(elements(tree).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true);
    }
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Probe));
  assert.equal(calls, 0);
  assert.match(html, /撤回尚未执行/);
});

test('API uses stable management IDs and optimistic revisions, with no owner or scope override', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([url, init.method ?? 'GET', init.body ? JSON.parse(init.body) : undefined]);
    return new Response(JSON.stringify({ ok: true, data: String(url).includes('?') ? { items: [memory()], truncated: false } : memory() }));
  };
  await api.listPersonalMemory('all', 'PROJECT-A');
  await api.listPersonalMemory('withdrawn', 'PROJECT-A', 'NEXT-REVISION');
  await api.listPersonalMemory('all', 'PROJECT-A', 'NEXT-REVISION', undefined, '仅本人_%');
  assert.notDeepEqual(api.personalMemoryListKey('ALICE', 'all'), api.personalMemoryListKey('ALICE', 'all', undefined, undefined, '仅本人_%'));
  assert.notDeepEqual(api.personalMemoryListKey('ALICE', 'all', 'PROJECT-A'),
    api.personalMemoryListKey('ALICE', 'all', 'PROJECT-A', 'NEXT-REVISION'));
  await api.getPersonalMemory('MEMORY-A');
  await api.editPersonalMemory('MEMORY-A', { expectedRevision: 2, text: '更新后的偏好', reason: '纠正' });
  await api.withdrawPersonalMemory('MEMORY-A', { expectedRevision: 2, reason: '不再适用' });
  assert.deepEqual(calls, [
    ['/api/memory/personal?status=all&projectCode=PROJECT-A&view=summary', 'GET', undefined],
    ['/api/memory/personal?status=withdrawn&projectCode=PROJECT-A&cursor=NEXT-REVISION&view=summary', 'GET', undefined],
    ['/api/memory/personal/search', 'POST', { query: '仅本人_%', view: 'summary', status: 'all', projectCode: 'PROJECT-A', cursor: 'NEXT-REVISION' }],
    ['/api/memory/personal/MEMORY-A', 'GET', undefined],
    ['/api/memory/personal/MEMORY-A', 'PATCH', { expectedRevision: 2, text: '更新后的偏好', reason: '纠正' }],
    ['/api/memory/personal/MEMORY-A/withdraw', 'POST', { expectedRevision: 2, reason: '不再适用' }],
  ]);
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: { code: 'memory_revision_conflict', message: '版本已变化' } }), { status: 409 });
  await assert.rejects(api.editPersonalMemory('MEMORY-A', { expectedRevision: 2, text: '草稿' }), error => api.personalMemoryConflict(error));
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, data: memory({ source: 'SOMEONE-ELSE' }) }));
  await assert.rejects(api.getPersonalMemory('MEMORY-A'), error => error instanceof ApiError && error.code === 'memory_source_mismatch');
});

for (const kind of ['edit','withdraw']) {
  test(`${kind} pins the original memory when background list refresh changes the first row`, () => {
    const owner='PINNED-'+kind, a=memory({source:'MEMORY-A'}), b=memory({source:'MEMORY-B',text:'另一条记忆'});
    const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity,retry:false}}});
    client.setQueryData(api.personalMemoryListKey(owner,'all'),{items:[a,b],truncated:false});
    for(const item of [a,b])client.setQueryData(api.personalMemoryDetailKey(owner,item.source),item);
    let stage=0;
    function Probe(){
      const [,rerender]=useState(0);
      const tree=ui.PersonalMemoryWorkbench({ownerCode:owner});
      const nodes=elements(tree);
      if(stage===0){stage++;const details=nodes.find(node=>node.type===ui.PersonalMemoryDetails);details.props[kind==='edit'?'onEdit':'onWithdraw']();}
      else if(stage===1){stage++;client.setQueryData(api.personalMemoryListKey(owner,'all'),{items:[b,a],truncated:false});rerender(1);}
      else {const editor=nodes.find(node=>node.type===(kind==='edit'?ui.PersonalMemoryEditor:ui.PersonalMemoryWithdrawal));assert.equal(editor.props.value.source,'MEMORY-A');}
      return tree;
    }
    try {renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(Probe)));assert.equal(stage,2);}
    finally {client.clear();}
  });
}

for (const kind of ['edit','withdraw']) {
  test(`${kind} refuses a different memory with the same revision number`, () => {
    let value=memory(), stage=0, calls=0;
    function Probe(){
      const [,rerender]=useState(0);
      const tree=kind==='edit'?ui.PersonalMemoryEditor({value,onSave:async()=>{calls++;},onCancel(){},onRefresh:async()=>{}})
        :ui.PersonalMemoryWithdrawal({value,onWithdraw:async()=>{calls++;},onCancel(){}});
      if(!stage){stage++;value=memory({source:'MEMORY-B'});rerender(1);}
      else {tree.props.onSubmit({preventDefault(){}});assert.equal(elements(tree).find(node=>node.type==='button'&&node.props.type==='submit').props.disabled,true);}
      return tree;
    }
    renderToStaticMarkup(createElement(Probe));
    assert.equal(calls,0);
  });
}

test('English personal memory renders translated chrome and preserves user-provided text', () => {
  i18n.setLocale('en-US', false);
  const html = renderWorkbench('ALICE', memory({ reviewNeeded: true }));
  assert.match(html, /My memory|Only visible to me|This project only/);
  assert.match(html, /Needs review|Confirm still valid/);
  assert.match(html, /我偏好先说明原因/);
  assert.doesNotMatch(html, /记忆详情|修订历史|仅本人可见|待复审|确认仍有效/);
});

test('an in-flight renewal disables editing and withdrawal until it settles', () => {
  const details = ui.PersonalMemoryDetails({ value: memory({ reviewNeeded: true }),
    renewing: true, onRenew() {}, onEdit() {}, onWithdraw() {} });
  const buttons = elements(details).filter(node => node.type === 'button');
  assert.equal(buttons.length, 3);
  assert.ok(buttons.every(button => button.props.disabled));
});

test('a submitted private search resets pagination and stays separate from drafts, sources and other owners', () => {
  const { client, seed } = pageClient();
  seed(undefined, ['FOUND'], 'MATCH', 'all', undefined, '私密');
  seed('MATCH', ['MORE'], undefined, 'all', undefined, '私密');
  seed(undefined, ['PROJECT'], undefined, 'all', 'NEW');
  const input = nodes => nodes.find(node => node.type === 'input' && node.props.type === 'search').props;
  const submit = nodes => nodes.find(node => node.type === 'form' && node.props.role === 'search').props.onSubmit({ preventDefault() {} });
  let props = { ownerCode: 'ALICE' };
  renderSteps(client, () => ui.PersonalMemoryWorkbench(props),
    nodes => button(nodes, '下一页').onClick(),
    nodes => { assert.equal(detail(nodes).value.source, 'TWO'); input(nodes).onChange({ target: { value: ' 私密 ' } }); },
    nodes => { assert.equal(detail(nodes).value.source, 'TWO'); submit(nodes); },
    nodes => {
      assert.equal(detail(nodes).value.source, 'FOUND');
      assert.ok(button(nodes, '返回记忆列表'));
      assert.ok(button(nodes, '上一页').disabled);
      button(nodes, '下一页').onClick();
    },
    nodes => { assert.equal(detail(nodes).value.source, 'MORE'); button(nodes, '清除搜索').onClick(); },
    nodes => { assert.equal(detail(nodes).value.source, 'ONE'); input(nodes).onChange({ target: { value: '私密' } }); },
    nodes => { submit(nodes); props = { ownerCode: 'ALICE', initialProject: 'NEW' }; },
    nodes => { assert.equal(detail(nodes).value.source, 'PROJECT'); assert.equal(input(nodes).value, ''); input(nodes).onChange({ target: { value: '不外传' } }); },
    () => { props = { ownerCode: 'BOB' }; },
    nodes => { assert.equal(input(nodes).value, ''); assert.equal(detail(nodes), undefined); });
});

test('个人记忆首次打开或当前修订变化才重新加载完整历史，刷新不复用项目名或处理状态', async () => {
  const cached = memory();
  const calls = [];
  const signal = new AbortController().signal;
  const summary = memory({ projectName: undefined, historicalProject: true, lastVerifiedAt: '2026-11-12T00:00:00Z',
    reviewNeeded: true, projection: { ...cached.projection, status: 'pending' } });
  delete summary.history;
  let next = summary;
  let full = cached;
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    assert.ok(init.signal);
    return Response.json({ ok: true, data: url.includes('?') ? next : full });
  };
  const root = '/api/memory/personal/MEMORY-A';
  assert.deepEqual(await api.refreshPersonalMemory('MEMORY-A', undefined, signal), cached);
  const current = await api.refreshPersonalMemory('MEMORY-A', cached, signal);
  assert.equal(current.history, cached.history);
  assert.equal(current.projectName, undefined);
  assert.equal(current.historicalProject, true);
  assert.equal(current.projection.status, 'pending');
  assert.equal(current.lastVerifiedAt, summary.lastVerifiedAt);
  assert.deepEqual(calls.splice(0), [root, root + '?view=summary']);
  for (const change of [{ revision: 3 }, { revisionSource: 'REVISION-OTHER' }, { text: '新的修订' },
    { status: 'withdrawn' }, { projectCode: 'PROJECT-B' }, { applicability: 'account' }]) {
    next = { ...summary, ...change };
    full = { ...next, history: [{ ...cached.history[0], ...change }] };
    assert.deepEqual(await api.refreshPersonalMemory('MEMORY-A', cached, signal), JSON.parse(JSON.stringify(full)));
    assert.deepEqual(calls.splice(0), [root + '?view=summary', root]);
  }
  next = { ...summary, source: 'OTHER' };
  await assert.rejects(api.refreshPersonalMemory('MEMORY-A', cached, signal), error => error.code === 'memory_source_mismatch');
  assert.deepEqual(calls.splice(0), [root + '?view=summary']);
  full = cached;
  assert.deepEqual(await api.refreshPersonalMemory('MEMORY-A', memory({ source: 'OTHER' }), signal), cached);
  assert.deepEqual(calls, [root]);
});

test('管理列表使用较新的详情，私密搜索提示主动刷新，旧预览不会替代已撤回的新记录', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    i18n.setLocale(locale, false);
    for (const keyword of ['', 'private query']) {
      const { client } = pageClient();
      const value = memory({ text: 'stale-preview', projectName: 'Delivery', history: undefined });
      const current = memory({ revision: 3, revisionSource: 'R3', status: 'withdrawn', text: 'current-withdrawn', projectName: 'Delivery', history: [] });
      client.setQueryData(api.personalMemoryListKey('ALICE', 'all', undefined, undefined, keyword), { items: [value], truncated: false });
      client.setQueryData(api.personalMemoryDetailKey('ALICE', value.source), current);
      const steps = keyword ? [
        nodes => nodes.find(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: keyword } }),
        nodes => nodes.find(node => node.type === 'form' && node.props.role === 'search').props.onSubmit({ preventDefault() {} }),
        nodes => nodes.find(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'private draft' } }),
      ] : [];
      const html = renderSteps(client, () => ui.PersonalMemoryWorkbench({ ownerCode: 'ALICE' }), ...steps, nodes => {
        assert.equal(detail(nodes).value.status, 'withdrawn');
        assert.equal(Boolean(button(nodes, i18n.t('刷新搜索结果'))), Boolean(keyword));
      });
      assert.doesNotMatch(html, /stale-preview/);
      assert.match(html, /current-withdrawn/);
      if (keyword) assert.match(html, /private draft/);
      if (locale === 'en-US') assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    }
  }
});

test('树图管理直接使用稳定编码，目标不在第一页或已丢失时不能显示其他偏好', () => {
  const render = (found, ownerCode = 'ALICE') => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const unrelated = memory({ text: 'Not this row' });
    client.setQueryData(api.personalMemoryListKey('ALICE', 'all'), { items: [unrelated], truncated: true });
    client.setQueryData(api.personalMemoryDetailKey('ALICE', unrelated.source), unrelated);
    if (found) client.setQueryData(api.personalMemoryDetailKey('ALICE', 'OUTSIDE'), memory({ source: 'OUTSIDE', text: 'Right record' }));
    return renderSteps(client, () => ui.PersonalMemoryWorkbench({ embedded: true, ownerCode, fromTree: { source: 'OUTSIDE', onBack() {} } }));
  };
  const html = render(true);
  assert.match(html, /Right record/);
  assert.match(html, /返回个人记忆树图/);
  assert.match(html, /修订历史/);
  assert.doesNotMatch(html, /Not this row|个人记忆列表|下一页/);
  assert.doesNotMatch(render(false), /Not this row|Right record/);
  assert.doesNotMatch(render(true, 'OTHER'), /Not this row|Right record/);
});
