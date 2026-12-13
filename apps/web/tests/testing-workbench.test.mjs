import { before, after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';
import ts from 'typescript';
let vite, api, helpers, assets, cases, executions, workbench, library, routing, switching, i18n, dialog;
before(async () => {
  vite = await createSsrServer();
  [api, helpers, assets, cases, executions, workbench, library, routing, switching, i18n, dialog] = await Promise.all(['api.ts','testing.ts','TestAssets.tsx','TestCases.tsx','TestExecutions.tsx','TestingWorkbench.tsx','ProjectDocumentsWorkbench.tsx','workspaceRouting.ts','projectSwitching.ts','i18n.ts','WorkspaceDialog.tsx'].map(file => vite.ssrLoadModule(`/src/${file}`)));
});
after(async () => vite?.close());
afterEach(() => i18n.setLocale('zh-CN', false));
const meta = { code: 'A', project_code: 'P', current_revision: 2, updated_at: '2026-10-18T00:00:00Z', owner_user_code: 'U', can_edit: true };
const assetContent = { title: '登录测试指南', summary: '登录与退出', purpose: 'guide', storage_kind: 'markdown', content: '# 指南\n\n**执行步骤**', url: null, file: null, git: null, module_code: null, requirement_codes: [], tags: ['登录'] };
const revision = { revision_code: 'R2', revision: 2, change_summary: '补充退出', created_by_user_code: 'U', created_at: '2026-10-18T00:00:00Z' };
const asset = { ...assetContent, ...meta, revisions: [{ ...assetContent, ...revision }, { ...assetContent, ...revision, revision: 1, revision_code: 'R1', title: '旧标题', content: '旧正文' }] };
const caseContent = { title: '登录成功', summary: '标准登录', module_code: null, requirement_codes: ['REQ'], priority: 'high', method: 'manual', suite: '冒烟', tags: ['登录'], preconditions: '账号已启用', steps: [{ action: '输入账号密码', expected: '进入首页' }], notes_markdown: '**检查登录状态**', asset_codes: ['A'] };
const testCase = { ...caseContent, ...meta, code: 'C', revisions: [{ ...caseContent, ...revision }] };
const execution = { code: 'E', project_code: 'P', title: '发布冒烟', tested_version: 'v1', environment: 'Chrome / staging', commit_sha: 'a'.repeat(40), source: 'manual', executor_user_code: 'U', created_at: meta.updated_at, task_code: null, notes_markdown: '', counts: { pass: 0, fail: 1, not_run: 0, blocked: 0, skipped: 0 }, assets: [], results: [{ case_code: 'C', case_revision: 1, result_code: 'ER', result: 'fail', actual_result: '仍在登录页', notes: '', report_urls: ['https://example.test/report'], snapshot: { ...caseContent, ...revision, revision: 1 }, defect_code: null, is_outdated: true }] };
function render(Component, props, entries = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, value] of entries) client.setQueryData(key, value);
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props))); } finally { client.clear(); }
}

const owner = { code: 'P', role: 'owner', status: 'active' };
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const change = (field, value) => field.props.onChange({ target: { value } });

function scenario(t, draw, steps, entries = []) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, retryOnMount: false } } });
  t.after(() => client.clear());
  client.setQueryData(['project', 'P'], owner);
  for (const [key, value] of entries) client.setQueryData(key, value);
  let index = 0;
  function Probe() {
    const [, rerender] = useState(0);
    const tree = draw();
    const elements = nodes(tree);
    const step = steps[index++];
    step?.({
      tree, client, elements,
      find: type => elements.find(node => node.type === type),
      field: label => nodes(elements.find(node => node.props.label === label)?.props.children).find(node => node.props.onChange),
    });
    if (index < steps.length) rerender(index);
    return tree;
  }
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  assert.ok(index >= steps.length);
  return html;
}

function formScenario(t, Editor, props, steps, entries) {
  return scenario(t, () => {
    const editor = Editor({ projectCode: 'P', onClose() {}, onSaved() {}, ...props });
    const wrapper = editor.type(editor.props);
    assert.equal(wrapper.type, dialog.WorkspaceFormDialog);
    return dialog.WorkspaceFormDialog(wrapper.props);
  }, steps, entries);
}

test('case and asset drafts merge a newer revision before the only write, keeping the local summary and ordered arrays', async t => {
  const { DraftChanges } = await vite.ssrLoadModule('/src/DraftChanges.tsx');
  const { mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts');
  const calls = [];
  let latest;
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push([path, JSON.parse(init.body)]);
    return Response.json({ ok: true, data: { ...latest, current_revision: 4 } });
  });
  for (const [Editor, record, path] of [[cases.TestCaseEditor, testCase, '/api/test-cases/C'], [assets.TestAssetEditor, asset, '/api/test-assets/A']]) {
    const props = { initial: record };
    const count = calls.length;
    latest = { ...record, title: 'Latest title', current_revision: 3, tags: ['remote'],
      ...(record === testCase ? { steps: [{ action: 'Second step', expected: 'OK' }] } : { storage_kind: 'url', url: 'https://example.com/' }) };
    formScenario(t, Editor, props, [
      ({ field }) => change(field('摘要'), 'My summary'),
      ({ field }) => change(field('标签（逗号分隔）'), 'mine,local'),
      ({ field }) => { change(field('变更说明'), 'My reason'); props.latest = latest; },
      ({ tree, find }) => {
        assert.equal(nodes(tree.props.footer).find(node => node.props.type === 'submit').props.disabled, true);
        find('form').props.onSubmit({ preventDefault() {} });
        const comparison = find(DraftChanges).props;
        assert.equal(comparison.revision, 3);
        const { base, draft, latest: remote } = comparison;
        assert.deepEqual(mergeDraftFields(base, draft, remote).conflicts, ['tags']);
        comparison.onMerge(mergeDraftFields(base, draft, remote, { tags: 'mine' }).draft);
      },
      ({ field, find }) => {
        assert.equal(find(DraftChanges), undefined);
        assert.equal(field('标题').props.value, latest.title);
        assert.equal(field('摘要').props.value, 'My summary');
        assert.equal(field('变更说明').props.value, 'My reason');
        assert.equal(calls.length, count);
        find('form').props.onSubmit({ preventDefault() {} });
      },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, count + 1);
    const content = record === testCase ? helpers.testCaseDraft(latest) : helpers.testAssetDraft(latest);
    assert.deepEqual(calls[count], [path, { ...content, summary: 'My summary', tags: ['mine', 'local'], change_summary: 'My reason', base_revision: 3 }]);
  }
});

test('a real 409 refreshes both asset readers without closing, retrying a write or navigating, while a 403 closes', async t => {
  let status = 409, writes = 0, closed = 0, saved = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    writes++;
    const code = status === 409 ? 'testing_revision_conflict' : 'testing_forbidden';
    return Response.json({ ok: false, error: { code, message: 'Rejected' } }, { status });
  });
  for (status of [409, 403]) {
    const keys = [['test-assets', 'P'], ['test-asset', 'A'], ['handoff-document', 'A']];
    let cache;
    formScenario(t, assets.TestAssetEditor, { initial: asset, onClose() { closed++; }, onSaved() { saved++; } }, [
      ({ field }) => change(field('变更说明'), 'Keep this change'),
      ({ client, find }) => { cache = client; find('form').props.onSubmit({ preventDefault() {} }); },
    ], keys.map(key => [key, asset]));
    await new Promise(resolve => setImmediate(resolve));
    for (const key of keys) assert.equal(cache.getQueryState(key).isInvalidated, true);
    assert.equal(closed, status === 409 ? 0 : 1);
    assert.equal(saved, 0);
  }
  assert.equal(writes, 2);
});

