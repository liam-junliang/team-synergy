import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, ui, api, personalApi;
before(async () => {
  vite = await createSsrServer();
  [ui, api, personalApi] = await Promise.all(['MemoryCenterWorkbench.tsx', 'memoryCenterApi.ts', 'personalMemoryApi.ts'].map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => { await vite?.close(); });
const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
const view = (changes = {}) => ({ ownerCode: 'ALICE', projects: [{ code: 'PROJECT-A', name: '可见项目', status: 'active', indexes: 31, syncedIndexes: 31 }],
  personal: { active: 0, withdrawn: 0, total: 0 }, captures: { total: 0, counts: { pending: 0, processing: 0, completed: 0, skipped: 0, needs_clarification: 0, failed: 0 },
    recent: [], truncated: false, installation: 'unknown', localQueue: 'unknown' }, serviceEnabled: true, observedAt: '2026-11-17T10:00:00Z',
  model: { provider: 'openai', model: 'officeace/deepseek-v4.1-flash', providerSource: 'explicit', modelSource: 'explicit', observationScope: 'system_admin_only' }, ...changes });

test('empty capture and model panels distinguish server receipt, unknown integration, and actual provider configuration', () => {
  const html = renderToStaticMarkup(createElement(ui.MemoryCaptureSummary, { value: view() }));
  assert.match(html, /尚未收到事件/); assert.match(html, /客户端接入状态：未知/); assert.match(html, /0 个事件不代表已启用/);
  assert.doesNotMatch(html, /Hook 已启用|Hook 未安装|已经自动采集/);
  const model = renderToStaticMarkup(createElement(ui.MemoryModelPanel, { value: view() }));
  assert.match(model, /officeace\/deepseek-v4.1-flash/); assert.match(model, /显式配置/); assert.match(model, /逐事件模型调用证明/);
  assert.doesNotMatch(model, /实际请求|响应解析成功|管理员服务级观测|127\.0\.0\.1|api[_ -]?key/i);
  const defaults = view({ model: { provider: 'ollama', model: 'hub-qwen2.5:latest', providerSource: 'default', modelSource: 'default' } });
  assert.match(renderToStaticMarkup(createElement(ui.MemoryModelPanel, { value: defaults })), /默认值/);
});

test('overview counts an index once and the tabs include the experiences view', () => {
  const targets = [];
  const tree = ui.MemoryCenterOverview({ value: view(), onSelect: tab => targets.push(tab) });
  const html = renderToStaticMarkup(tree);
  assert.match(html, />31<\/p>/); assert.doesNotMatch(html, />62<\/p>/); assert.match(html, /同步就绪不等于方案已确认/);
  for (const node of elements(tree).filter(node => node.type === 'button')) node.props.onClick();
  assert.deepEqual(targets, ['projects', 'projects', 'personal', 'processing', 'processing']);
  const tabs = ui.MemoryCenterTabs({ selected: 'personal', onSelect: tab => targets.push(tab), disabled: true });
  const buttons = elements(tabs).filter(node => node.type === 'button');
  assert.equal(buttons.length, 6); assert.equal(buttons.filter(node => node.props.disabled).length, 5);
  assert.ok(buttons.some(node => node.props.children === 'Agent 经历'));
  assert.ok(buttons.some(node => node.props.children === '经验'));
});

test('actual workbench switches tabs to processing metadata while account cache isolation prevents another user exposure', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(api.memoryCenterKey('ALICE'), view());
  let stage = 0;
  function Probe() {
    const [, refresh] = useState(0);
    const tree = ui.MemoryCenterWorkbench({ ownerCode: 'ALICE' });
    const nav = elements(tree).find(node => node.type === ui.MemoryCenterTabs);
    if (stage === 0) { stage++; nav.props.onSelect('processing'); }
    else if (stage === 1) { stage++; assert.equal(nav.props.selected, 'processing'); refresh(1); }
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.equal(stage, 2); assert.match(html, /模型整理与观测/); assert.match(html, /尚无事件/);
    assert.match(html, /href="\/agent\/fleet\?drawer=connect&amp;setup=capture"/);
    assert.doesNotMatch(html, /整理回执|Hook 已信任/);
    const captures = view().captures;
    client.setQueryData(api.memoryCenterKey('ALICE'), view({ serviceEnabled: false, captures: {
      ...captures, total: 2, counts: { ...captures.counts, completed: 1, pending: 1 }, recent: [
        { code: 'DONE-123', receiptCode: 'RECEIPT-456', projectName: '可见项目', status: 'completed', sessionId: 'SESSION-A', eventId: 'EVENT-A', attempts: 1 },
        { code: 'QUEUED-789', projectName: '可见项目', status: 'pending', sessionId: 'SESSION-B', eventId: 'EVENT-B', attempts: 0 },
      ],
    } }));
    stage = 0;
    const withReceipts = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.match(withReceipts, /服务接收开关未开启，已有记录仍可查阅/);
    assert.match(withReceipts, /采集编号 <code[^>]*>DONE-123<\/code>/);
    assert.match(withReceipts, /整理回执 <code[^>]*>RECEIPT-456<\/code>/);
    assert.match(withReceipts, /采集编号 <code[^>]*>QUEUED-789<\/code>/);
    assert.equal((withReceipts.match(/整理回执/g) ?? []).length, 1);
    const foreign = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ui.MemoryCenterWorkbench, { ownerCode: 'BOB' })));
    assert.doesNotMatch(foreign, /可见项目|officeace|>31<\/p>|DONE-123|RECEIPT-456/); assert.match(foreign, /正在读取记忆中心/);
    assert.notDeepEqual(api.memoryCenterKey('ALICE'), api.memoryCenterKey('BOB'));
    assert.notDeepEqual(personalApi.personalMemoryListKey('ALICE', 'all'), personalApi.personalMemoryListKey('BOB', 'all'));
  } finally { client.clear(); }
});

