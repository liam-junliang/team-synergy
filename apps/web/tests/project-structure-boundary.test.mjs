import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

test('功能模块页只展示模块与 Feature，不渲染计划字段', async () => {
  const vite = await createSsrServer('silent');
  try {
    const { ProjectStructureWorkbench, initializeModuleSelection } = await vite.ssrLoadModule('/src/ProjectStructureWorkbench.tsx');
    const projectCode = 'PROJECT-A';
    const client = new QueryClient();
    client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active' });
    client.setQueryData(['project-modules', projectCode], [
      { code: 'MODULE-1', project_code: projectCode, name: '需求结构', summary: null, status: 'active' },
    ]);
    client.setQueryData(['features', projectCode], [
      {
        code: 'FEATURE-1', project_code: projectCode, title: '模块 Feature 管理', goal: '保持职责单一', status: 'active',
        module_code: 'MODULE-1', module_name: '需求结构', milestone_code: 'MILESTONE-1', milestone_name: '计划节点',
        start_at: '2026-08-18', end_at: '2026-08-28',
      },
    ]);

    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(ProjectStructureWorkbench, { projectCode }),
    ));

    assert.match(html, /<h1 class="ui-page-title">[^<]*功能模块/);
    assert.match(html, /ui-page-description/);
    assert.doesNotMatch(html, /FUNCTION MODULES/);
    assert.match(html, /模块 Feature 管理/);
    assert.match(html, /需求结构/);
    assert.match(html, /搜索功能、模块/);
    assert.match(html, /调整模块顺序：需求结构/);
    assert.match(html, /调整功能顺序：模块 Feature 管理/);
    assert.equal((html.match(/新增功能/g) ?? []).length, 1, '功能列表只保留一个新增入口');
    assert.equal((html.match(/新增模块/g) ?? []).length, 1, '新增模块入口只出现在模块列表标题栏');
    assert.doesNotMatch(html, /新建功能/);
    assert.doesNotMatch(html, /里程碑|排期|MILESTONE-1|2026-08-18|2026-08-28/);
    for (const role of ['member', 'viewer', 'admin']) {
      client.setQueryData(['project', projectCode], { code: projectCode, role, status: 'active' });
      const rendered = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ProjectStructureWorkbench, { projectCode })));
      if (role === 'admin') assert.match(rendered, /新增模块/);
      else assert.doesNotMatch(rendered, /新增模块|新增功能|编辑模块：|调整模块顺序：|调整功能顺序：/);
      assert.match(rendered, /模块 Feature 管理/);
    }
    client.clear();
    assert.equal(initializeModuleSelection(undefined, [{ code: 'MODULE-1' }]), 'MODULE-1');
    assert.equal(initializeModuleSelection(null, [{ code: 'MODULE-1' }]), null, '用户选择全部后不能再次自动选中首个模块');
  } finally {
    await vite.close();
  }
});