test('an unrelated or stale save response never replaces the current case or navigates', async t => {
  let response, saved = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: response }));
  for (const override of [{ project_code: 'Q' }, { code: 'OTHER' }, { current_revision: 2 }, {}]) {
    const key = ['test-case', 'C'];
    response = { ...testCase, current_revision: 3, title: 'Saved', ...override };
    let cache;
    formScenario(t, cases.TestCaseEditor, { initial: testCase, onSaved() { saved++; } }, [
      ({ field }) => change(field('变更说明'), 'Revise'),
      ({ client, find }) => { cache = client; find('form').props.onSubmit({ preventDefault() {} }); },
    ], [[key, testCase]]);
    await new Promise(resolve => setImmediate(resolve));
    const valid = !Object.keys(override).length;
    assert.equal(saved, valid ? 1 : 0);
    assert.equal(cache.getQueryData(key).title, valid ? 'Saved' : testCase.title);
  }
});

test('asset source conflicts keep matching payloads and never place file bytes in comparison text', async () => {
  const { mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts');
  const file = { file_name: 'payload.zip', content_base64: 'PrivateBytes', mime_type: 'application/zip', sha256: 'digest' };
  const base = helpers.testAssetFields(assetContent);
  const mine = helpers.testAssetFields({ ...assetContent, storage_kind: 'file', file });
  const latest = helpers.testAssetFields({ ...assetContent, storage_kind: 'url', url: 'https://example.com/' });
  assert.deepEqual(mergeDraftFields(base, mine, latest).conflicts, ['source']);
  const chosen = mergeDraftFields(base, mine, latest, { source: 'latest' }).draft;
  assert.equal(chosen.source.url, latest.source.url);
  assert.equal(chosen.source.file, null);
  assert.match(helpers.describeTestField('source', mine.source), /payload.zip/);
  assert.doesNotMatch(helpers.describeTestField('source', mine.source), /PrivateBytes/);
});

test('all four testing forms confirm closing actual changes and keep drafts after cancellation', t => {
  let link;
  scenario(t, () => executions.TestExecutionReader({ execution, canWrite: true }), [
    ({ elements }) => elements.find(node => node.props.children === '创建或关联缺陷').props.onClick(),
    ({ elements }) => { link = elements.find(node => node.props.result?.result_code === 'ER'); },
  ]);
  const previous = globalThis.window;
  let prompts = 0;
  globalThis.window = { confirm() { prompts++; return false; } };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  for (const [Editor, props, label] of [
    [cases.TestCaseEditor, { initial: testCase }, '摘要'], [assets.TestAssetEditor, { initial: asset }, '摘要'],
    [executions.TestExecutionEditor, {}, '执行标题'], [link.type, link.props, '缺陷标题'],
  ]) {
    let closed = 0;
    const before = prompts;
    formScenario(t, Editor, { ...props, onClose() { closed++; } }, [
      ({ tree, field }) => {
        tree.props.onClose();
        assert.equal(prompts, before);
        change(field(label), 'Keep my draft');
      },
      ({ tree, field }) => {
        tree.props.onClose();
        assert.equal(prompts, before + 1);
        assert.equal(closed, 1);
        assert.equal(field(label).props.value, 'Keep my draft');
      },
    ]);
  }
});

test('linking a defect rechecks the actual failed result and does not reopen after permission loss', t => {
  for (const change of ['linked', 'readonly', 'project', 'result']) {
    const props = { execution, canWrite: true };
    const hasLink = elements => elements.some(node => node.props.result?.result_code === 'ER');
    scenario(t, () => executions.TestExecutionReader(props), [
      ({ elements }) => elements.find(node => node.props.children === '创建或关联缺陷').props.onClick(),
      ({ elements }) => {
        assert.ok(hasLink(elements));
        if (change === 'readonly') props.canWrite = false;
        else if (change === 'project') props.execution = { ...execution, project_code: 'OTHER' };
        else props.execution = { ...execution, results: [{ ...execution.results[0], ...(change === 'linked' ? { defect_code: 'D' } : { result: 'pass' }) }] };
      },
      ({ elements }) => { assert.equal(hasLink(elements), false, change); Object.assign(props, { execution, canWrite: true }); },
      ({ elements }) => assert.equal(hasLink(elements), false, change),
    ]);
  }
});

test('a failed association read hides rejected values and offers a retry without clearing the current draft', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const key = ['requirements', 'P'];
  const html = formScenario(t, assets.TestAssetEditor, { initial: asset }, [
    ({ field }) => change(field('摘要'), 'Keep this summary'),
    ({ field, client }) => {
      change(field('变更说明'), 'My reason');
      client.getQueryCache().find({ queryKey: key }).setState({ status: 'error', error: new ApiError('testing_forbidden', 'Denied', 403) });
    },
    ({ tree }) => {
      assert.equal(nodes(tree.props.footer).find(node => node.props.type === 'submit').props.disabled, true);
    },
  ], [[key, [{ code: 'R', title: 'Withdrawn requirement' }]]]);
  assert.match(html, /重新同步/);
  assert.match(html, /Keep this summary/);
  assert.doesNotMatch(html, /Withdrawn requirement/);
});

test('execution requires the references of the selected case revision and exact asset versions', () => {
  const current = { ...testCase, revisions: [...testCase.revisions, { ...testCase.revisions[0], revision: 1, asset_codes: ['OTHER'] }] };
  const input = { results: [{ case_code: 'C', case_revision: 2 }], asset_refs: [{ asset_code: 'A', revision: 1 }] };
  assert.equal(helpers.testExecutionVersions(input, [current], [asset]).issue, undefined);
  input.results[0].case_revision = 1;
  assert.match(helpers.testExecutionVersions(input, [current], [asset]).issue, /请为用例关联/);
  input.asset_refs[0].revision = 99;
  assert.match(helpers.testExecutionVersions(input, [current], [asset]).issue, /版本不可用/);
  assert.match(helpers.testExecutionVersions(input, [undefined], []).issue, /版本不可用/);
});

test('general execution never infers asset use, even when the list is cached, and keeps deliberate choices', t => {
  const doc = { ...testCase, revisions: [...testCase.revisions, { ...testCase.revisions[0], revision: 1, revision_code: 'R1', asset_codes: [] }] };
  const entries = [[['test-cases', 'P'], [doc]], [['test-case', 'C'], doc], [['test-assets', 'P'], [asset]],
    [['test-asset', 'A'], asset], [['tasks', 'P'], []]];
  const check = (elements, index) => elements.filter(node => node.props.type === 'checkbox')[index].props;
  const version = elements => elements.find(node => node.props['aria-label'] === '资料版本：登录测试指南');
  scenario(t, () => executions.TestExecutionEditor({ projectCode: 'P', onClose() {}, onSaved() {} }), [
    ({ elements }) => check(elements, 0).onChange({ target: { checked: true } }),
    ({ tree, elements, field }) => {
      assert.equal(check(elements, 1).checked, false);
      assert.ok(tree.props.hint);
      change(field('执行的用例版本'), '1');
    },
    ({ tree, elements }) => {
      assert.ok(!tree.props.hint);
      assert.equal(check(elements, 1).checked, false);
      check(elements, 1).onChange({ target: { checked: true } });
    },
    ({ elements }) => change(version(elements), '1'),
    ({ field }) => change(field('执行的用例版本'), '2'),
    ({ elements, tree }) => {
      assert.ok(!tree.props.hint);
      assert.equal(version(elements).props.value, 1);
      check(elements, 0).onChange({ target: { checked: false } });
    },
    ({ elements }) => {
      assert.equal(check(elements, 1).checked, true);
      assert.equal(version(elements).props.value, 1);
    },
  ], entries);
});