function renderCenter(value, options = {}, setup) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(api.memoryCenterKey('ALICE'), value);
  try {
    setup?.(client);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ui.MemoryCenterWorkbench,
      { ownerCode: 'ALICE', embeddedInAgent: true, ...options })));
  } finally { client.clear(); }
}

test('getting started links use only an accessible project and distinguish paused capture from an unknown device', () => {
  const active = renderCenter(view(), { initialTab: 'overview', initialProject: 'PROJECT-A' });
  assert.match(active, /href="\/agent\/fleet\?project=PROJECT-A&amp;drawer=connect&amp;setup=capture"/);
  assert.match(active, /服务接收已开启/);
  assert.match(active, /客户端接入状态：未知/);
  assert.doesNotMatch(active, /<dt[^>]*>处理失败/);
  const paused = renderCenter(view({ serviceEnabled: false }));
  assert.match(paused, /服务接收开关未开启/);
  assert.doesNotMatch(paused, /setup=capture/);
  const stale = renderCenter(view(), { initialTab: 'processing', initialProject: 'REVOKED' });
  assert.doesNotMatch(stale, /REVOKED/);
  assert.match(stale, /href="\/agent\/fleet\?drawer=connect&amp;setup=capture"/);
});

test('Agent memory follows the top project switcher and never displays an unauthorized cached project', () => {
  for (const initialTab of ['projects', 'experiences']) {
    const standalone = renderCenter(view(), { initialTab, embeddedInAgent: false });
    assert.match(standalone, /<select aria-label="查看有权项目"/);
    const choose = renderCenter(view(), { initialTab });
    assert.doesNotMatch(choose, /<select aria-label="查看有权项目"/);
    assert.match(choose, /可见项目/);
    const blank = renderCenter(view({ projects: [{ code: 'PROJECT-A', name: '空项目', indexes: 0, syncedIndexes: 0 }] }), { initialTab });
    assert.match(blank, /暂无资料索引/);
    assert.doesNotMatch(blank, /0\/0/);
    const revoked = renderCenter(view(), { initialTab, initialProject: 'REVOKED' }, client => {
      client.setQueryData(api.memoryCenterKey('ALICE', 'REVOKED'), view({ selectedProject: {
        materials: { projectCode: 'REVOKED', experienceRecallEnabled: true }, shared: [],
      } }));
    });
    assert.match(revoked, /所选项目不可读取/);
    assert.doesNotMatch(revoked, /本项目已启用 Agent 经验推荐|项目记忆子视图|REVOKED/);
    const none = renderCenter(view({ projects: [] }), { initialTab });
    assert.match(none, /当前没有可读取的项目/);
    assert.match(none, /href="\/teams"/);
  }
});