test('Feature 编辑表单不再提交里程碑或日期字段', async () => {
  const source = await readFile(new URL('../src/ProjectStructureWorkbench.tsx', import.meta.url), 'utf8');

  assert.doesNotMatch(source, /listProjectMilestones|ProjectMilestone|milestone_code|milestone_name|start_date|end_date/);
  assert.match(source, /description=\{t\("功能用于关联需求和任务。模块可以稍后再选。"\)\}/);
  assert.match(source, /project_code: projectCode/);
  assert.match(source, /aria-pressed=\{selectedModuleCode === null\}/);
  assert.match(source, /aria-pressed=\{selectedModuleCode === module\.code\}/);
  assert.match(source, /aria-label=\{t\("筛选模块：\{p0\}", \{ p0: module\.name \}\)\}/);
  assert.match(source, /ui-context-action-selected/);
  assert.match(source, /aria-label=\{t\("编辑模块：\{p0\}", \{ p0: module\.name \}\)\}/);
  assert.match(source, /aria-label=\{t\("编辑功能：\{p0\}", \{ p0: feature\.title \}\)\}/);
  assert.match(source, /reorderProjectModules/);
  assert.match(source, /reorderFeatures/);
  assert.match(source, /moveModuleWithKeyboard/);
  assert.match(source, /moveFeatureWithKeyboard/);
  assert.doesNotMatch(source, /text-xs font-semibold text-cyan-700 hover:text-cyan-800/);
  assert.doesNotMatch(source, /openEditFeature\(feature\)[\s\S]{0,120}ui-button-strong/);

  const moduleDialogSource = source.slice(source.indexOf('function ModuleDialog'), source.indexOf('function FeatureDialog'));
  assert.doesNotMatch(moduleDialogSource, /Field label="状态"|MODULE_STATUS_OPTIONS|setStatus/);
  assert.match(moduleDialogSource, /归档模块/);

  const featureDialogSource = source.slice(source.indexOf('function FeatureDialog'), source.indexOf('function Field'));
  assert.match(featureDialogSource, /交付状态/);
  assert.match(featureDialogSource, /归档功能/);
  assert.doesNotMatch(featureDialogSource, /draft|confirmed|implementing/);

  const apiSource = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
  assert.match(apiSource, /fetchEnvelope<RawProjectModule>\(`\/modules\/\$\{encodeURIComponent\(moduleCode\)\}`/);
  assert.match(apiSource, /\/modules\/order/);
  assert.match(apiSource, /\/features\/order/);
  assert.match(apiSource, /left\.order - right\.order/);
});

test('自动轮询只保留在任务看板，不作为全站查询默认值', async () => {
  const vite = await createSsrServer('silent');
  try {
    const { createWebQueryClient, TASK_BOARD_REFRESH_INTERVAL_MS } = await vite.ssrLoadModule('/src/queryPolicy.ts');
    const client = createWebQueryClient();
    const defaults = client.getDefaultOptions().queries;

    assert.equal(defaults.refetchInterval, undefined);
    assert.equal(defaults.refetchOnWindowFocus, false);
    assert.equal(defaults.staleTime, 30_000);
    assert.equal(TASK_BOARD_REFRESH_INTERVAL_MS, 10_000);

    const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
    assert.match(appSource, /queryKey: \['tasks', projectCode\][\s\S]{0,160}refetchInterval: TASK_BOARD_REFRESH_INTERVAL_MS/);
  } finally {
    await vite.close();
  }
});

test('管理者从功能模块列表编辑，保留名称、当前归属和归档限制', async () => {
  const vite = await createSsrServer('silent');
  const client = new QueryClient();
  try {
    const { ProjectStructureWorkbench } = await vite.ssrLoadModule('/src/ProjectStructureWorkbench.tsx');
    const projectCode = 'PROJECT-A';
    const module = { code: 'MOD-1', project_code: projectCode, name: 'Orders', status: 'active' };
    const feature = { code: 'F-1', project_code: projectCode, module_code: module.code, title: 'Auto-fill', status: 'active' };
    client.setQueryData(['project', projectCode], { code: projectCode, role: 'admin', status: 'active' });
    client.setQueryData(['project-modules', projectCode], [module]);
    client.setQueryData(['features', projectCode], [feature]);

    function elements(node) {
      if (Array.isArray(node)) return node.flatMap(elements);
      return node?.props ? [node, ...elements(node.props.children)] : [];
    }
    let editor;
    function edit(label) {
      let opened = false;
      function OpenEditor() {
        const tree = ProjectStructureWorkbench({ projectCode });
        if (!opened) {
          opened = true;
          elements(tree).find(node => node.props['aria-label'] === label).props.onClick();
        } else {
          editor = elements(tree).find(node => node.props.onLifecycleChange);
        }
        return tree;
      }
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(OpenEditor))).split('role="dialog"').at(-1);
    }
    const editModule = edit('编辑模块：Orders');
    assert.match(editModule, /value="Orders"/);
    assert.match(editModule, /<form id="[^"]+"/);
    assert.doesNotMatch(editModule, />MODULE</);
    assert.match(editModule, /<button[^>]*disabled=""[^>]*>[\s\S]*归档模块/);
    assert.match(editModule, /仍有 1 个未归档功能/);
    assert.match(editModule, /保存模块/);
    const editFeature = edit('编辑功能：Auto-fill');
    assert.match(editFeature, /value="Auto-fill"/);
    assert.match(editFeature, /<option value="MOD-1" selected="">Orders · MOD-1/);
    assert.match(editFeature, /保存功能/);
    assert.match(editFeature, /<form id="[^"]+"/);
    assert.doesNotMatch(editFeature, />FEATURE</);
    assert.doesNotMatch(editFeature, /里程碑|排期/);

    const states = [];
    function RenameAndRestore() {
      const dialog = editor.type(editor.props);
      const name = elements(dialog).find(node => node.type === 'input' && node.props.required);
      states.push([name.props.value, dialog.props.dirty, dialog.props.leading.props.disabled]);
      if (states.length === 1) name.props.onChange({ target: { value: 'Revised' } });
      if (states.length === 2) name.props.onChange({ target: { value: feature.title } });
      return null;
    }
    renderToStaticMarkup(createElement(RenameAndRestore));
    assert.deepEqual(states, [
      ['Auto-fill', false, false],
      ['Revised', true, true],
      ['Auto-fill', false, false],
    ], '修改功能时禁用归档，恢复原值时无需确认放弃');

    const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
    try {
      await setLocale('en-US', false);
      assert.doesNotMatch(edit('Edit feature: Auto-fill'), /[\u4e00-\u9fff]/);
      assert.doesNotMatch(edit('Edit module: Orders'), /[\u4e00-\u9fff]/);
    } finally { await setLocale('zh-CN', false); }
  } finally {
    client.clear();
    await vite.close();
  }
});