test('optional commit fields accept full Git OIDs, trim pasted input and explain invalid values in both languages', async () => {
  const { TestCommitField } = await vite.ssrLoadModule('/src/TestingShared.tsx');
  for (const value of [undefined, '', 'A'.repeat(40), 'f'.repeat(64)]) assert.equal(helpers.testCommitError(value), undefined);
  for (const value of ['a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), 'b'.repeat(63), 'b'.repeat(65)]) {
    assert.match(helpers.testCommitError(value), /40 或 64/);
  }
  let pasted;
  render(function Probe() {
    const field = TestCommitField({ label: '实际 Commit', value: 'abcd', onChange(value) { pasted = value; } });
    change(nodes(field).find(node => node.type === 'input'), '  ' + 'A'.repeat(40) + ' ');
    return field;
  });
  assert.equal(pasted, 'A'.repeat(40));
  i18n.setLocale('en-US', false);
  const html = render(TestCommitField, { label: 'Pinned commit', value: 'g'.repeat(64), onChange() {} });
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /aria-describedby=/);
  assert.match(html, /40 or 64/);
});

test('only selected Git revisions require a commit and a global SHA cannot resolve several repositories', () => {
  const git = (repository_code, commit = '') => ({ repository_code, commit, path: '', ref: '', setup: '', command: '' });
  const doc = { ...asset, revisions: [
    { ...asset.revisions[0], storage_kind: 'git', git: git('R', 'a'.repeat(40)) },
    { ...asset.revisions[1], storage_kind: 'git', git: git('R') },
  ] };
  const second = { ...doc, code: 'B', revisions: [{ ...doc.revisions[0], git: git('S', 'b'.repeat(40)) }] };
  const input = { results: [{ case_code: 'C', case_revision: 2 }], asset_refs: [{ asset_code: 'A', revision: 1 }] };
  const inspect = () => helpers.testExecutionVersions(input, [testCase], [doc, second]);
  assert.equal(inspect().commitRequired, true);
  assert.match(inspect().issue, /实际 Commit/);
  input.commit_sha = 'a'.repeat(40);
  assert.equal(inspect().issue, undefined);
  input.asset_refs.push({ asset_code: 'B', revision: 2 });
  assert.match(inspect().issue, /多个仓库/);
  assert.equal(inspect().commitRequired, false);
  i18n.setLocale('en-US', false);
  assert.match(inspect().issue, /multiple repositories/i);
  input.asset_refs[0].revision = 2;
  input.commit_sha = '';
  assert.equal(inspect().issue, undefined);
  assert.equal(inspect().commitRequired, false);
});

test('a missing execution reference refreshes options and keeps the results available to correct instead of closing', async t => {
  let closed = 0, saved = 0, submitted;
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(path, '/api/projects/P/test-executions');
    submitted = JSON.parse(init.body);
    return Response.json({ ok: false, error: { code: 'testing_revision_not_found', message: 'Missing' } }, { status: 404 });
  });
  const entries = [[['test-cases', 'P'], [testCase]], [['test-assets', 'P'], [asset]], [['tasks', 'P'], []],
    [['test-case', 'C'], testCase], [['test-asset', 'A'], asset]];
  let cache;
  formScenario(t, executions.TestExecutionEditor, { onClose() { closed++; }, onSaved() { saved++; } }, [
    ({ field }) => change(field('执行标题'), 'Smoke'),
    ({ field }) => change(field('测试环境'), 'Staging'),
    ({ field }) => change(field('被测版本 / Build'), 'v1'),
    ({ elements }) => elements.find(node => node.props.type === 'checkbox').props.onChange({ target: { checked: true } }),
    ({ elements }) => elements.filter(node => node.props.type === 'checkbox')[1].props.onChange({ target: { checked: true } }),
    ({ field }) => change(field('实际结果'), 'Keep the execution evidence'),
    ({ client, find }) => { cache = client; find('form').props.onSubmit({ preventDefault() {} }); },
  ], entries);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted.asset_refs, [{ asset_code: 'A', revision: 2 }]);
  assert.equal(submitted.results[0].actual_result, 'Keep the execution evidence');
  assert.equal(submitted.results[0].case_revision, 2);
  assert.equal(saved, 0);
  assert.equal(closed, 0);
  assert.equal(cache.getQueryState(['test-cases', 'P']).isInvalidated, true);
});

test('compact testing pages keep a filtered empty list reachable and explain what each role can do', async t => {
  const route = { projectCode: 'P', tab: 'cases' };
  const full = [['test-cases', 'P', {}], [testCase]];
  const detail = [['test-case', 'C'], testCase];
  const noHits = [['test-cases', 'P', { suite: 'missing' }], []];
  const view = (role, rows = []) => render(workbench.TestingWorkbench, route, [
    [['project', 'P'], { ...owner, role }], [['test-cases', 'P', {}], rows], detail,
  ]);
  assert.match(view('owner'), /还没有测试用例/);
  assert.doesNotMatch(view('viewer'), /从列表选择|创建第一条|新建测试用例|添加第一条/);
  const choose = view('owner', [testCase]);
  assert.doesNotMatch(choose, /文档目录|返回文档正文/);
  assert.match(choose, /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?测试用例列表/);
  const filter = ({ elements }) => change(elements.find(node => node.props['aria-label'] === '按套件筛选'), 'missing');
  for (const itemCode of [undefined, 'C']) {
    const draw = () => workbench.TestingWorkbench({ ...route, itemCode });
    const filtered = scenario(t, draw, [filter, () => {}], [full, detail, noHits]);
    assert.match(filtered, /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?测试用例列表/);
    assert.match(filtered, /清除筛选并查看全部/);
    assert.doesNotMatch(filtered, /还没有测试用例|创建第一条/);
    if (itemCode) assert.match(filtered, /登录成功/);
    const restored = scenario(t, draw, [filter, ({ elements }) => {
      const reset = elements.find(node => node.type === 'button' && node.props.children === '清除筛选并查看全部');
      reset.props.onClick();
    }, () => {}], [full, detail, noHits]);
    assert.doesNotMatch(restored, /清除筛选并查看全部/);
    assert.match(restored, /登录成功/);
  }
});

test('case and asset editing respects the project, record identity, catalog permissions and revision', () => {
  for (const [tab, key, record, Editor] of [['cases', 'test-case', testCase, cases.TestCaseEditor], ['assets', 'test-asset', asset, assets.TestAssetEditor]]) {
    const route = { projectCode: 'P', tab, itemCode: record.code };
    const show = (listed = record, detail = record, project = owner) => render(workbench.TestingWorkbench, route, [
      [['project', 'P'], project], [[key + 's', 'P', {}], [listed]], [[key, record.code], detail],
    ]);
    assert.match(show(), /编辑当前版本/);
    assert.doesNotMatch(show({ ...record, can_edit: false }), /编辑当前版本/);
    assert.doesNotMatch(show({ ...record, current_revision: 3 }), /编辑当前版本/);
    assert.doesNotMatch(show(record, record, { ...owner, status: 'archived', capabilities: { write: true } }), /新建测试|编辑当前版本/);
    assert.doesNotMatch(show(record, { ...record, code: 'WRONG', title: 'Not the requested record' }), /编辑当前版本|Not the requested record/);
    assert.doesNotMatch(show(record, record, { ...owner, code: 'Q' }), /新建测试|编辑当前版本/);
    assert.doesNotMatch(show({ ...record, project_code: 'Q', title: 'Foreign list' }), /Foreign list/);
    for (const override of [{ code: 'WRONG' }, { project_code: 'Q' }, { can_edit: false }, { current_revision: 1 }]) {
      const html = render(Editor, { projectCode: 'P', initial: record, latest: { ...record, ...override }, onClose() {}, onSaved() {} });
      assert.doesNotMatch(html, /role="dialog"|保存新版本/);
    }
  }
});