test('共享来源只为有原议题的记录提供精确链接，不把未关联的记忆引向首个议题', () => {
  const project = 'PROJECT-A';
  const html = renderCenter(view(), { initialTab: 'projects', initialProject: project, showSources: true }, client => {
    client.setQueryData(api.memoryCenterKey('ALICE', project), view({ selectedProject: {
      materials: { projectCode: project, enabled: false, documents: [], counts: { total: 0, pending: 0, notQueued: 0, processing: 0, needsReconcile: 0 } },
      shared: [
        { source: 'ENTRY-B2', state: 'confirmed', text: '按地区汇总', topicCode: 'TOPIC-B', requirementCode: 'REQ-1', sourceRevision: 7 },
        { source: 'ENTRY-A3', state: 'discussed', text: '按月对账', topicCode: 'TOPIC-A' },
        { source: 'FRAGMENT', state: 'discussed', text: '未关联议题', requirementCode: 'REQ-2' },
      ],
    } }));
  });
  assert.match(html, /requirements\?tab=topics&amp;topic=TOPIC-B&amp;entry=ENTRY-B2&amp;from=memory">查看业务来源 · r7/);
  assert.match(html, /requirements\?tab=topics&amp;topic=TOPIC-A&amp;entry=ENTRY-A3&amp;from=memory">查看业务来源/);
  assert.equal(html.match(/查看业务来源/g)?.length, 2);
  assert.match(html, /未关联议题/);
});

test('a scoped graph links to documents and an embedded personal view uses the center refresh action', () => {
  const graph = renderCenter(view(), { initialTab: 'projects', initialProject: 'PROJECT-A' });
  assert.match(graph, /href="\/projects\/PROJECT-A\/documents"/);
  assert.doesNotMatch(graph, /查看有权项目|返回项目/);
  const personal = renderCenter(view(), { initialTab: 'personal', initialProject: 'PROJECT-A' });
  assert.match(personal, />刷新<\/button>/);
  assert.doesNotMatch(personal, />刷新记忆<\/button>/);
});

test('an approved memory route change releases the previous edit guard only when its scope or tab changes', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(api.memoryCenterKey('ALICE'), view());
  const props = { ownerCode: 'ALICE', embeddedInAgent: true, initialTab: 'personal',
    initialProject: 'PROJECT-A', personalProject: 'PROJECT-B' };
  let previous;
  function Probe() {
    const [step, advance] = useState(0);
    const tree = ui.MemoryCenterWorkbench(props);
    const nodes = elements(tree);
    const nav = nodes.find(node => node.type === ui.MemoryCenterTabs).props;
    const cards = nodes.find(node => node.props.onBusyChange);
    assert.equal(nav.selected, props.initialTab);
    if (step === 0) {
      previous = cards.key;
      cards.props.onBusyChange(true);
    } else if (step === 1) {
      assert.equal(cards.key, previous);
      assert.equal(nav.disabled, true);
      props.personalProject = 'PROJECT-A';
    } else if (step === 2 || step === 3) {
      assert.notEqual(cards.key, previous);
      assert.equal(nav.disabled, false);
      previous = cards.key;
      cards.props.onBusyChange(true);
      if (step === 2) props.initialProject = 'PROJECT-B';
      else props.initialTab = 'overview';
    } else {
      assert.equal(cards, undefined);
      assert.equal(nav.disabled, false);
      return tree;
    }
    advance(step + 1);
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.doesNotMatch(html, /个人记忆视图模式/);
  } finally { client.clear(); }
});

test('Back to another memory tab keeps the chosen project index and personal tree modes', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(api.memoryCenterKey('ALICE'), view());
  function Probe() {
    const [step, advance] = useState(0);
    const personal = step % 2 === 1;
    const tree = ui.MemoryCenterWorkbench({ ownerCode: 'ALICE', embeddedInAgent: true,
      initialProject: 'PROJECT-A', initialTab: personal ? 'personal' : 'projects' });
    const title = personal ? '个人记忆树图' : '资料索引与共享来源';
    const button = elements(tree).find(node => node.type === 'button' && node.props.children === title);
    assert.ok(button, title);
    if (step < 2) button.props.onClick();
    else assert.equal(button.props['aria-pressed'], true);
    if (step < 3) advance(step + 1);
    return tree;
  }
  try { renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))); }
  finally { client.clear(); }
});

const privateNode = 'personal_experience:PRIVATE-NODE';
const publicNode = 'material:project:PUBLIC-NODE';
const projectList = ['PROJECT-A', 'PROJECT-B', 'PROJECT-C'].map(code => ({ code, name: code, status: 'active' }));

