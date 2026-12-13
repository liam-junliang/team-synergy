import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;

before(async () => {
  vite = await createSsrServer();
});

after(async () => {
  await vite?.close();
});

test('缺陷工作台默认展示可按键打开的表格，旧记录和修复操作保留在详情中', async () => {
  const { DefectsWorkbench, DefectDetail } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const projectCode = 'PROJECT-A';
  const client = new QueryClient();
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active' });
  client.setQueryData(['defects', projectCode], [{
    code: 'DEFECT-1',
    feature_code: 'FEATURE-1',
    title: '登录后项目看板空白',
    severity: 'high',
    status: 'fixing',
    reported_by: 'USER-1',
    description: '复现步骤：登录后进入项目。\n实际结果：页面空白。\n预期结果：显示任务看板。',
    found_in: 'v0.3.1 · Chrome',
    related_requirement_code: 'REQ-1',
    reported_at: '2026-08-17T08:00:00.000Z',
    fix_tasks: [{ task_code: 'TASK-1', title: '修复项目看板初始化', status: 'verified', assignee_principal_code: 'USER-2', created_at: '2026-08-17T08:30:00.000Z' }],
  }]);
  client.setQueryData(['features', projectCode], [{ code: 'FEATURE-1', project_code: projectCode, title: '任务看板', goal: null, status: 'active', module_code: null, module_name: null, milestone_code: null, milestone_name: null, start_at: null, end_at: null }]);
  client.setQueryData(['requirements', projectCode], [{ code: 'REQ-1', feature_code: 'FEATURE-1', module_code: null, module_name: null, document_code: null, title: '登录后查看任务', current_revision: 1, owner_code: 'USER-1', status: 'confirmed', summary: '', body: '', acceptance_criteria: [], open_questions: [], keywords: [], task_count: 1 }]);
  client.setQueryData(['members', projectCode], [{ code: 'USER-1', role: 'owner', display_name: 'Liam' }, { code: 'USER-2', role: 'member', display_name: '王构建' }]);
  const [original] = client.getQueryData(['defects', projectCode]);
  client.setQueryData(['defects', projectCode], [original, {
    ...original, code: 'DEFECT-2', title: '紧急问题且有三项证据', severity: 'critical',
    evidence: [{ kind: 'text', text: 'error' }, { kind: 'link', url: 'https://example.test/log' }, { kind: 'file', file_name: 'trace.log' }],
  }, { ...original, code: 'DEFECT-CLOSED', title: '已关闭的旧问题', status: 'closed' }]);

  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DefectsWorkbench, { projectCode })));

  assert.match(html, /<table[^>]*><caption[^>]*>缺陷列表/);
  assert.match(html, /<th scope="row"[^>]*><div[^>]*><button[^>]*aria-haspopup="dialog"/);
  assert.match(html, /证据 0/);
  assert.match(html, /证据 3/);
  assert.ok(html.indexOf('紧急问题且有三项证据') < html.indexOf('登录后项目看板空白'));
  assert.match(html, /<option value="all" selected="">全部<\/option>/);
  assert.match(html, /已关闭的旧问题/);
  assert.match(html, /aria-sort="descending"/);
  assert.doesNotMatch(html, /role="dialog"|原始问题描述|进入回归验证/);
  assert.match(html, /搜索标题、描述或版本/);
  assert.match(html, /登录后项目看板空白/);
  const detail = renderToStaticMarkup(createElement(DefectDetail, {
    defect: client.getQueryData(['defects', projectCode])[0], projectCode, canWrite: true, canManage: true,
    memberMap: new Map([['USER-2', '王构建']]), requirementName: '登录后查看任务', reporterName: 'Liam',
  }));
  for (const value of ['复现步骤：登录后进入项目', '原始问题描述', '修复项目看板初始化', '王构建', '打开任务看板', '进入回归验证', '修复任务已完成验证']) assert.ok(detail.includes(value));
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'viewer', status: 'active' });
  const viewer = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DefectsWorkbench, { projectCode })));
  assert.doesNotMatch(viewer, />报告缺陷<|>进入回归验证<|>创建修复任务</);
  assert.match(viewer, /登录后项目看板空白/);
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  const filters = ['all', 'active', 'closed', 'all'];
  const expected = [3, 2, 1, 3];
  let stage = 0;
  function FilterProbe() {
    const tree = DefectsWorkbench({ projectCode });
    const nodes = elements(tree);
    const select = nodes.find(node => node.type === 'select' && node.props['aria-label'] === '状态筛选');
    assert.equal(select.props.value, filters[stage]);
    assert.equal(nodes.filter(node => node.type === 'button' && node.props['aria-haspopup'] === 'dialog').length, expected[stage]);
    if (stage < filters.length - 1) select.props.onChange({ target: { value: filters[++stage] } });
    return tree;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(FilterProbe)));
  assert.equal(stage, 3);
  client.clear();
});