test('an open editor keeps its original record on refresh, pauses offline and disappears permanently on revocation or a route change', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const { ProjectSyncBoundary } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  const list = ['test-cases', 'P', {}], detail = ['test-case', 'C'];
  for (const interruption of ['offline', 'denied', 'catalog', 'record', 'project', 'tab', 'item']) {
    const route = { projectCode: 'P', tab: 'cases' };
    const html = scenario(t, () => workbench.TestingWorkbench(route), [
      ({ find }) => find(cases.TestCaseReader).props.onEdit(),
      ({ client }) => {
        client.setQueryData(list, [{ ...testCase, code: 'C2' }, testCase]);
        client.setQueryData(detail, { ...testCase, title: 'New title', current_revision: 3 });
      },
      ({ client, find }) => {
        assert.equal(find(cases.TestCaseEditor).props.initial.current_revision, 2);
        assert.equal(find(cases.TestCaseEditor).props.latest.current_revision, 3);
        if (interruption === 'project') route.projectCode = 'Q';
        else if (interruption === 'tab') route.tab = 'assets';
        else if (interruption === 'item') route.itemCode = 'C2';
        else if (interruption === 'record') client.setQueryData(detail, { ...testCase, can_edit: false });
        else if (interruption === 'catalog') client.setQueryData(list, [{ ...testCase, can_edit: false }]);
        else client.getQueryCache().find({ queryKey: detail }).setState({
          status: 'error', error: interruption === 'offline' ? new TypeError('Offline') : new ApiError('testing_forbidden', 'Denied', 403),
        });
      },
      ({ client, find, tree }) => {
        if (interruption === 'offline') {
          assert.equal(tree.type, ProjectSyncBoundary);
          assert.equal(typeof tree.props.retry, 'function');
          assert.equal(find(cases.TestCaseEditor).props.initial.current_revision, 2);
        } else {
          assert.equal(find(cases.TestCaseEditor), undefined, interruption);
          Object.assign(route, { projectCode: 'P', tab: 'cases', itemCode: undefined });
          client.setQueryData(list, [testCase]);
          client.setQueryData(detail, testCase);
        }
      },
      ({ find }) => assert.equal(Boolean(find(cases.TestCaseEditor)), interruption === 'offline', interruption),
    ], [[list, [testCase]], [detail, testCase]]);
    if (interruption === 'offline') assert.match(html, /role="dialog"[\s\S]*重新同步[\s\S]*<fieldset[^>]*disabled/);
    else assert.doesNotMatch(html, /role="dialog"/);
  }
});
test('testing routes and project switching retain tab but discard foreign identifiers', () => {
  assert.deepEqual(routing.parseWorkspacePath('/projects/P/testing?tab=assets&item=A'), { view: 'testing', projectCode: 'P', testingTab: 'assets', testingCode: 'A' });
  assert.equal(switching.projectSwitchPath({ view: 'testing', projectCode: 'P', testingTab: 'executions', testingCode: 'E' }, 'Q'), '/projects/Q/testing?tab=executions');
  assert.ok(routing.isWorkspacePath('/projects/P/testing'));
  assert.equal(routing.PROJECT_SECTIONS.indexOf('testing') + 1, routing.PROJECT_SECTIONS.indexOf('defects'));
});
test('asset reader shares Markdown and version controls without a raw content editor', () => {
  const html = render(assets.TestAssetReader, { document: asset, onEdit() {} });
  assert.match(html, /<strong>执行步骤<\/strong>/); assert.match(html, /sticky top-0 z-10/); assert.match(html, /bg-white/);
  assert.match(html, /aria-controls="testing-history-A"/); assert.match(html, /编辑当前版本/); assert.doesNotMatch(html, /旧正文/);
  const readonly = render(assets.TestAssetReader, { document: { ...asset, can_edit: false }, onEdit() {} });
  assert.doesNotMatch(readonly, /编辑当前版本/); assert.match(readonly, /版本记录/);
});
test('delivered test artifacts link only to the current project and retain exact asset revisions', () => {
  const project = 'P'.repeat(20), code = 'A'.repeat(20);
  const uri = 'tsp:test-asset/' + code + '@1';
  const path = routing.taskArtifactTestingPath({ project_code: project, uri }, project);
  assert.equal(path, '/projects/' + project + '/testing?tab=assets&item=' + code + '&revision=1');
  assert.equal(routing.parseWorkspacePath(path).testingRevision, '1');
  const executionPath = routing.taskArtifactTestingPath({ project_code: project, uri: 'tsp:test-execution/' + code }, project);
  assert.equal(executionPath, '/projects/' + project + '/testing?tab=executions&item=' + code);
  assert.equal(routing.taskArtifactTestingPath({ project_code: 'Q'.repeat(20), uri }, project), undefined);
  for (const value of [uri + '?other', uri.replace('@1', '@0'), uri.replace('@1', '@9007199254740993'),
    'javascript:alert(1)', 'https://example.test', 'tsp:test-execution/' + code + '@1']) {
    assert.equal(routing.taskArtifactTestingPath({ project_code: project, uri: value }, project), undefined);
  }
  for (const revision of ['', '0', '-1', 'abc']) {
    assert.equal(routing.parseWorkspacePath('/projects/P/testing?tab=assets&item=A&revision=' + revision).testingRevision, revision);
  }
});
test('asset links render the pinned revision and reject missing versions without falling through to current bytes', () => {
  const historic = { ...asset.revisions[1], storage_kind: 'file', content: '',
    file: { file_name: 'original.zip', mime_type: 'application/zip', content_base64: 'b2xk', size_bytes: 3, sha256: 'a'.repeat(64) } };
  const upgraded = { ...asset, storage_kind: 'file', content: '',
    file: { ...historic.file, file_name: 'new.zip', content_base64: 'bmV3', sha256: 'b'.repeat(64) },
    revisions: [asset.revisions[0], historic] };
  const pinned = render(assets.TestAssetReader, { document: upgraded, requestedRevision: 1, onEdit() {} });
  assert.match(pinned, /original\.zip/); assert.match(pinned, new RegExp('a'.repeat(64)));
  assert.doesNotMatch(pinned, /new\.zip|编辑当前版本/);
  assert.match(pinned, /正在查看历史版本 r1/);
  const absent = render(assets.TestAssetReader, { document: upgraded, requestedRevision: 88, onEdit() {} });
  assert.match(absent, /role="alert"/); assert.match(absent, /所请求的资料版本不存在/);
  assert.doesNotMatch(absent, /new\.zip|original\.zip|下载文件/);
  const entries = [[['project', 'P'], { code: 'P', status: 'active', role: 'owner' }],
    [['test-assets', 'P', {}], [upgraded]], [['test-asset', 'A'], upgraded]];
  const invalid = render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'assets', itemCode: 'A', revision: 'abc' }, entries);
  assert.match(invalid, /资料版本必须为正整数/); assert.doesNotMatch(invalid, /下载文件/);
});
test('case reader renders structured preconditions, ordered actions and expected results', () => {
  const html = render(cases.TestCaseReader, { document: testCase, onEdit() {} });
  for (const text of ['账号已启用', '输入账号密码', '进入首页', '冒烟', '检查登录状态']) assert.ok(html.includes(text));
  assert.match(html, /<ol/); assert.match(html, /testing\?tab=assets&amp;item=A/);
});
test('case and asset drafts detach mutable arrays and clear incompatible source on save', () => {
  const draft = helpers.testCaseDraft(testCase); draft.steps[0].action = '修改'; draft.tags.push('新');
  assert.equal(testCase.steps[0].action, '输入账号密码'); assert.deepEqual(testCase.tags, ['登录']);
  const mixed = { ...assetContent, storage_kind: 'url', url: 'https://example.test', file: { content_base64: 'AA==' }, git: { repository_code: 'REPO' } };
  const saved = helpers.testAssetWriteContent(mixed);
  assert.equal(saved.file, null); assert.equal(saved.git, null); assert.equal(saved.url, 'https://example.test');
  assert.notEqual(mixed.file, null);
  const copy = helpers.testAssetDraft(mixed);
  copy.file.content_base64 = 'NEW';
  assert.equal(mixed.file.content_base64, 'AA==');
  assert.deepEqual(helpers.splitTestTags(' smoke,登录，smoke\n api '), ['smoke', '登录', 'api']);
});
test('file upload retains exact bytes and digest, rejects oversize, never executes source', async () => {
  const input = '<script>alert("no")</script>\n中文';
  const file = await helpers.readTestFile(new File([input], 'script.html', { type: 'text/html' }));
  assert.equal(new TextDecoder().decode(helpers.testFileBytes(file)), input); assert.match(file.sha256, /^[a-f0-9]{64}$/);
  assert.equal(helpers.testFilePreview(file), input);
  const html = render(assets.TestAssetContentView, { asset: { ...assetContent, storage_kind: 'file', file } });
  assert.match(html, /下载文件/); assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script|<iframe|srcdoc/);
  await assert.rejects(() => helpers.readTestFile(new File([new Uint8Array(6 * 1024 * 1024 + 1)], 'large.zip')), /6 MiB/);
});
test('external references reject active schemes and credential-bearing links', () => {
  for (const unsafe of ['javascript:alert(1)', 'data:text/html,test', 'file:///secret', 'https://user:pass@example.test']) assert.equal(helpers.safeTestUrl(unsafe), undefined);
  const html = render(assets.TestAssetContentView, { asset: { ...assetContent, storage_kind: 'url', url: 'javascript:alert(1)' } });
  assert.match(html, /链接无效/); assert.doesNotMatch(html, /href="javascript/);
  const valid = render(assets.TestAssetContentView, { asset: { ...assetContent, storage_kind: 'url', url: 'https://example.test/docs' } });
  assert.match(valid, /target="_blank" rel="noopener noreferrer"/);
});
test('execution reader preserves old case content and limits defect actions to writable failed results', () => {
  const html = render(executions.TestExecutionReader, { execution, canWrite: true });
  for (const text of ['仍在登录页', 'r1', '用例已有新版本', '输入账号密码', '创建或关联缺陷', '已保存的执行记录不可修改']) assert.ok(html.includes(text));
  assert.doesNotMatch(render(executions.TestExecutionReader, { execution, canWrite: false }), /创建或关联缺陷/);
  const linked = { ...execution, results: [{ ...execution.results[0], defect_code: 'D-1' }] };
  assert.match(render(executions.TestExecutionReader, { execution: linked, canWrite: false }), /href="\/projects\/P\/defects\?defect=D-1"/);
  const passed = { ...execution, results: [{ ...execution.results[0], result: 'pass' }] };
  assert.doesNotMatch(render(executions.TestExecutionReader, { execution: passed, canWrite: true }), /创建或关联缺陷/);
});
test('testing system folder uses shared reader and refuses general document or subfolder creation', () => {
  const folders = [{ folder_code: 'F', system_role: 'testing', parent_folder_code: null, can_edit: false, can_create_folder: false }];
  assert.equal(library.isSourceDocumentFolder(folders, 'F'), true); assert.equal(library.canCreateHandoffSubfolder(folders, 'F'), false);
  const document = { document_code: 'A', project_code: 'P', source_kind: 'testing', testing_asset: asset, source_can_edit: true };
  const html = render(library.ProjectTestingDocument, { document }); assert.match(html, /登录测试指南/); assert.match(html, /执行步骤/);
  assert.doesNotMatch(render(library.ProjectTestingDocument, { document: { ...document, source_can_edit: false } }), /编辑当前版本/);
  assert.match(render(library.ProjectTestingDocument, { document: { ...document, testing_asset: { ...asset, project_code: 'Q' } } }), /读取不完整/);
});
test('unknown or Viewer project access keeps workbench read-only and deep links cannot show another project', () => {
  const entries = [[['test-cases', 'P', {}], [testCase]], [['test-case', 'C'], testCase]];
  const unknown = render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'cases', itemCode: 'C' }, entries);
  assert.doesNotMatch(unknown, /新建测试用例|编辑当前版本/);
  const viewer = render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'cases', itemCode: 'C' }, [...entries, [['project','P'], { code: 'P', role: 'viewer', status: 'active' }]]);
  assert.doesNotMatch(viewer, /新建测试用例|编辑当前版本/); assert.match(viewer, /只读状态/);
  const foreign = render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'cases', itemCode: 'C' }, [[['test-case','C'], { ...testCase, project_code: 'Q' }]]);
  assert.match(foreign, /不属于当前项目/); assert.doesNotMatch(foreign, /输入账号密码/);
});
test('structured editors have labels, version guards, accessible dialog and fixed footer form submission', () => {
  const caseHtml = render(cases.TestCaseEditor, { projectCode: 'P', initial: testCase, onClose() {}, onSaved() {} });
  assert.match(caseHtml, /aria-modal="true"/);
  assert.match(caseHtml, /<form id="([^"]+)"[\s\S]*form="\1" type="submit"/);
  assert.match(caseHtml, /变更说明/); assert.match(caseHtml, /<textarea/); assert.doesNotMatch(caseHtml, /JSON 编辑器/);
  const fileHtml = render(assets.TestAssetEditor, { projectCode: 'P', onClose() {}, onSaved() {} }); assert.match(fileHtml, /资料来源/); assert.match(fileHtml, /Markdown/);
  const execHtml = render(executions.TestExecutionEditor, { projectCode: 'P', onClose() {}, onSaved() {} }); assert.match(execHtml, /保存后不可修改/); assert.match(execHtml, /required/); assert.match(execHtml, /保存执行记录/);
});
test('Web API uses encoded authenticated routes and sends exact base and execution revisions', async () => {
  const originalFetch = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ ok: true, data: execution }), { status: 200 }); };
  try {
    await api.listTestCases('P /1', { q: '登录 +', method: 'manual' });
    await api.reviseTestAsset('A /1', { base_revision: 2, change_summary: '修订', content: '新正文' });
    const input = { title: '执行', environment: 'test', tested_version: 'v1', results: [{ case_code: 'C', case_revision: 1, result: 'fail' }], asset_refs: [{ asset_code: 'A', revision: 1 }] };
    await api.createTestExecution('P', input);
    const linked = await api.linkTestResultDefect('E', 'ER', { defect_code: 'D' });
    assert.match(calls[0].url, /P%20%2F1\/test-cases\?q=/); assert.match(calls[0].url, /method=manual/);
    assert.equal(JSON.parse(calls[1].init.body).base_revision, 2); assert.deepEqual(JSON.parse(calls[2].init.body), input);
    assert.equal(calls[3].url, '/api/test-executions/E/results/ER/defect'); assert.equal(linked.code, 'E');
  } finally { globalThis.fetch = originalFetch; }
});
test('all testing interface messages have English translations without translating user content', () => {
  const missing = new Set();
  for (const file of ['TestingWorkbench.tsx', 'TestingShared.tsx', 'TestAssets.tsx', 'TestCases.tsx', 'TestExecutions.tsx', 'testing.ts']) {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    function visit(node) { if (ts.isStringLiteralLike(node) && /\p{Script=Han}/u.test(node.text) && !i18n.englishMessages[node.text]) missing.add(`${file}: ${node.text}`); ts.forEachChild(node, visit); } visit(source);
  }
  assert.deepEqual([...missing], []);
  i18n.setLocale('en-US', false);
  assert.equal(i18n.systemFolderName({ name: '测试资料', system_role: 'testing' }), 'Test assets');
  const html = render(cases.TestCaseReader, { document: testCase, onEdit() {} }); assert.match(html, /Test cases/); assert.match(html, /登录成功/); assert.match(html, /Expected result/);
});