function memoryTrip(t) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  for (const ownerCode of ['ALICE', 'BOB']) client.setQueryData(api.memoryCenterKey(ownerCode), view({ ownerCode, projects: projectList }));
  const routes = [];
  function mount(overrides, ...steps) {
    const props = { ownerCode: 'ALICE', embeddedInAgent: true, initialProject: 'PROJECT-A', initialTab: 'personal', showTree: true,
      onRouteChange: next => routes.push(next), ...overrides };
    let index = 0;
    function Probe() {
      const [, advance] = useState(0);
      const tree = ui.MemoryCenterWorkbench(props);
      const rows = elements(tree);
      const find = predicate => rows.find(predicate)?.props;
      const step = steps[index++];
      step?.({
        props, tabs: find(node => node.type === ui.MemoryCenterTabs),
        personal: find(node => node.props.onJumpToProjectNode), project: find(node => node.props.onSelectNodeKey),
        cards: find(node => node.props.onBusyChange),
        picker: find(node => node.props['aria-label'] === '查看有权项目'),
        back: find(node => node.type === 'button' && node.props.children === '返回个人记忆')
          ?? find(node => node.props.onSelectNodeKey)?.returnAction?.props,
      });
      if (index < steps.length) advance(index);
      return tree;
    }
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.ok(index >= steps.length);
    return html;
  }
  const projectPage = { initialProject: 'PROJECT-B', initialTab: 'projects', initialNodeKey: publicNode, showTree: false };
  const jump = ({ personal }) => personal.onJumpToProjectNode('PROJECT-B', publicNode, privateNode);
  return { client, routes, mount, projectPage, jump };
}

test('个人树跨项目访问公开引用，路由重建后仍能返回原项目和私有节点，公共地址不带私有数据', async t => {
  const { agentMemoryWorkspacePath } = await vite.ssrLoadModule('/src/workspaceRouting.ts');
  const { mount, projectPage, routes, jump } = memoryTrip(t);
  mount({}, jump);
  assert.deepEqual(routes[0], { projectCode: 'PROJECT-B', tab: 'projects', nodeKey: publicNode });
  mount(projectPage, ({ project, back }) => {
    assert.equal(project.initialNodeKey, publicNode);
    assert.ok(back);
  });
  mount(projectPage, ({ back }) => back.onClick());
  assert.deepEqual(routes[1], { projectCode: 'PROJECT-A', tab: 'personal', showTree: true });
  mount({}, ({ personal }) => assert.equal(personal.initialNodeKey, privateNode));
  mount(projectPage, ({ back }) => assert.equal(back, undefined));
  for (const route of routes) {
    const href = agentMemoryWorkspacePath(route, { view: route.tab, node: route.nodeKey, showTree: route.showTree });
    assert.doesNotMatch(decodeURIComponent(href), /PRIVATE-NODE|personal_experience/);
  }
});

test('跨项目引用的搜索词和视图仅在原账号内存中往返，项目页面、查询键和公开路由均不含私有内容', t => {
  for (const viewMode of ['list', 'graph']) {
    const { mount, client, projectPage, routes } = memoryTrip(t);
    const view = { search: '  我的回放 PRIVATE-SEARCH  ', viewMode };
    const personalJump = ({ personal }) => personal.onJumpToProjectNode('PROJECT-B', publicNode, privateNode, view);
    mount({}, personalJump);
    const html = mount(projectPage, ({ project, back }) => {
      assert.ok(back);
      assert.equal(project.returnAction?.props.onClick, back.onClick);
    });
    assert.doesNotMatch(html, /PRIVATE-SEARCH|PRIVATE-NODE/);
    mount({ ...projectPage, ownerCode: 'BOB' }, ({ back }) => assert.equal(back, undefined));
    mount(projectPage, ({ back }) => back.onClick());
    mount({}, ({ personal }) => {
      assert.equal(personal.initialNodeKey, privateNode);
      assert.deepEqual(personal.initialView, view);
    });
    for (const other of [{ ownerCode: 'BOB' }, { initialProject: 'PROJECT-C' }]) {
      mount(other, ({ personal }) => assert.equal(personal.initialView, undefined));
    }
    assert.doesNotMatch(JSON.stringify([routes, client.getQueryCache().getAll().map(query => query.queryKey)]),
      /PRIVATE-SEARCH|PRIVATE-NODE|我的回放/);
    client.clear();
    mount({}, ({ personal }) => assert.equal(personal.initialView, undefined));
  }
});