const orders = { code: 'M1', project_code: 'P', name: 'Orders', summary: 'Import orders', status: 'active', order: 5 };
const billing = { ...orders, code: 'M2', name: 'Billing', order: 6 };
const archived = { ...orders, code: 'M3', name: 'Legacy', status: 'archived' };
const importer = { code: 'F', project_code: 'P', module_code: 'M1', module_name: 'Orders', title: 'Import', goal: 'Skip duplicates', status: 'active', order: 3 };
const structureNodes = node => Array.isArray(node) ? node.flatMap(structureNodes) : node?.props ? [node, ...structureNodes(node.props.children)] : [];

async function structureFixture(t) {
  const vite = await createSsrServer('silent');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  t.after(async () => { client.clear(); await vite.close(); });
  const { ProjectStructureWorkbench } = await vite.ssrLoadModule('/src/ProjectStructureWorkbench.tsx');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([init.method, String(url), JSON.parse(init.body)]);
    return Response.json({ ok: true, data: { code: 'Saved', project_code: 'P', name: 'Saved', title: 'Saved' } });
  });
  function open(label, { features = [importer], modules = [orders, billing, archived], select } = {}) {
    client.setQueryData(['project', 'P'], { code: 'P', role: 'admin', status: 'active' });
    client.setQueryData(['project-modules', 'P'], modules);
    client.setQueryData(['features', 'P'], features);
    let dialog;
    const actions = [select, label].filter(Boolean);
    function Open() {
      const tree = ProjectStructureWorkbench({ projectCode: 'P' });
      const nodes = structureNodes(tree);
      const action = actions.shift();
      if (action) nodes.find(node => node.type === 'button'
        && (node.props['aria-label'] === action || node.props.children?.includes?.(action))).props.onClick();
      else dialog = nodes.find(node => node.props.onLifecycleChange);
      return tree;
    }
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Open)));
    return { dialog, html };
  }
  async function save({ dialog }, fields, refresh = {}) {
    calls.length = 0;
    let disabled;
    function Edit() {
      const [edited, setEdited] = useState(false);
      const form = dialog.type(edited ? { ...dialog.props, ...refresh } : dialog.props);
      if (!edited) {
        const nodes = structureNodes(form);
        for (const [label, value] of Object.entries(fields)) {
          const field = nodes.find(node => node.props.label === label);
          field.props.children.props.onChange({ target: { value } });
        }
        setEdited(true);
      } else {
        disabled = form.props.submitDisabled;
        if (!disabled) form.props.onSubmit();
      }
      return null;
    }
    renderToStaticMarkup(createElement(Edit));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, disabled ? 0 : 1);
    return calls[0];
  }
  return { open, save, calls };
}