test('execution file retrieval selects exact revision and refuses missing or changed historical files', async () => {
  const oldFile = await helpers.readTestFile(new File(['old bytes'], 'report.txt', { type: 'text/plain' }));
  const newFile = await helpers.readTestFile(new File(['new bytes'], 'report.txt', { type: 'text/plain' }));
  const ref = { asset_code: 'A', revision: 1, snapshot: { ...assetContent, ...revision, storage_kind: 'file', file: { ...oldFile, content_base64: undefined } } };
  const detail = { ...asset, file: newFile, revisions: [{ ...asset.revisions[0], revision: 2, file: newFile }, { ...asset.revisions[1], revision: 1, file: oldFile }] };
  assert.equal(helpers.testExecutionFile(ref, detail), oldFile);
  assert.equal(helpers.testExecutionFile(ref, detail, 'OTHER'), undefined);
  assert.equal(helpers.testExecutionFile(ref, { ...detail, revisions: [detail.revisions[0]] }), undefined);
  assert.equal(helpers.testExecutionFile(ref, { ...detail, revisions: [{ ...detail.revisions[1], file: newFile }] }), undefined);
  assert.equal(helpers.testExecutionFile(ref, { ...detail, code: 'OTHER' }), undefined);
  const html = render(executions.TestExecutionAssetSnapshot, { asset: ref }); assert.match(html, /下载执行时的文件/);
  assert.doesNotMatch(render(executions.TestExecutionReader, { execution, canWrite: false }), /testing\?tab=assets/);
});
test('LAN HTTP without SubtleCrypto still uploads bytes and delegates the digest to the server', async () => {
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  let file;
  try { Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} }); file = await helpers.readTestFile(new File(['hello'], 'script.txt', { type: 'text/plain' })); } finally { Object.defineProperty(globalThis, 'crypto', cryptoDescriptor); }
  assert.equal(file.sha256, ''); assert.equal(new TextDecoder().decode(helpers.testFileBytes(file)), 'hello');
  const originalFetch = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, data: asset })); };
  try { await api.createTestAsset('P', { title: '上传', storage_kind: 'file', file }); await api.reviseTestAsset('A', { base_revision: 1, change_summary: '更新', file }); }
  finally { globalThis.fetch = originalFetch; }
  for (const input of calls) { assert.equal(Object.hasOwn(input.file, 'sha256'), false); assert.equal(input.file.content_base64, file.content_base64); }
});
test('safe uploaded raster images preview inline while HTML and SVG remain inert', () => {
  const file = { file_name: 'screen.png', mime_type: 'image/png', content_base64: 'iVBORw0KGgo=', size_bytes: 8, sha256: 'a'.repeat(64) };
  assert.match(render(assets.TestAssetContentView, { asset: { ...assetContent, storage_kind: 'file', file } }), /<img[^>]+src="data:image\/png;base64/);
  const svg = render(assets.TestAssetContentView, { asset: { ...assetContent, storage_kind: 'file', file: { ...file, mime_type: 'image/svg+xml', file_name: 'unsafe.svg' } } });
  assert.doesNotMatch(svg, /<img|<svg|<iframe/);
});
test('testing mutation invalidates linked defect and library caches without touching other projects', async () => {
  const shared = await vite.ssrLoadModule('/src/TestingShared.tsx');
  const client = new QueryClient();
  for (const key of [['defects', 'P'], ['defects','Q'], ['handoff-library','P'], ['test-execution','E']]) client.setQueryData(key, []);
  await shared.invalidateTestingQueries(client, 'P', 'E');
  assert.equal(client.getQueryState(['defects','P']).isInvalidated, true);
  assert.equal(client.getQueryState(['defects','Q']).isInvalidated, false);
  assert.equal(client.getQueryState(['handoff-library','P']).isInvalidated, true);
  assert.equal(client.getQueryState(['test-execution','E']).isInvalidated, true);
  client.clear();
});

test('start an execution from exactly the case revision being read, even when a teammate owns the case', t => {
  const previous = { ...testCase.revisions[0], revision: 1, revision_code: 'R1', title: 'Old sign-in', asset_codes: [] };
  const readable = { ...testCase, can_edit: false, revisions: [...testCase.revisions, previous] };
  const selected = [];
  scenario(t, () => cases.TestCaseReader({ document: readable, onEdit: assert.fail, onRecord: source => selected.push(source) }), [
    ({ tree }) => {
      for (const version of [readable, previous]) tree.props.actions(version).props.onClick();
    },
  ]);
  const from = { code: 'C', project_code: 'P', title: previous.title, revision: 1 };
  assert.deepEqual(selected, [{ ...from, revision: 2, title: readable.title }, from]);
  const route = { projectCode: 'P', tab: 'cases' };
  const list = ['test-cases', 'P', {}];
  const entries = [[list, [readable]], [['test-case', 'C'], readable],
    [['test-cases', 'P'], [readable]], [['test-assets', 'P'], [asset]], [['tasks', 'P'], []]];
  const navigate = () => workbench.TestingWorkbench(route);
  const panel = scenario(t, navigate, [
    ({ find }) => find(cases.TestCaseReader).props.onRecord(from),
    ({ client, find }) => {
      assert.equal(find(cases.TestCaseEditor), undefined);
      assert.deepEqual(find(executions.TestExecutionEditor).props.initialCase, from);
      client.setQueryData(list, [{ ...readable, code: 'C2' }, readable]);
    },
    ({ find }) => assert.deepEqual(find(executions.TestExecutionEditor).props.initialCase, from),
  ], entries);
  assert.match(panel, /<input[^>]*value="Old sign-in"/);
  assert.match(panel, /<h3[^>]*>Old sign-in<\/h3>/);
  assert.match(panel, /<option value="1" selected=""/);
  assert.doesNotMatch(panel, /请为用例关联的资料选择/);
  const noWrite = scenario(t, navigate, [
    ({ find }) => find(cases.TestCaseReader).props.onRecord(from),
    ({ client }) => client.setQueryData(['project', 'P'], { ...owner, role: 'viewer' }),
    ({ find }) => assert.equal(find(executions.TestExecutionEditor), undefined),
  ], entries);
  assert.doesNotMatch(noWrite, /记录此版结果|保存执行记录/);
  const html = render(workbench.TestingWorkbench, route, [[['project', 'P'], owner], ...entries]);
  assert.match(html, /记录此版结果/);
  assert.doesNotMatch(html, /编辑当前版本/);
});

test('a case hint does not claim a test result or select an unverified attachment version', t => {
  const initialCase = { project_code: 'P', code: 'C', revision: 2, title: testCase.title };
  const entries = [[['test-cases', 'P'], [testCase]], [['test-assets', 'P'], [asset]], [['tasks', 'P'], []],
    [['test-case', 'C'], testCase], [['test-asset', 'A'], asset]];
  const draft = helpers.testExecutionDraft(initialCase);
  assert.equal(draft.results.length, 1);
  assert.equal(draft.results[0].result, 'not_run');
  assert.equal(draft.results[0].case_revision, 2);
  assert.equal(draft.environment, '');
  assert.equal(draft.tested_version, '');
  assert.deepEqual(draft.asset_refs, []);
  const unchanged = scenario(t, () => executions.TestExecutionEditor({ projectCode: 'P', initialCase, onClose() {}, onSaved() {} }), [
    ({ tree }) => {
      assert.equal(tree.props.dirty, false);
      assert.equal(tree.props.disabled, true);
    },
  ], entries);
  assert.match(unchanged, /请为用例关联的资料选择本次实际使用的版本/);
  assert.match(unchanged, /用例所需/);
  assert.match(unchanged, /<button[^>]*>选择资料版本<\/button>/);
  assert.doesNotMatch(unchanged, /role="alert"/);
  const removed = render(executions.TestExecutionEditor, { projectCode: 'P', initialCase, onClose() {}, onSaved() {} },
    [...entries, [['test-assets', 'P'], []]]);
  assert.match(removed, /role="alert"/);
  assert.match(removed, /所需资料不在当前项目列表中/);
  assert.doesNotMatch(removed, /<button[^>]*>选择资料版本<\/button>/);
  const other = render(executions.TestExecutionEditor, { projectCode: 'P', initialCase: { ...initialCase, title: 'Wrong project', project_code: 'Q' },
    onClose() {}, onSaved() {} }, entries);
  assert.doesNotMatch(other, /Wrong project|查看选定版本的步骤/);
});

test('execution links preserve the tested revision and its result, including after the case is revised', () => {
  const row = { ...execution, task_code: 'TASK /8', executor_display_name: '叶青' };
  const path = routing.testResultWorkspacePath('P', 'E', 'ER /1');
  assert.equal(path, '/projects/P/testing?tab=executions&item=E&result=ER+%2F1');
  assert.equal(routing.parseWorkspacePath(path).testingResult, 'ER /1');
  assert.equal(routing.parseWorkspacePath('/projects/P/testing?tab=cases&item=C&result=ER').testingResult, undefined);
  assert.equal(routing.parseWorkspacePath('/projects/P/testing?tab=executions&result=ER').testingResult, undefined);
  const props = { execution: row, canWrite: true };
  const html = render(executions.TestExecutionReader, { ...props, resultCode: 'ER' });
  assert.match(html, /href="\/projects\/P\/testing\?tab=cases&amp;item=C&amp;revision=1"/);
  assert.match(html, /href="\/projects\/P\/board\?task=TASK\+%2F8"/);
  assert.match(html, /aria-current="true"/);
  assert.match(html, /叶青/);
  assert.doesNotMatch(html, />manual<|>ci</);
  assert.match(html, /手工/);
  const missing = render(executions.TestExecutionReader, { ...props, resultCode: 'NO-RESULT' });
  assert.match(missing, /未找到指定的用例结果/);
  assert.doesNotMatch(missing, /aria-current="true"/);
  assert.match(missing, /仍在登录页/);
  const entries = [[['project', 'P'], owner], [['test-executions', 'P', ''], [row]], [['test-execution', 'E'], row]];
  const routed = render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'executions', itemCode: 'E', resultCode: 'ER' }, entries);
  assert.match(routed, /aria-current="true"/);
  assert.match(routed, /查看执行时的用例/);
});