test('独立工作台同一组件的项目引用和个人偏好编辑都恢复此前的搜索词与模式', t => {
  const { mount } = memoryTrip(t);
  const view = { search: 'private', viewMode: 'list' };
  mount({ embeddedInAgent: false },
    ({ personal }) => personal.onJumpToProjectNode('PROJECT-B', publicNode, privateNode, view),
    ({ back }) => back.onClick(),
    ({ personal }) => {
      assert.deepEqual(personal.initialView, view);
      personal.onManage('PREF', 'personal_preference:PREF', view);
    },
    ({ cards }) => cards.fromTree.onBack(),
    ({ personal }) => assert.deepEqual(personal.initialView, view));
});

test('跨项目返回仅绑定同账号、匹配的项目和公开节点，主动换节点后不会重新出现', t => {
  const { mount, projectPage, jump } = memoryTrip(t);
  for (const change of [{ ownerCode: 'BOB' }, { initialProject: 'PROJECT-C' }, { initialNodeKey: 'decision:OTHER' },
    { initialNodeKey: undefined }, { initialNodeKey: null }, { initialNodeKey: undefined, showSources: true }]) {
    mount({}, jump);
    mount({ ...projectPage, ...change }, ({ back }) => assert.equal(back, undefined));
  }
  mount({}, jump);
  mount(projectPage, ({ project, back }) => {
    assert.ok(back);
    project.onSelectNodeKey('decision:OTHER');
  });
  mount(projectPage, ({ back }) => assert.equal(back, undefined));
  mount({}, ({ personal }) => assert.equal(personal.initialNodeKey, undefined));
});

test('重复点击当前记忆标签不会丢失树图打开的个人编辑器及其未保存保护', t => {
  const { mount } = memoryTrip(t);
  mount({ embeddedInAgent: false },
    ({ personal }) => personal.onManage('PREF-1', 'personal_preference:PREF-1'),
    ({ cards }) => cards.onBusyChange(true),
    ({ tabs }) => {
      assert.equal(tabs.disabled, true);
      tabs.onSelect('personal');
    },
    ({ cards, tabs }) => {
      assert.equal(cards.fromTree.source, 'PREF-1');
      assert.equal(tabs.disabled, true);
    });
});

test('同项目往返与独立工作台不依赖组件重建，手动切项目或切标签清除返回位置', t => {
  const { routes, mount, jump, projectPage } = memoryTrip(t);
  mount({ embeddedInAgent: false }, jump,
    ({ back, project }) => {
      assert.equal(project.projectCode, 'PROJECT-B');
      assert.equal(project.initialNodeKey, publicNode);
      back.onClick();
    },
    ({ personal }) => {
      assert.equal(personal.initialNodeKey, privateNode);
      jump({ personal });
    },
    ({ picker }) => picker.onChange({ target: { value: 'PROJECT-C' } }),
    ({ picker, back }) => { assert.equal(back, undefined); picker.onChange({ target: { value: 'PROJECT-B' } }); },
    ({ back }) => assert.equal(back, undefined));
  assert.deepEqual(routes, []);
  const start = { initialProject: 'PROJECT-B', initialTab: 'personal', showTree: true };
  mount(start, ({ props, personal }) => { jump({ personal }); Object.assign(props, projectPage); },
    ({ props, back }) => { back.onClick(); Object.assign(props, start, { initialNodeKey: undefined }); },
    ({ personal }) => assert.equal(personal.initialNodeKey, privateNode));
  mount({}, jump);
  mount(projectPage, ({ tabs }) => tabs.onSelect('overview'));
  mount(projectPage, ({ back }) => assert.equal(back, undefined));
});

test('目标项目失权不展示返回记录，来源项目失权则回到本人树但不复用已失效项目', t => {
  const { client, routes, mount, projectPage, jump } = memoryTrip(t);
  mount({}, jump);
  client.setQueryData(api.memoryCenterKey('ALICE'), view());
  const denied = mount(projectPage, ({ back }) => assert.equal(back, undefined));
  assert.match(denied, /所选项目不可读取/);
  client.setQueryData(api.memoryCenterKey('ALICE'), view({ projects: projectList.slice(1) }));
  mount({}, jump);
  mount(projectPage, ({ back }) => back.onClick());
  assert.deepEqual(routes.at(-1), { projectCode: undefined, tab: 'personal', showTree: true });
  mount({ initialProject: undefined }, ({ personal }) => assert.equal(personal.initialNodeKey, privateNode));
  mount({ initialProject: undefined, ownerCode: 'BOB' }, ({ personal }) => assert.equal(personal.initialNodeKey, undefined));
  client.clear();
  mount({ initialProject: undefined }, ({ personal }) => assert.equal(personal.initialNodeKey, undefined));
});