test('缺陷 API 将 defect_code 写入修复任务并按公开编码流转', async () => {
  const { createDefect, createTask, transitionDefect } = await vite.ssrLoadModule('/src/api.ts');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const data = String(path) === '/api/defects'
      ? { defect_code: 'DEFECT-1', status: 'reported' }
      : String(path) === '/api/tasks'
        ? { task_code: 'TASK-1', status: 'draft', base_snapshot: 0 }
        : { defect_code: 'DEFECT-1', status: init.body && JSON.parse(init.body).to };
    return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const report = { feature_code: 'FEATURE-1', title: '空白页', severity: 'high', action_steps: '打开项目', expected_result: '看到看板', actual_result: '页面空白', evidence: [{ kind: 'text', text: '初始化超时' }] };
    await createDefect(report);
    await createTask({ feature_code: 'FEATURE-1', defect_code: 'DEFECT-1', title: '修复空白页', brief: '完整上下文', profile: 'builder', source: 'defect-fix', acceptance: [{ id: 'AC-1', text: '回归通过' }] });
    await transitionDefect('DEFECT-1', { to: 'fixing', fix_task_code: 'TASK-1' });

    assert.deepEqual(calls.map((call) => [call.method, call.path]), [['POST', '/api/defects'], ['POST', '/api/tasks'], ['POST', '/api/defects/DEFECT-1/transition']]);
    assert.deepEqual(calls[0].body, report);
    assert.equal(calls[1].body.defect_code, 'DEFECT-1');
    assert.equal(calls[1].body.source, 'defect-fix');
    assert.equal(calls[2].body.fix_task_code, 'TASK-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('缺陷证据保留日志、链接和实际文件字节，拒绝空、无效及超限输入', async () => {
  const { prepareDefectEvidence } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const bytes = new Uint8Array([0, 5, 255, 128, 42]);
  const file = new File([bytes], 'capture.webm', { type: 'video/webm' });
  const draft = { text: '  ERROR\n    at submit\n', urls: ['https://example.test/t/3'], files: [file] };
  assert.deepEqual(await prepareDefectEvidence(draft), [
    { kind: 'text', text: draft.text }, { kind: 'link', url: draft.urls[0] },
    { kind: 'file', file_name: file.name, mime_type: file.type, content_base64: Buffer.from(bytes).toString('base64') },
  ]);
  await assert.rejects(prepareDefectEvidence({ text: '  ', urls: [], files: [] }), /至少一项/);
  await assert.rejects(prepareDefectEvidence({ ...draft, urls: ['file:///tmp/log'] }), /HTTP\(S\)/);
  await assert.rejects(prepareDefectEvidence({ ...draft, files: [new File([], 'empty.txt')] }), /有内容/);
  await assert.rejects(prepareDefectEvidence({ ...draft, files: [new File([new Uint8Array(6 * 1024 * 1024)], 'full.bin'), file] }), /6 MiB/);
  await assert.rejects(prepareDefectEvidence({ ...draft, urls: Array(19).fill('https://example.test') }), /20 项/);
});

test('报告、分诊和状态提示准确展示中英文管理角色，Admin 可分诊且 Viewer 只读', async () => {
  const { DefectsWorkbench, DefectDetail } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { canProject } = await vite.ssrLoadModule('/src/projectManagement.ts');
  const { ReportDefectDialog } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  const code = 'PROJECT-ROLES';
  const feature = { code: 'FEATURE-R', title: '导出' };
  client.setQueryData(['features', code], [feature]);
  client.setQueryData(['defects', code], [{ code: 'DEFECT-R', title: '导出异常', feature_code: feature.code, severity: 'medium', status: 'reported', fix_tasks: [], description: '旧报告' }]);
  client.setQueryData(['requirements', code], []);
  client.setQueryData(['members', code], []);
  const render = (child) => renderToStaticMarkup(createElement(QueryClientProvider, { client }, child));
  function workbench(role) {
    const project = { code, role, status: 'active' };
    client.setQueryData(['project', code], project);
    return render(createElement(DefectsWorkbench, { projectCode: code })) + render(createElement(DefectDetail, {
      defect: client.getQueryData(['defects', code])[0], projectCode: code, memberMap: new Map(), reporterName: 'QA',
      canWrite: canProject(project, 'write'), canManage: canProject(project, 'manage'),
    }));
  }
  try {
    for (const [locale, roles] of [['zh-CN', /项目负责人或管理员/], ['en-US', /project Owner or a project Admin/]]) {
      setLocale(locale, false);
      const dialog = render(createElement(ReportDefectDialog, { features: [feature], requirements: [], onClose() {}, onSubmit() {} }));
      assert.match(dialog, roles);
      const triage = t('确认问题并创建修复任务');
      const admin = workbench('admin');
      assert.ok(admin.includes(triage));
      assert.ok(admin.includes(t('标记为无需处理')));
      const viewer = workbench('viewer');
      assert.match(viewer, roles);
      assert.ok(viewer.includes('旧报告'));
      for (const action of [triage, t('标记为无需处理'), t('提交缺陷')]) assert.ok(!viewer.includes(action));
    }
  } finally {
    setLocale('zh-CN', false);
    client.clear();
  }
});

test('结构化报告在详情和修复任务中显示相同事实，附件按证据原序号下载', async (context) => {
  const { listDefects, getDefectEvidenceFile } = await vite.ssrLoadModule('/src/api.ts');
  const { DefectReportDetails, defectRepairContext } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const raw = {
    defect_code: 'D1', title: '导出异常', action_steps: '打开报表并导出', expected_result: '收到 CSV',
    actual_result: '下载中断', evidence: [{ kind: 'text', text: 'EPIPE at byte 42' },
      { kind: 'link', url: 'http:example.test/log' }, { kind: 'file', file_name: 'record.webm', mime_type: 'video/webm', size_bytes: 3, sha256: 'abcd' }],
  };
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/file')) return new Response(new Uint8Array([1, 9, 255]));
    return Response.json({ ok: true, data: [raw, { defect_code: 'OLD', description: '旧报告正文' }] });
  });
  const [defect, legacy] = await listDefects('', 'PROJECT-1');
  const client = new QueryClient();
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DefectReportDetails, { defect })));
  assert.match(html, /href="http:\/\/example\.test\/log"[^>]*>http:example\.test\/log<\/a>/);
  for (const content of [raw.action_steps, raw.expected_result, raw.actual_result, raw.evidence[0].text, raw.evidence[1].url, raw.evidence[2].file_name]) {
    assert.ok(html.includes(content));
    assert.ok(defectRepairContext(defect).includes(content));
  }
  assert.match(defectRepairContext(defect), /GET \/defects\/D1\/evidence\/2\/file/);
  assert.deepEqual(legacy.evidence, []);
  assert.equal(legacy.action_steps, null);
  assert.equal(defectRepairContext(legacy), '旧报告正文');
  const partial = defectRepairContext({ ...legacy, evidence: raw.evidence });
  for (const content of ['旧报告正文', 'EPIPE at byte 42', 'http:example.test/log', 'record.webm', '/defects/OLD/evidence/2/file']) assert.ok(partial.includes(content));
  assert.deepEqual(new Uint8Array(await (await getDefectEvidenceFile('D1', 2)).arrayBuffer()), new Uint8Array([1, 9, 255]));
  assert.equal(calls.at(-1).path, '/api/defects/D1/evidence/2/file');
  assert.equal(calls.at(-1).init.credentials, 'same-origin');
  client.clear();
});