test('pinned case links recover the original version and never open a different version on lookup errors', () => {
  const old = { ...testCase.revisions[0], revision: 1, revision_code: 'R1', title: '仅旧版出现的标题', asset_codes: [] };
  const changed = { ...testCase, revisions: [...testCase.revisions, old] };
  const path = routing.testingWorkspacePath('P', 'cases', 'C', 1);
  assert.equal(routing.parseWorkspacePath(path).testingRevision, '1');
  const entries = [[['project', 'P'], owner], [['test-cases', 'P', {}], [changed]], [['test-case', 'C'], changed]];
  const view = revision => render(workbench.TestingWorkbench, { projectCode: 'P', tab: 'cases', itemCode: 'C', revision }, entries);
  const pinned = view('1');
  assert.match(pinned, /仅旧版出现的标题/);
  assert.match(pinned, /正在查看历史版本 r1/);
  assert.match(pinned, /记录此版结果/);
  assert.match(pinned, /aria-label="测试用例操作"/);
  assert.doesNotMatch(pinned, /编辑当前版本/);
  for (const revision of ['0', 'abc', '', '01', '999999999999999999', '99']) {
    const bad = view(revision);
    assert.match(bad, /用例版本必须为正整数|所请求的用例版本不存在/);
    assert.doesNotMatch(bad, /仅旧版出现的标题|记录此版结果|编辑当前版本/);
  }
});