test('项目列表尚未刷新时，图谱明确拒绝访问也会阻止使用旧返回位置；临时离线仍可返回', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const { projectWikiGraphKey } = await vite.ssrLoadModule('/src/wikiGraphApi.ts');
  for (const denied of [true, false]) {
    const { client, mount, jump, projectPage } = memoryTrip(t);
    mount({}, jump);
    const key = projectWikiGraphKey('ALICE', projectPage.initialProject);
    client.setQueryData(key, { projectCode: projectPage.initialProject, nodes: [], edges: [] });
    client.getQueryCache().find({ queryKey: key }).setState({ status: 'error',
      error: denied ? new ApiError('project_forbidden', 'Permission denied', 403) : new TypeError('Offline') });
    mount(projectPage, ({ back }) => assert.equal(Boolean(back), !denied));
  }
});

test('无出发项目也能往返，个人标识不能从任何节点选择操作进入公共路由', t => {
  const { routes, mount, projectPage, jump } = memoryTrip(t);
  const empty = { initialProject: undefined };
  mount(empty, ({ personal }) => {
    personal.onJumpToProjectNode('PROJECT-B', privateNode, privateNode);
    assert.deepEqual(routes, []);
    jump({ personal });
  });
  mount(projectPage, ({ project, back }) => {
    project.onSelectNodeKey(privateNode);
    assert.equal(routes.length, 1);
    back.onClick();
  });
  assert.deepEqual(routes.at(-1), { projectCode: undefined, tab: 'personal', showTree: true });
  mount(empty, ({ personal }) => assert.equal(personal.initialNodeKey, privateNode));
  mount({ initialProject: 'PROJECT-C' }, ({ personal }) => assert.equal(personal.initialNodeKey, undefined));
  assert.doesNotMatch(JSON.stringify(routes), /PRIVATE-NODE|personal_experience/);
});

test('Agent memory opens the linked project experience only for the current authorized account', async () => {
  const [{ AgentWorkspace }, { parseWorkspacePath }, { experienceListKey, experienceDetailKey }, { ApiError }] =
    await Promise.all(['AgentWorkspace.tsx', 'workspaceRouting.ts', 'experienceApi.ts', 'apiError.ts'].map(file => vite.ssrLoadModule('/src/' + file)));
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const location = { ownerCode: 'ALICE', projectCode: 'PROJECT-A', scope: 'project' };
  const root = 'A'.repeat(20);
  const route = parseWorkspacePath('/agent/memory?project=PROJECT-A&memory_view=experiences&experience=' + root);
  const render = (code = 'ALICE') => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(AgentWorkspace, { user: { code }, route })));
  const policyKey = api.memoryCenterKey('ALICE', 'PROJECT-A');
  try {
    client.setQueryData(api.memoryCenterKey('ALICE'), view());
    client.setQueryData(policyKey, view({ selectedProject: { materials: { projectCode: 'PROJECT-A', experienceRecallEnabled: true } } }));
    client.setQueryData(experienceListKey(location), []);
    client.setQueryData(experienceDetailKey(location, root), { experience: root, source: 'LINKED-PROOF', scope: 'project',
      revision: 1, state: 'clue', conditions: { system: '系统', version: '1.0', symptom: '超时' }, evidence: [],
      independentCount: 0, canManage: false, recommendation: 'LINKED-RECOMMENDATION' });
    assert.match(render(), /LINKED-RECOMMENDATION/);
    assert.doesNotMatch(render('BOB'), /LINKED-RECOMMENDATION|LINKED-PROOF/);
    client.getQueryCache().find({ queryKey: policyKey }).setState({ status: 'error', error: new ApiError('forbidden', 'denied', 403) });
    assert.doesNotMatch(render(), /LINKED-RECOMMENDATION|LINKED-PROOF/);
    client.setQueryData(api.memoryCenterKey('ALICE'), view({ projects: [] }));
    assert.doesNotMatch(render(), /LINKED-RECOMMENDATION|LINKED-PROOF/);
  } finally { client.clear(); }
});