const defect = {
  code: 'D', feature_code: 'F', title: 'Export', status: 'reported', severity: 'medium', description: 'Steps',
  related_requirement_code: 'REQ', fix_tasks: [],
};
const task = { task_code: 'TASK-1', title: 'Repair export', status: 'draft', created_at: '2026-08-17T08:00:00.000Z' };

function repairApi(context, { lostAt, initial = defect } = {}) {
  let current = { ...initial };
  const writes = [];
  context.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    if (path === '/api/defects?feature_code=F&project_code=PROJECT') return Response.json({ ok: true, data: [current] });
    const input = JSON.parse(init.body);
    writes.push(input);
    const stage = input.to ?? 'create';
    if (stage === 'create') {
      assert.equal(path, '/api/tasks');
      if (lostAt === 'before-create') {
        lostAt = undefined;
        throw new TypeError('response lost');
      }
      current = { ...current, fix_tasks: [task] };
    } else {
      assert.equal(path, '/api/defects/D/transition');
      if (stage === 'fixing' && lostAt === 'before-link') {
        lostAt = undefined;
        throw new TypeError('response lost');
      }
      current = { ...current, status: input.to };
    }
    if (lostAt === stage) {
      lostAt = undefined;
      throw new TypeError('response lost');
    }
    return Response.json({ ok: true, data: stage === 'create' ? task : { defect_code: current.code, status: current.status } });
  });
  return { writes, current: () => current };
}

function dialogDrafts(RepairTaskDialog) {
  const drafts = [];
  function FormProbe() {
    const tree = RepairTaskDialog({ defect, onSubmit: draft => drafts.push(draft), pending: false, onClose() {} });
    tree.props.children.props.onSubmit({ preventDefault() {} });
    tree.props.children.props.onSubmit({ preventDefault() {} });
    return null;
  }
  renderToStaticMarkup(createElement(FormProbe));
  assert.match(drafts[0].idempotency_key, /^draft-[A-Z0-9]{20}$/);
  assert.equal(drafts[0].defect_code, 'D');
  assert.equal(drafts[0].requirement_code, 'REQ');
  assert.deepEqual(drafts[0], drafts[1]);
  return drafts;
}