test('switching a pinned case or asset writes the displayed revision and restores an unpinned link', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => original ? Object.defineProperty(globalThis, 'window', original) : delete globalThis.window);
  for (const [tab, item, Reader] of [['cases', testCase, cases.TestCaseReader], ['assets', asset, assets.TestAssetReader]]) {
    const link = revision => routing.testingWorkspacePath('P', tab, item.code, revision);
    const destinations = [];
    const location = new URL(link(1), 'https://workspace.test');
    const replaceState = (_state, _name, path) => { destinations.push(path); location.href = new URL(path, location).href; };
    const win = { location, history: { replaceState, pushState: replaceState }, dispatchEvent() { return true; } };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
    const props = { projectCode: 'P', tab, itemCode: item.code, revision: '1' };
    const entries = [[['test-' + tab, 'P', {}], [item]], [['test-' + tab.slice(0, -1), item.code], item]];
    scenario(t, () => workbench.TestingWorkbench(props), [
      ({ find }) => {
        const reader = find(Reader);
        reader.props.onRevisionChange(2);
        reader.props.onRevisionChange(null);
      },
    ], entries);
    assert.deepEqual(destinations, [link(2), link()]);
  }
});

function linkFailedCase(t) {
  let editor;
  scenario(t, () => executions.TestExecutionReader({ execution, canWrite: true }), [
    ({ elements }) => elements.find(node => node.props.children === '创建或关联缺陷').props.onClick(),
    ({ elements }) => { editor = elements.find(node => node.props.result?.result_code === 'ER'); },
  ]);
  return editor;
}

test('recording the first failure offers the next step according to project access and retains the draft', async t => {
  const editor = linkFailedCase(t);
  const { QuickFeatureDialog } = await vite.ssrLoadModule('/src/FeatureSetup.tsx');
  const project = { ...owner, name: '订单系统' };
  const archived = { code: 'OLD', title: '过期功能', project_code: 'P', status: 'archived' };
  const archivedOnly = [[['features', 'P'], [archived]], [['project', 'P'], project]];
  const manager = render(editor.type, editor.props, archivedOnly);
  assert.match(manager, /添加功能并继续/);
  assert.doesNotMatch(manager, /过期功能|复制请求/);
  const member = render(editor.type, editor.props, [...archivedOnly, [['project', 'P'], { ...project, role: 'member' }]]);
  assert.match(member, /缺陷需要关联一个功能/);
  assert.match(member, /刷新功能列表/);
  assert.doesNotMatch(member, /添加功能并继续|过期功能/);
  const added = { ...archived, code: 'NEW', title: '订单分派', status: 'active' };
  const after = scenario(t, () => editor.type(editor.props), [
    ({ field }) => change(field('缺陷标题'), '保留这条标题'),
    ({ elements }) => elements.find(node => node.props.children === '添加功能并继续').props.onClick(),
    ({ find, client }) => {
      client.setQueryData(['features', 'P'], [archived, added]);
      find(QuickFeatureDialog).props.onCreated(added);
    },
    ({ tree }) => assert.equal(tree.props.disabled, false),
  ], archivedOnly);
  assert.match(after, /保留这条标题/);
  assert.match(after, /<option value="NEW" selected="">订单分派/);
  assert.doesNotMatch(after, /过期功能/);
});