test('experience policy read failures can be retried without rendering stale settings', () => {
  const html = renderCenter(view(), { initialTab: 'experiences', initialProject: 'PROJECT-A' }, client => {
    const key = api.memoryCenterKey('ALICE', 'PROJECT-A');
    client.setQueryData(key, view({ selectedProject: { materials: { projectCode: 'PROJECT-A', experienceRecallEnabled: true } } }));
    client.getQueryCache().find({ queryKey: key }).setState({ status: 'error', error: new Error('private back-end error') });
  });
  assert.match(html, /项目记忆暂时无法读取/);
  assert.match(html, />重试<\/button>/);
  assert.doesNotMatch(html, /private back-end error|本项目已启用 Agent 经验推荐/);
});

test('project managers can toggle experience recommendations and members can see their status', () => {
  const client = new QueryClient();
  const render = (enabled, canManage) => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ui.ExperienceRecallPolicy, { ownerCode: 'ALICE',
      policy: { projectCode: 'PROJECT-A', experienceRecallEnabled: enabled, canManage } })));
  try {
    assert.match(render(false, true), /<button[^>]*>启用经验推荐/);
    assert.match(render(true, true), /<button[^>]*>暂停经验推荐/);
    assert.match(render(false, false), /本项目已暂停 Agent 经验推荐/);
    assert.doesNotMatch(render(true, false), /<button/);
  } finally { client.clear(); }
});

test('switching projects remounts the experience workspace with a different edit boundary', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const value = view();
  value.projects.push({ ...value.projects[0], code: 'PROJECT-B', name: '另一个项目' });
  client.setQueryData(api.memoryCenterKey('ALICE'), value);
  const keys = [];
  let stage = 0;
  function Probe() {
    const tree = ui.MemoryCenterWorkbench({ ownerCode: 'ALICE' });
    const nodes = elements(tree);
    const nav = nodes.find(node => node.type === ui.MemoryCenterTabs);
    if (stage === 0) { stage++; nav.props.onSelect('experiences'); return tree; }
    const project = nodes.find(node => node.type === 'select' && node.props['aria-label'] === '查看有权项目');
    if (stage === 1) { stage++; project.props.onChange({ target: { value: 'PROJECT-A' } }); return tree; }
    const workspace = nodes.find(node => node.props.ownerCode === 'ALICE' && node.props.projectCode === project.props.value);
    keys.push(workspace.key);
    if (stage === 2) { stage++; project.props.onChange({ target: { value: 'PROJECT-B' } }); }
    return tree;
  }
  try {
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.deepEqual(keys, ['ALICE:PROJECT-A', 'ALICE:PROJECT-B']);
  } finally { client.clear(); }
});

test('administrator model totals are explicitly service-process scoped, never presented as personal history', () => {
  const value = view(); value.model.observation = { scope: 'service_process', startedAt: '2026-11-17T10:00:00Z', attempts: 3, successes: 2, errors: 1 };
  const html = renderToStaticMarkup(createElement(ui.MemoryModelPanel, { value }));
  assert.match(html, /管理员服务级观测：仅当前进程/); assert.match(html, /不是当前账号的调用历史/); assert.match(html, /重启前和其他进程的调用未知/);
});

test('任务进入记忆中心后，概览与事件诊断保留团队和返回路径，项目失效后全部清除', () => {
  const context = { initialProject: 'PROJECT-A', teamCode: 'TEAM-A', agentReturnPath: '/projects/PROJECT-A/board?task=TASK-A' };
  for (const initialTab of ['overview', 'processing']) {
    const html = renderCenter(view(), { ...context, initialTab });
    assert.match(html, /href="\/agent\/fleet\?project=PROJECT-A&amp;team=TEAM-A&amp;return=%2Fprojects%2FPROJECT-A%2Fboard%3Ftask%3DTASK-A&amp;drawer=connect&amp;setup=capture"/);
    const stale = renderCenter(view(), { ...context, initialProject: 'OLD', initialTab });
    assert.doesNotMatch(stale, /team=TEAM-A|TASK-A|project=OLD/);
    const other = renderCenter(view(), { ...context, agentReturnPath: '/projects/OTHER/board?task=PRIVATE', initialTab });
    assert.doesNotMatch(other, /OTHER|PRIVATE/);
  }
});