test('模块编辑只 PATCH 变更的字段，清空摘要和归档不会重写其他内容', async t => {
  const { open, save, calls } = await structureFixture(t);
  const edit = open('编辑模块：Orders', { features: [] });
  assert.deepEqual(await save(edit, { 模块摘要: '  ' }), ['PATCH', '/api/modules/M1', { description: '' }]);
  assert.deepEqual(await save(edit, { 模块名称: '  Sales ' }), ['PATCH', '/api/modules/M1', { name: 'Sales' }]);
  assert.equal(await save(edit, { 模块名称: ' Orders ' }), undefined);
  edit.dialog.props.onLifecycleChange();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['PATCH', '/api/modules/M1', { status: 'archived' }]]);
  assert.deepEqual(await save(open('新增模块'), { 模块名称: '  Archive  ' }),
    ['POST', '/api/projects/P/modules', { name: 'Archive', description: null }]);
});

test('功能编辑只提交主动修改，保留刷新后的其他状态、名称、归属与排序', async t => {
  const { open, save } = await structureFixture(t);
  const edit = open('编辑功能：Import');
  const refreshed = { ...importer, status: 'delivered', order: 0, title: 'New import', module_code: 'M2' };
  assert.deepEqual(await save(edit, { '目标 / 说明': '' }, { state: { mode: 'edit', feature: refreshed } }),
    ['PATCH', '/api/features/F', { goal: null }]);
  assert.deepEqual(await save(edit, { 所属模块: '' }), ['PATCH', '/api/features/F', { module_code: null }]);
  assert.deepEqual(await save(edit, { 所属模块: 'M2', 交付状态: 'delivered' }),
    ['PATCH', '/api/features/F', { module_code: 'M2', status: 'delivered' }]);
  assert.equal(await save(edit, { 功能名称: '  Import  ' }), undefined);
  assert.deepEqual(await save(open('新增功能', { select: '筛选模块：Billing' }), { 功能名称: ' Transactions ' }),
    ['POST', '/api/features', { project_code: 'P', title: 'Transactions', status: 'active', module_code: 'M2', module_name: 'Billing' }]);
});

test('模块缺失、归档或同名时不误清归属，不向已归档模块新分配功能', async t => {
  const { open, save } = await structureFixture(t);
  const edit = open('编辑功能：Import');
  assert.deepEqual(await save(edit, { 功能名称: 'Rename' }, { modules: [billing] }), ['PATCH', '/api/features/F', { title: 'Rename' }]);
  assert.equal(await save(edit, { 所属模块: 'M2' }, { modules: [orders] }), undefined);
  assert.equal(await save(edit, { 所属模块: 'M3' }), undefined);
  const historical = open('编辑功能：Import', { features: [{ ...importer, module_code: 'M3', module_name: 'Legacy' }] });
  assert.deepEqual(await save(historical, { 功能名称: 'Keep' }), ['PATCH', '/api/features/F', { title: 'Keep' }]);
  assert.deepEqual(await save(historical, { 所属模块: 'M2' }), ['PATCH', '/api/features/F', { module_code: 'M2' }]);
  const legacy = open('编辑功能：Import', { features: [{ ...importer, module_code: null }], modules: [{ ...orders, code: 'Orders' }] });
  assert.deepEqual(await save(legacy, { 所属模块: '' }), ['PATCH', '/api/features/F', { module_code: null }]);
  const create = open('新增功能', { select: '筛选模块：Legacy' });
  assert.match(create.html, /<option value="" selected="">暂不归属/);
  assert.equal(await save(create, { 功能名称: 'New', 所属模块: 'M3' }), undefined);
  const other = { ...importer, module_code: 'M2', code: 'OTHER', title: 'Other module only' };
  const filtered = open(null, { select: '筛选模块：Orders', features: [importer, other], modules: [orders, { ...billing, name: orders.name }] });
  assert.doesNotMatch(filtered.html, /Other module only/);
});