test('same-title defects remain distinguishable and terminal links require deliberate confirmation', async t => {
  const editor = linkFailedCase(t);
  const existing = { code: 'CLOSED', title: '提醒重复', status: 'closed', found_in: 'v1', feature_code: 'F' };
  const open = { ...existing, code: 'OPEN', status: 'reported', found_in: 'v2' };
  const entries = [[['features', 'P'], []], [['defects', 'P'], [existing, open]]];
  const draw = () => editor.type(editor.props);
  const choose = label => ({ elements }) => elements.find(node => node.props.label === '处理方式').props.onChange(label);
  const select = code => ({ elements }) => elements.find(node => node.props.label === '关联缺陷').props.onChange(code);
  const listing = scenario(t, draw, [choose('existing'), () => {}], entries);
  assert.ok(listing.indexOf('value="OPEN"') >= 0 && listing.indexOf('value="OPEN"') < listing.indexOf('value="CLOSED"'));
  for (const item of ['v1','v2','待确认','已关闭','CLOSED','OPEN']) assert.ok(listing.includes(item));
  const closed = scenario(t, draw, [
    choose('existing'), select('CLOSED'),
    ({ elements, tree }) => {
      assert.equal(tree.props.disabled, true);
      elements.find(node => node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
    },
    ({ tree }) => assert.equal(tree.props.disabled, false),
  ], entries);
  assert.match(closed, /不会重新打开/);
  const stale = scenario(t, draw, [
    choose('existing'), select('OPEN'),
    ({ client, tree }) => { assert.equal(tree.props.disabled, false); client.setQueryData(['defects', 'P'], [{ ...open, status: 'closed' }]); },
    ({ tree }) => assert.equal(tree.props.disabled, true),
  ], entries);
  assert.match(stale, /状态已变化/);
  const empty = scenario(t, draw, [choose('existing'), () => {}], [[['defects', 'P'], []]]);
  assert.match(empty, /还没有可以关联的缺陷/);
  await i18n.setLocale('en-US', false);
  const english = scenario(t, draw, [
    ({ elements }) => elements.find(node => node.props.label === 'Action').props.onChange('existing'),
    () => {},
  ], entries);
  assert.match(english, />Save link<\/button>/);
  assert.doesNotMatch(english, />Linked defect<\/button>/);
});

test('a changed defect returns a localized retry and sends the selected status only once', async t => {
  const editor = linkFailedCase(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ ok: false, error: { code: 'testing_defect_changed', message: '服务端诊断' } }, { status: 409 });
  });
  const record = { code: 'D', title: '重复', status: 'reported', found_in: 'v1', feature_code: 'F' };
  let client;
  scenario(t, () => editor.type(editor.props), [
    ({ elements }) => elements.find(node => node.props.label === '处理方式').props.onChange('existing'),
    ({ elements }) => elements.find(node => node.props.label === '关联缺陷').props.onChange('D'),
    ({ tree, client: cache }) => { client = cache; tree.props.onSubmit(); },
  ], [[['features', 'P'], []], [['defects', 'P'], [record]]]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ defect_code: 'D', expected_defect_status: 'reported' }]);
  assert.equal(client.getQueryState(['defects', 'P']).isInvalidated, true);
  i18n.setLocale('en-US', false);
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  assert.match(new ApiError('testing_defect_changed', '状态发生变化', 409).displayMessage, /status/i);
  assert.match(new ApiError('defect_feature_archived', '已归档', 409).displayMessage, /archived/i);
});

test('Git asset setup returns to the same draft with only a matching repository, members get a refreshable request', async t => {
  const { ProjectRepositoriesDialog } = await vite.ssrLoadModule('/src/ProjectRepositoriesDialog.tsx');
  const repo = { project_code: 'P', name: 'Smoke', code: 'RP', status: 'active', can_manage: true };
  const entries = [[['project-repositories', 'P'], []]];
  const show = () => assets.TestAssetEditor({ projectCode: 'P', onClose() {}, onSaved() {} });
  const setup = [
    ({ field }) => change(field('标题'), 'Local checklist'),
    ({ elements }) => elements.find(node => node.props.label === '资料来源').props.onChange('git'),
  ];
  const add = ({ elements }) => elements.find(node => node.type === 'button' && node.props.children === '新增代码仓库').props.onClick();
  const html = scenario(t, show, [...setup, add,
    ({ find }) => find(ProjectRepositoriesDialog).props.onCreated({ ...repo, project_code: 'Q' }),
    ({ find, client }) => {
      client.setQueryData(['project-repositories', 'P'], [repo]);
      find(ProjectRepositoriesDialog).props.onCreated(repo);
    },
    ({ field, find }) => {
      assert.equal(find(ProjectRepositoriesDialog), undefined);
      assert.equal(field('项目仓库').props.value, 'RP');
      assert.equal(field('标题').props.value, 'Local checklist');
    },
  ], entries);
  assert.match(html, /selected="">Smoke/);
  for (const locale of ['zh-CN', 'en-US']) {
    const member = scenario(t, show, [...setup, () => i18n.setLocale(locale, false)], [
      ...entries, [['project', 'P'], { ...owner, name: 'Store', role: 'member' }],
    ]);
    assert.match(member, /Store/);
    assert.match(member, /\/projects\/P\/overview\?repositories=1/);
    assert.ok(member.includes(i18n.t('刷新仓库列表')));
    assert.ok(!member.includes(i18n.t('新增代码仓库')));
    i18n.setLocale('zh-CN', false);
  }
});

test('an invalid report is identified and cleared inline before an immutable execution is sent', t => {
  const url = 'https://example.test/log';
  assert.equal(helpers.testReportError([' ', url, ' ']), undefined);
  for (const raw of ['https://user@example.test/report', 'file:///local', 'http://', 'x']) assert.match(helpers.testReportError([raw]), /HTTP/);
  assert.match(helpers.testReportError(Array(31).fill(url)), /30/);
  assert.match(helpers.testReportError([url + 'a'.repeat(512)]), /512/);
  const doc = { ...testCase, revisions: [{ ...testCase.revisions[0], asset_codes: [] }] };
  const entries = [[['test-cases', 'P'], [doc]], [['test-case', 'C'], doc], [['test-assets', 'P'], []], [['tasks', 'P'], []]];
  const initialCase = { project_code: 'P', code: 'C', revision: 2, title: doc.title };
  const label = '报告 / 截图链接（每行一个）';
  scenario(t, () => executions.TestExecutionEditor({ projectCode: 'P', initialCase, onClose() {}, onSaved() {} }), [
    ({ field }) => change(field('测试环境'), 'Stage'),
    ({ field }) => change(field('被测版本 / Build'), 'v1'),
    ({ field }) => change(field(label), 'unknown'),
    ({ tree, field }) => {
      assert.equal(field(label).props['aria-invalid'], true);
      assert.equal(tree.props.disabled, true);
      assert.ok(tree.props.hint);
      change(field(label), url);
    },
    ({ tree }) => { assert.equal(tree.props.disabled, false); assert.ok(!tree.props.hint); },
  ], entries);
});