for (const lostAt of ['triaged', 'before-create', 'create', 'before-link', 'fixing']) {
  test('中断后按最新缺陷继续，不重复分诊或新建任务 ' + lostAt, async context => {
    const { startDefectRepair, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
    const [first, retry] = dialogDrafts(RepairTaskDialog);
    assert.notEqual(first.idempotency_key, dialogDrafts(RepairTaskDialog)[0].idempotency_key);
    const { writes, current } = repairApi(context, { lostAt });
    const created = [];
    const submit = input => startDefectRepair('PROJECT', defect, input, code => created.push(code));
    await assert.rejects(submit(first));
    if (['create', 'before-link', 'fixing'].includes(lostAt)) {
      assert.deepEqual(created, lostAt === 'create' ? [] : [task.task_code]);
      await assert.rejects(submit(retry), /缺陷或修复任务已变化/);
      if (current().status === 'triaged') await submit(task.task_code);
    } else {
      assert.equal(await submit(retry), task.task_code);
    }
    assert.equal(current().status, 'fixing');
    assert.equal(writes.filter(item => item.to === 'triaged').length, 1);
    const creations = writes.filter(item => !item.to);
    assert.equal(creations.length, lostAt === 'before-create' ? 2 : 1);
    for (const creation of creations) assert.deepEqual(creation, first);
    assert.deepEqual(writes.at(-1), { to: 'fixing', fix_task_code: task.task_code });
  });
}

test('修复流程拒绝已结束或转移的缺陷，不关联陌生、失效的任务', async context => {
  const { startDefectRepair, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const [draft] = dialogDrafts(RepairTaskDialog);
  for (const [change, input] of [[{ status: 'closed' }, draft], [{ feature_code: 'OTHER' }, draft],
    [{ related_requirement_code: 'NEW' }, draft], [{ status: 'triaged' }, 'TASK-1'],
    [{ fix_tasks: [{ ...task, status: 'cancelled' }] }, 'TASK-1'], [{ fix_tasks: [task] }, 'TASK-2']]) {
    const { writes } = repairApi(context, { initial: { ...defect, ...change } });
    await assert.rejects(startDefectRepair('PROJECT', defect, input, () => {}), /缺陷或修复任务已变化/);
    assert.deepEqual(writes, []);
  }
});

test('从缺陷详情按权限接续修复，能直接打开每个任务，已取消的任务不会阻止重新安排', async () => {
  const { DefectDetail } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const render = (status, role, tasks = [task]) => renderToStaticMarkup(createElement(DefectDetail, {
    defect: { ...defect, status, fix_tasks: tasks }, projectCode: 'PROJECT', reporterName: 'Tester', memberMap: new Map(),
    canWrite: role !== 'viewer', canManage: role === 'owner',
  }));
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const begin = t('关联已有任务并开始修复');
      const confirm = t('确认问题并继续修复');
      const add = t('创建修复任务');
      const pair = render('triaged', 'member', [task, { ...task, task_code: 'TASK-2' }]);
      for (const code of ['TASK-1', 'TASK-2']) assert.ok(pair.includes('href="/projects/PROJECT/board?task=' + code + '"'));
      assert.equal(pair.split(begin).length, 3);
      assert.ok(!pair.includes(t('等待项目负责人或管理员处理。')));
      assert.ok(!pair.includes(t('此阶段由项目负责人或管理员处理。你可以查看修复进展。')));
      assert.ok(!render('triaged', 'viewer').includes(begin));
      assert.ok(!render('reported', 'member').includes(confirm));
      assert.ok(render('reported', 'owner').includes(confirm));
      assert.ok(!render('triaged', 'owner').includes(add));
      const cancelled = render('triaged', 'owner', [{ ...task, status: 'cancelled' }]);
      assert.ok(cancelled.includes(add));
      assert.ok(!cancelled.includes(begin));
      if (locale === 'en-US') assert.doesNotMatch(pair + cancelled, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); }
});

test('关闭已有修改的修复与报告表单时可保留草稿，未修改则直接返回', async () => {
  const { RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { ReportDefectDialog } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const previousWindow = globalThis.window;
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  try {
    for (const component of [ReportDefectDialog, RepairTaskDialog]) {
      let stage = 0;
      let calls = 0;
      let closed = 0;
      globalThis.window = { confirm: () => ++calls === 2 };
      function Probe() {
        const tree = component({ defect, features: [{ code: 'F', title: 'Export' }], requirements: [],
          pending: false, onClose: () => closed++, onSubmit() {} });
        if (stage++ === 0) {
          tree.props.onClose();
          assert.equal(closed, 1);
          assert.equal(calls, 0);
          const title = elements(tree.props.children).find(node => node.type === 'input' && node.props.autoFocus);
          title.props.onChange({ target: { value: 'Changed' } });
        } else {
          tree.props.onClose();
          assert.equal(closed, 1);
          tree.props.onClose();
          assert.equal(closed, 2);
          assert.equal(calls, 2);
        }
        return null;
      }
      renderToStaticMarkup(createElement(Probe));
      assert.equal(stage, 2);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('修复中仅在无任务或全部已取消时允许管理员补建任务，省略重复状态流转', async context => {
  const { DefectDetail, RepairTaskDialog, startDefectRepair } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const [draft] = dialogDrafts(RepairTaskDialog);
  for (const status of [null, 'cancelled', 'draft', 'closed', 'verified']) {
    const current = { ...defect, status: 'fixing', fix_tasks: status ? [{ ...task, task_code: 'OLD', status }] : [] };
    const { writes } = repairApi(context, { initial: current });
    const create = !status || status === 'cancelled';
    for (const role of ['owner', 'member', 'viewer']) {
      const html = renderToStaticMarkup(createElement(DefectDetail, {
        defect: current, projectCode: 'PROJECT', reporterName: 'Tester', memberMap: new Map(),
        canWrite: role !== 'viewer', canManage: role === 'owner',
      }));
      assert.equal(html.includes('补建修复任务'), create && role === 'owner');
      if (create) assert.doesNotMatch(html, /进入回归验证<\/button>/);
      if (role === 'owner' && ['verified', 'closed'].includes(status)) assert.match(html, /进入回归验证<\/button>/);
    }
    const run = startDefectRepair('PROJECT', current, draft, () => {});
    if (create) assert.equal(await run, task.task_code);
    else await assert.rejects(run, /缺陷或修复任务已变化/);
    assert.deepEqual(writes, create ? [draft] : []);
  }
});

test('无可用功能时给出角色合适的下一步，多个功能不默认选错，历史缺陷保留已归档功能名称', async () => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { ReportDefectDialog } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  const features = [{ code: 'F', project_code: 'PROJECT', status: 'active', title: 'Search' },
    { code: 'F-2', project_code: 'PROJECT', status: 'active', title: 'Exports' }];
  client.setQueryData(['defects', 'PROJECT'], [defect]);
  client.setQueryData(['features', 'PROJECT'], [{ ...features[0], status: 'archived' }, { ...features[1], project_code: 'OTHER' }]);
  client.setQueryData(['members', 'PROJECT'], []);
  client.setQueryData(['requirements', 'PROJECT'], []);
  const render = role => {
    client.setQueryData(['project', 'PROJECT'], { code: 'PROJECT', role, status: 'active' });
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DefectsWorkbench, { projectCode: 'PROJECT' })));
  };
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const manager = render('admin');
      assert.match(manager, /href="\/projects\/PROJECT\/overview\?tab=structure"/);
      assert.match(manager, /title="Search"/);
      assert.ok(render('member').includes(t('请联系项目负责人或管理员先添加功能，再提交缺陷。')));
      assert.doesNotMatch(render('viewer'), /tab=structure|提交缺陷|Report defect/);
      const report = renderToStaticMarkup(createElement(ReportDefectDialog, { features, requirements: [] }));
      assert.match(report, /<option value="" selected=""/);
      assert.match(report, /form="defect-report-form" disabled/);
      if (locale === 'en-US') assert.doesNotMatch(manager + report, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('修复表单内容已过期时停止提交，任务参数与缺陷必须一致', async context => {
  const { startDefectRepair, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const [draft] = dialogDrafts(RepairTaskDialog);
  const { writes } = repairApi(context);
  for (const mismatch of [{ defect_code: 'OTHER' }, { feature_code: 'OTHER' }, { requirement_code: 'OTHER' }, { source: 'ad-hoc' }]) {
    await assert.rejects(startDefectRepair('PROJECT', defect, { ...draft, ...mismatch }, () => {}), /缺陷或修复任务已变化/);
  }
  assert.deepEqual(writes, []);
  for (const props of [{ changed: true }, { pending: true }, { retry() {} }]) {
    function Probe() {
      const tree = RepairTaskDialog({ defect, onSubmit: () => assert.fail('blocked form submitted'), ...props });
      tree.props.children.props.onSubmit({ preventDefault() {} });
      return tree;
    }
    const html = renderToStaticMarkup(createElement(Probe));
    assert.match(html, /<fieldset disabled=""/);
  }
});

test('打开报告或修复表单时失去权限立即收起，即使恢复权限也不重开旧表单', async () => {
  const { DefectsWorkbench, DefectDetail, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { ReportDefectDialog } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  for (const form of [ReportDefectDialog, RepairTaskDialog]) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const permission = role => client.setQueryData(['project', 'PROJECT'], { code: 'PROJECT', role, status: 'active' });
    permission('owner');
    client.setQueryData(['defects', 'PROJECT'], [defect]);
    client.setQueryData(['members', 'PROJECT'], []);
    client.setQueryData(['features', 'PROJECT'], [{ code: 'F', title: 'Export' }]);
    client.setQueryData(['requirements', 'PROJECT'], []);
    let phase = 0;
    function Probe() {
      const [, rerender] = useState(0);
      const [selectedCode, onSelect] = useState();
      const tree = DefectsWorkbench({ projectCode: 'PROJECT', selectedCode, onSelect });
      const nodes = elements(tree);
      const dialog = nodes.find(node => node.type === form);
      if (phase === 0) {
        if (form === ReportDefectDialog) {
          phase = 2;
          nodes.find(node => node.type === 'button' && node.props.children === '提交缺陷').props.onClick();
        } else {
          phase = 1;
          nodes.find(node => node.type === 'tr' && node.props.onClick).props.onClick({ currentTarget: { querySelector() {} } });
        }
      } else if (phase === 1) {
        phase = 2;
        nodes.find(node => node.type === DefectDetail).props.onCreateRepair();
      } else if (phase === 2) {
        assert.ok(dialog);
        permission('viewer');
        rerender(++phase);
      } else if (phase === 3) {
        assert.equal(Boolean(dialog), false, 'viewer should not see the form');
        permission('owner');
        rerender(++phase);
      } else {
        assert.equal(Boolean(dialog), false, 'do not reopen a stale form after a role change');
      }
      return null;
    }
    try {
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      assert.equal(phase, 4);
    } finally { client.clear(); }
  }
});

test('首次进入缺陷页只展示当前角色可完成的下一步，不展示空统计或筛选', async () => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(['defects', 'PROJECT'], []);
  client.setQueryData(['members', 'PROJECT'], [{ code: 'M', display_name: 'Avery', role: 'owner' }]);
  const render = (role, feature = false, status = 'active') => {
    client.setQueryData(['project', 'PROJECT'], { code: 'PROJECT', name: 'Star', role, status });
    client.setQueryData(['features', 'PROJECT'], feature ? [{ code: 'F', title: 'Export', status: 'active' }] : []);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DefectsWorkbench, { projectCode: 'PROJECT' })));
  };
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const owner = render('owner');
      assert.ok(owner.includes(t('项目中还没有缺陷')));
      assert.match(owner, /href="\/projects\/PROJECT\/overview\?tab=structure"/);
      assert.ok(owner.includes('>' + t('添加功能并继续') + '</button>'));
      const member = render('member');
      assert.ok(member.includes(t('缺陷需要关联一个功能')));
      assert.match(member, /Avery/);
      assert.match(member, /Star/);
      assert.ok(member.includes(t('复制请求')) && member.includes(t('刷新功能列表')));
      const writer = render('member', true);
      assert.equal(writer.split('>' + t('提交缺陷') + '</button>').length, 2);
      const readOnly = render('viewer') + render('owner', true, 'archived');
      assert.ok(readOnly.includes(t('项目中还没有缺陷')));
      assert.doesNotMatch(readOnly, /<button|tab=structure/);
      const page = owner + member + writer + readOnly;
      assert.doesNotMatch(page, /<table|<select|<input|当前筛选下没有缺陷|本项目已关闭/);
      if (locale === 'en-US') assert.doesNotMatch(page, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});


test('缺陷搜索无匹配可一次清除关键词、状态和严重度，保留已有记录', async () => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient();
  client.setQueryData(['project', 'PROJECT'], { code: 'PROJECT', role: 'member', status: 'active' });
  client.setQueryData(['features', 'PROJECT'], [{ code: 'F', title: 'Export' }]);
  client.setQueryData(['defects', 'PROJECT'], [defect]);
  client.setQueryData(['members', 'PROJECT'], []);
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  let phase;
  function Probe() {
    const tree = DefectsWorkbench({ projectCode: 'PROJECT' });
    const nodes = elements(tree);
    const filters = nodes.filter(node => node.type === 'select' || node.type === 'input');
    const clear = nodes.find(node => node.type === 'button' && node.props.children === t('清除筛选并查看全部'));
    if (phase === 0) {
      assert.equal(filters.length, 3);
      filters.forEach((filter, index) => filter.props.onChange({ target: { value: ['zzz', 'closed', 'high'][index] } }));
      phase++;
    } else if (phase === 1) {
      assert.ok(nodes.some(node => node.props.role === 'status'));
      assert.ok(clear);
      assert.ok(!nodes.some(node => node.type === 'tr' && node.props.onClick));
      clear.props.onClick();
      phase++;
    } else {
      assert.equal(clear, undefined);
      assert.deepEqual(filters.map(node => node.props.value), ['', 'all', '']);
      assert.ok(nodes.some(node => node.type === 'tr' && node.props.onClick));
      phase++;
    }
    return null;
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      phase = 0;
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      assert.equal(phase, 3);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('工作台区分等待和请求出错，保留具体权限说明并支持重试', async () => {
  const { WorkbenchError, WorkbenchLoading, ErrorMessage } = await vite.ssrLoadModule('/src/WorkspaceFeedback.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      assert.match(renderToStaticMarkup(createElement(WorkbenchLoading, { label: 'Loading' })), /role="status"/);
      const error = new ApiError('project_forbidden', 'Access denied', 403);
      const denied = renderToStaticMarkup(createElement(WorkbenchError, { error }));
      assert.match(denied, /role="alert"/);
      assert.doesNotMatch(denied, /core-api|<button/);
      assert.doesNotMatch(denied, /project_forbidden|Access denied/);
      assert.match(denied, locale === 'zh-CN' ? /当前账号没有操作权限.*项目权限/ : /You do not have permission/);
      const ownerOnly = new ApiError('defect_forbidden', 'Only admins', 403);
      const specific = renderToStaticMarkup(createElement(WorkbenchError, { error: ownerOnly }));
      assert.ok(specific.includes(ownerOnly.displayMessage));
      assert.doesNotMatch(specific, /defect_forbidden/);
      const offline = renderToStaticMarkup(createElement(WorkbenchError, { error: new Error('Offline'), retry() {} }));
      assert.ok(offline.includes(t('重试')) && offline.includes('Offline'));
      const form = renderToStaticMarkup(createElement(ErrorMessage, { prefix: 'Create', error }));
      assert.match(form, /role="alert"/);
      assert.doesNotMatch(form, /project_forbidden|Access denied/);
      assert.match(form, locale === 'zh-CN' ? /权限/ : /permission/);
      if (locale === 'en-US') assert.doesNotMatch(denied + offline + form, /[\u4e00-\u9fff：]/);
    }
  } finally { setLocale('zh-CN', false); }
});

test('首次添加功能后继续上报，预选刚创建的功能，权限变化不重开表单', async () => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { QuickFeatureDialog } = await vite.ssrLoadModule('/src/FeatureSetup.tsx');
  const { ReportDefectDialog } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const { EmptyHint } = await vite.ssrLoadModule('/src/WorkspaceFeedback.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const permission = role => client.setQueryData(['project', 'PROJECT'], { code: 'PROJECT', name: 'Star', role, status: 'active' });
  const feature = { code: 'NEW', project_code: 'PROJECT', status: 'active', title: 'Export' };
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  client.setQueryData(['defects', 'PROJECT'], []);
  client.setQueryData(['requirements', 'PROJECT'], []);
  let phase = 0;
  function Probe() {
    const [, renderAgain] = useState(0);
    const nodes = elements(DefectsWorkbench({ projectCode: 'PROJECT' }));
    const create = nodes.find(node => node.type === QuickFeatureDialog);
    const report = nodes.find(node => node.type === ReportDefectDialog);
    if (phase === 0) {
      const hint = nodes.find(node => node.type === EmptyHint);
      phase++;
      elements(hint.props.action).find(node => node.type === 'button').props.onClick();
    } else if (phase === 1) {
      assert.equal(create.props.purpose, 'defect');
      assert.ok(!report);
      phase++;
      client.setQueryData(['features', 'PROJECT'], [{ ...feature, code: 'OTHER', title: 'Search' }, feature]);
      create.props.onCreated(feature);
    } else if (phase === 2) {
      assert.ok(!create);
      assert.equal(report.props.initialFeatureCode, 'NEW');
      permission('viewer');
      renderAgain(++phase);
    } else if (phase === 3) {
      assert.ok(!create && !report);
      permission('owner');
      renderAgain(++phase);
    } else {
      assert.ok(!create && !report);
    }
    return null;
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      phase = 0;
      permission('owner');
      client.setQueryData(['features', 'PROJECT'], []);
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      assert.equal(phase, 4);
      const dialog = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(QuickFeatureDialog, {
        project: { code: 'PROJECT', name: 'Star' }, purpose: 'defect', onClose() {}, onCreated() {},
      })));
      assert.ok(dialog.includes(t('创建功能并继续')));
      assert.match(dialog, /Star/);
      assert.match(dialog, /<button[^>]*type="submit"[^>]*disabled/);
      const report = renderToStaticMarkup(createElement(ReportDefectDialog, {
        features: client.getQueryData(['features', 'PROJECT']), requirements: [], initialFeatureCode: 'NEW',
      }));
      assert.match(report, /value="NEW" selected=""/);
      if (locale === 'en-US') assert.doesNotMatch(dialog + report, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('缺陷直达只打开目标记录，无匹配或链接错误时说明原因，空报告不引向空任务看板', async () => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(['project', 'P'], { code: 'P', name: 'Star', role: 'owner', status: 'active' });
  client.setQueryData(['features', 'P'], [{ code: 'F', title: 'Star' }]);
  client.setQueryData(['defects', 'P'], [{ ...defect, code: 'D1', title: 'First', description: 'First report' },
    { ...defect, code: 'D2', title: 'Second', description: 'Actual details', reported_by: 'QA' }]);
  client.setQueryData(['requirements', 'P'], []);
  client.setQueryData(['members', 'P'], []);
  const show = selectedCode => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(DefectsWorkbench, { projectCode: 'P', selectedCode })));
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const page = show('D2');
      assert.match(page, /role="dialog"/);
      assert.match(page, /Actual details/);
      assert.doesNotMatch(page, /First report|href="\/projects\/P\/board"/);
      assert.ok(page.includes(t('确认问题并创建修复任务')));
      assert.ok(page.includes(t('严重度：{severity}', { severity: t('中') })));
      const missing = show('D3');
      assert.match(missing, /role="alert"/);
      assert.ok(missing.includes(t('在当前项目中找不到这条缺陷。')));
      assert.ok(show(null).includes(t('缺陷链接无效。')));
      assert.doesNotMatch(missing + show(null) + show(undefined), /role="dialog"/);
      if (locale === 'en-US') assert.doesNotMatch(page + missing + show(null), /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('修复前重查轮次，明确传入首轮或重开编码，旧客户端和旧接口保持兼容', async context => {
  const { startDefectRepair, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const [draft] = dialogDrafts(RepairTaskDialog);
  for (const code of [undefined, null, 'ROUND-A']) {
    const current = { ...defect, round_code: code, status: code ? 'triaged' : 'reported' };
    const { writes } = repairApi(context, { initial: current });
    await startDefectRepair('PROJECT', current, draft, () => {});
    const check = code === undefined ? {} : { expected_round_code: code };
    assert.deepEqual(writes, [
      ...(code ? [] : [{ to: 'triaged', ...check }]), { ...draft, ...check }, { to: 'fixing', fix_task_code: task.task_code, ...check },
    ]);
  }
  const current = { ...defect, round_code: 'ROUND-B', status: 'triaged', fix_tasks: [{ ...task, current_round: false }] };
  const { writes } = repairApi(context, { initial: current });
  for (const round_code of [null, 'ROUND-A']) {
    await assert.rejects(startDefectRepair('PROJECT', { ...current, round_code }, draft, () => {}), /缺陷或修复任务已变化/);
  }
  await assert.rejects(startDefectRepair('PROJECT', current, task.task_code, () => {}), /缺陷或修复任务已变化/);
  assert.deepEqual(writes, []);
});

test('历史修复可追溯，不能挡住补建或代替本轮验收，错误说明提供下一步', async () => {
  const { DefectDetail } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  function render(status, current, previous = 'closed') {
    const past = { ...task, task_code: 'TASK-OLD', status: previous, current_round: false };
    return renderToStaticMarkup(createElement(DefectDetail, {
      defect: { ...defect, status, round_code: 'ROUND-A', fix_tasks: current ? [{ ...task, status: current, current_round: true }, past] : [past] },
      projectCode: 'PROJECT', reporterName: 'Tester', memberMap: new Map(), canWrite: true, canManage: true,
    }));
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      setLocale(locale, false);
      const ongoing = render('fixing', 'draft');
      assert.ok(ongoing.includes(t('本轮修复')) && ongoing.includes(t('历史修复')));
      assert.ok(ongoing.includes('href="/projects/PROJECT/board?task=TASK-OLD"'));
      const button = html => html.match(/<button[^>]*>[^<]*<\/button>/g).find(item => item.includes(t('进入回归验证')));
      assert.match(button(ongoing), /disabled/);
      assert.doesNotMatch(button(render('fixing', 'verified')), /disabled/);
      assert.ok(render('fixing', 'cancelled').includes(t('补建修复任务')));
      const reopened = render('triaged', null, 'draft');
      assert.ok(reopened.includes(t('创建修复任务')));
      assert.ok(!reopened.includes(t('关联已有任务并开始修复')));
      const errors = ['fix_task_required', 'defect_forbidden', 'fix_task_not_completed', 'defect_transition_invalid']
        .map(code => new ApiError(code, '原始错误', 409).message).join(' ');
      assert.doesNotMatch(errors, /原始错误/);
      if (locale === 'en-US') assert.doesNotMatch(ongoing + reopened + errors, /[\u4e00-\u9fff]/);
    }
  } finally { setLocale('zh-CN', false); }
});

test('补建修复任务本身也携带轮次，等待写入时的跨轮变化由服务端拦截', async context => {
  const { startDefectRepair, RepairTaskDialog } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const [draft] = dialogDrafts(RepairTaskDialog);
  for (const round_code of [null, 'ROUND-A']) {
    const current = { ...defect, status: 'fixing', round_code, fix_tasks: [{ ...task, status: 'closed', current_round: false }] };
    const { writes } = repairApi(context, { initial: current });
    await startDefectRepair('PROJECT', current, draft, () => {});
    assert.deepEqual(writes, [{ ...draft, expected_round_code: round_code }]);
  }
});

test('缺陷详情按项目与缺陷读取真实失败结果，忽略描述中的编号，列表不预取', async t => {
  const { DefectsWorkbench } = await vite.ssrLoadModule('/src/DefectsWorkbench.tsx');
  const { getDefectTestResults } = await vite.ssrLoadModule('/src/api.ts');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  const key = ['defects', 'P', 'test-results', 'D'];
  const row = { execution_code: 'E', result_code: 'ER', case_code: 'C', case_revision: 2,
    execution_title: '跨日去重', tested_version: 'RC1', created_at: '2026-12-13T00:00:00.000Z' };
  const result = { project_code: 'P', defect_code: 'D', items: [row], has_more: true };
  client.setQueryData(['project', 'P'], { code: 'P', role: 'viewer', status: 'active' });
  client.setQueryData(['defects', 'P'], [{ code: 'D', feature_code: 'F', title: '重复发送', severity: 'high',
    status: 'reported', reported_by: 'U', description: '测试执行：FAKE', found_in: 'RC1', fix_tasks: [] }]);
  client.setQueryData(['features', 'P'], [{ code: 'F', project_code: 'P', title: '提醒', status: 'active' }]);
  client.setQueryData(['requirements', 'P'], []);
  client.setQueryData(['members', 'P'], []);
  const view = selectedCode => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(DefectsWorkbench, { projectCode: 'P', selectedCode, onSelect() {} })));
  assert.doesNotMatch(view(), /关联的测试结果/);
  assert.equal(client.getQueryState(key), undefined);
  client.setQueryData(key, result);
  const html = view('D');
  assert.match(html, /关联的测试结果/);
  assert.match(html.replace(/<[^>]+>/g, ''), /跨日去重\s+用例 r2/);
  assert.match(html, /RC1/);
  assert.match(html, /r2/);
  assert.match(html, /最近 10 条/);
  assert.match(html, /href="\/projects\/P\/testing\?tab=executions&amp;item=E&amp;result=ER"/);
  assert.doesNotMatch(html, /item=FAKE|确认问题并创建修复任务/);
  for (const change of [{ project_code: 'Q' }, { defect_code: 'OTHER' }, { items: [] }]) {
    client.setQueryData(key, { ...result, ...change });
    assert.doesNotMatch(view('D'), /跨日去重|item=E|最近 10 条/);
  }
  client.setQueryData(key, result);
  client.getQueryCache().find({ queryKey: key }).setState({ status: 'error', error: new Error('No data') });
  const failed = view('D');
  assert.match(failed, /无法读取关联的测试结果/);
  assert.match(failed, /重试/);
  assert.doesNotMatch(failed, /跨日去重/);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/projects/P%20%2B%2F/defects/D%20%2F/test-results');
    return Response.json({ ok: true, data: result });
  });
  assert.deepEqual(await getDefectTestResults('P +/', 'D /'), result);
});

test('折叠结构化报告的长补充说明，短说明和只有原始描述的旧记录仍直接显示', async () => {
  const { DefectReportDetails } = await vite.ssrLoadModule('/src/DefectReport.tsx');
  const description = '执行时的证据。'.repeat(80) + '最后一条';
  const render = defect => renderToStaticMarkup(createElement(DefectReportDetails, { defect }));
  const header = { action_steps: '重复点发送按钮', expected_result: '发送一次', actual_result: '重复发送', evidence: [] };
  const long = render({ ...header, description });
  assert.match(long, /<details[^>]*><summary[^>]*>查看完整说明<\/summary>/);
  assert.match(long, /最后一条/);
  assert.doesNotMatch(render({ description }), /<details/);
  assert.doesNotMatch(render({ ...header, description: '发生在新建订单后' }), /<details/);
});
