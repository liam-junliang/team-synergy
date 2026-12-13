import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, ui, api;
before(async () => {
  vite = await createSsrServer();
  [ui, api] = await Promise.all(['ExperienceWorkbench.tsx', 'experienceApi.ts'].map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => { await vite?.close(); });

const location = { ownerCode: 'ALICE', projectCode: 'PROJECT-A', scope: 'project' };
const experience = {
  experience: 'EXPERIENCE', source: 'REVISION-1', revision: 1, scope: 'project', state: 'needs_review',
  conditions: { system: 'retry-service', version: '1.2.3', symptom: '重试超时' }, recommendation: '先检查重试间隔', observation: '超时后观察到延迟扩大',
  evidence: [{ kind: 'test_result', source: 'TEST-PROOF', quote: '超时延迟 300 ms', outcome: 'support' },
    { kind: 'memory', source: 'MEMORY-PROOF', quote: '复测未再出现延迟', outcome: 'contradict' }],
  independentCount: 1, canManage: true, reviewAt: '2026-12-07T09:00:00Z', reason: '新增反证',
};
const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];

test('readable project test evidence links to the exact execution and result, with separate experience and revision IDs in both languages', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const project = { ...location, projectCode: 'P'.repeat(20) };
  const first = { ...experience.evidence[0], executionCode: 'A'.repeat(20), source: 'B'.repeat(20) };
  const second = { ...first, executionCode: 'C'.repeat(20), source: 'D'.repeat(20), outcome: 'contradict' };
  const row = { ...experience, experience: 'E'.repeat(20), revision: 4, source: 'F'.repeat(20), evidence: [first, second] };
  client.setQueryData(api.experienceListKey(project), [row]);
  client.setQueryData(api.experienceDetailKey(project, row.experience), row);
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ui.ExperienceWorkbench, { ...project, experienceCode: row.experience, writeEnabled: false })));
  try {
    for (const [locale, labels] of [['zh-CN', ['修订 r4', '查看编号', '经验编号', '修订编号', '查看测试结果']],
      ['en-US', ['Revision r4', 'View IDs', 'Experience ID', 'Revision ID', 'View test result']]]) {
      setLocale(locale, false);
      const html = render();
      for (const label of labels) assert.ok(html.includes(label), label);
      const ids = html.match(/<details[^>]*>[\s\S]*?<\/details>/)?.[0];
      assert.ok(ids?.includes(row.experience) && ids.includes(row.source));
      assert.doesNotMatch(ids, /<details[^>]*\sopen(?:=|\s|>)/);
      assert.deepEqual(Array.from(html.matchAll(/href="([^"]+)"/g), match => match[1]), [first, second].map(item =>
        '/projects/' + project.projectCode + '/testing?tab=executions&amp;item=' + item.executionCode + '&amp;result=' + item.source));
      assert.match(html, /超时延迟 300 ms/);
    }
  } finally { setLocale('zh-CN', false); client.clear(); }
});

test('old, private, unreadable and malformed evidence never invents a project test link', () => {
  const projectCode = 'P'.repeat(20);
  const proof = { ...experience.evidence[0], executionCode: 'A'.repeat(20), source: 'B'.repeat(20) };
  for (const [scope, project, patch] of [
    ['project', projectCode, { executionCode: undefined }], ['project', projectCode, { executionCode: 'bad/code' }],
    ['project', projectCode, { source: 'I'.repeat(20) }], ['project', projectCode, { kind: 'memory' }],
    ['project', projectCode, { readable: false }], ['personal', projectCode, {}], ['project', undefined, {}], ['project', '../other', {}],
  ]) {
    const evidence = { ...proof, ...patch };
    const html = renderToStaticMarkup(createElement(ui.ExperienceDetails, { projectCode: project, value: { ...experience, scope, evidence: [evidence] } }));
    assert.ok(html.includes(evidence.source));
    assert.doesNotMatch(html, /href=|查看测试结果|tab=executions/);
  }
});

test('empty experience prompts point to the right source, keeping the active task and no personal data', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const props = { ...location, teamCode: 'TEAM-A', agentReturnPath: '/projects/PROJECT-A/board?task=TASK-A' };
  const render = (writeEnabled = true) => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ui.ExperienceWorkbench, { ...props, writeEnabled })));
  try {
    client.setQueryData(api.experienceListKey(location), []);
    const enabled = render();
    assert.match(enabled, /\/agent\/collab\?project=PROJECT-A&amp;team=TEAM-A&amp;return=[^"]*TASK-A/);
    assert.match(enabled, /适用条件和原始证据/);
    assert.match(enabled, /href="\/projects\/PROJECT-A\/testing\?tab=executions"/);
    assert.doesNotMatch(enabled, /ALICE|propose_experience/);
    assert.doesNotMatch(render(false), /适用条件和原始证据|propose_experience|tab=executions/);
  } finally { client.clear(); }
});

test('personal scope hides project settings and only links to connection permissions', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(api.experienceListKey({ ...location, scope: 'personal' }), []);
  function Probe() {
    const view = ui.ExperienceWorkbench({ ...location, writeEnabled: true, projectPolicy: createElement('button', {}, 'project policy') });
    const select = elements(view).find(node => node.type === 'select');
    if (select.props.value === 'project') {
      assert.ok(elements(view).some(node => node.props.children === 'project policy'));
      select.props.onChange({ target: { value: 'personal' } });
    }
    return view;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.match(html, /propose_experience/);
    assert.match(html, /\/agent\/fleet\?project=PROJECT-A&amp;drawer=connect/);
    assert.doesNotMatch(html, /project policy|\/agent\/collab|tab=executions/);
  } finally { client.clear(); }
});

test('a linked root outside the first 100 never falls back to another record while pending, denied or missing', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const rows = Array.from({ length: 100 }, (_, index) => ({ ...experience, experience: String(index).padStart(20, '0'), recommendation: 'FIRST-DETAIL' }));
  const target = { ...experience, experience: 'A'.repeat(20), recommendation: 'LINKED-DETAIL', source: 'LINKED-REVISION' };
  const key = api.experienceDetailKey(location, target.experience);
  const render = (experienceCode = target.experience) => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ui.ExperienceWorkbench, { ...location, experienceCode, writeEnabled: true, onExperienceChange() {} })));
  try {
    client.setQueryData(api.experienceListKey(location), rows);
    client.setQueryData(api.experienceDetailKey(location, rows[0].experience), rows[0]);
    client.setQueryData(api.experienceDetailKey({ ...location, scope: 'personal' }, target.experience), { ...target, scope: 'personal' });
    const pending = render();
    assert.equal(client.getQueryState(key)?.status, 'pending');
    assert.match(pending, /正在读取经验/);
    assert.doesNotMatch(pending, /FIRST-DETAIL|LINKED-DETAIL|aria-pressed="true"|纠正经验/);
    client.setQueryData(key, target);
    const loaded = render();
    assert.match(loaded, /LINKED-DETAIL/);
    assert.match(loaded, /LINKED-REVISION/);
    assert.match(loaded, /返回经验列表/);
    assert.doesNotMatch(loaded, /FIRST-DETAIL|aria-pressed="true"/);
    assert.match(render(rows[0].experience), /FIRST-DETAIL/);
    assert.doesNotMatch(render(rows[0].experience), /LINKED-DETAIL/);
    client.setQueryData(api.experienceListKey(location), []);
    assert.match(render(), /LINKED-DETAIL/);
    client.getQueryCache().find({ queryKey: key }).setState({ status: 'error', error: new Error('raw failure') });
    const denied = render();
    assert.match(denied, /所选经验暂时不可读取/);
    assert.match(denied, /重试/);
    assert.doesNotMatch(denied, /raw failure|FIRST-DETAIL|LINKED-DETAIL|纠正经验|此范围暂无经验/);
    client.setQueryData(api.experienceListKey(location), rows);
    const invalid = render(null);
    assert.match(invalid, /经验链接无效/);
    assert.doesNotMatch(invalid, /FIRST-DETAIL|LINKED-DETAIL|纠正经验/);
  } finally { client.clear(); }
});

test('project selections, return and scope changes honor refused navigation without changing the active detail', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const current = { ...experience, experience: 'A'.repeat(20), recommendation: 'STAY-HERE' };
  const other = { ...experience, experience: 'B'.repeat(20) };
  const routes = [];
  client.setQueryData(api.experienceListKey(location), [current, other]);
  client.setQueryData(api.experienceDetailKey(location, current.experience), current);
  function Probe() {
    const tree = ui.ExperienceWorkbench({ ...location, writeEnabled: true, experienceCode: current.experience,
      onExperienceChange: code => { routes.push(code); return false; } });
    const scope = elements(tree).find(node => node.props.location);
    const inner = scope.type(scope.props);
    const nodes = elements(inner);
    nodes.find(node => node.props['aria-pressed'] === false).props.onClick();
    nodes.find(node => node.type === 'button' && node.props.children === '返回经验列表').props.onClick();
    elements(tree).find(node => node.type === 'select').props.onChange({ target: { value: 'personal' } });
    return inner;
  }
  try {
    assert.match(renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))), /STAY-HERE/);
    assert.deepEqual(routes, [other.experience, undefined, undefined]);
  } finally { client.clear(); }
});

test('a new same-project link after personal browsing returns to the project list and keeps personal selections local', () => {
  const routes = [];
  function Probe() {
    const [step, move] = useState(0);
    const code = ['A'.repeat(20), undefined, 'B'.repeat(20), undefined][step];
    const tree = ui.ExperienceWorkbench({ ...location, writeEnabled: true, experienceCode: code,
      onExperienceChange: selected => { routes.push(selected); move(step + 1); return true; } });
    const selector = elements(tree).find(node => node.type === 'select');
    const inner = elements(tree).find(node => node.props.location);
    assert.equal(selector.props.value, step === 1 ? 'personal' : 'project');
    if (!step) selector.props.onChange({ target: { value: 'personal' } });
    if (step === 1) {
      assert.equal(inner.props.onExperienceChange, undefined);
      assert.equal(inner.props.experienceCode, undefined);
      move(2);
    }
    if (step === 2) {
      assert.equal(inner.props.experienceCode, code);
      inner.props.onExperienceChange();
    }
    return selector;
  }
  renderToStaticMarkup(createElement(Probe));
  assert.deepEqual(routes, [undefined, undefined]);
});

test('the experience list and detail stay scoped to the signed-in principal and selected project', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  function seed(row) {
    client.setQueryData(api.experienceListKey(location), [row]);
    client.setQueryData(api.experienceDetailKey(location, row.experience), row);
  }
  const render = (params, writeEnabled = true) => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ui.ExperienceWorkbench, { ...params, writeEnabled })));
  try {
    seed(experience);
    const html = render(location);
    for (const expected of ['待复核', '存在反证或已到复核期限', 'retry-service', '1.2.3', '重试超时', 'TEST-PROOF', 'MEMORY-PROOF', '反证', '历史修订', '纠正经验', '撤回经验']) {
      assert.ok(html.includes(expected), expected);
    }
    for (const other of [{ ...location, ownerCode: 'BOB' }, { ...location, projectCode: 'PROJECT-B' }]) {
      assert.doesNotMatch(render(other), /TEST-PROOF|重试超时|纠正经验/);
      assert.notDeepEqual(api.experienceListKey(location), api.experienceListKey(other));
      assert.notDeepEqual(api.experienceHistoryKey(location, experience.experience), api.experienceHistoryKey(other, experience.experience));
    }
    seed({ ...experience, evidence: [{ ...experience.evidence[0], requiresReview: true }] });
    assert.match(render(location), /观察结果待复核/);
    assert.doesNotMatch(render(location), /· 支持证据 ·/);
    seed({ ...experience, state: 'clue', evidence: [{ ...experience.evidence[0], outcome: 'context' }] });
    assert.match(render(location), /· 背景线索 ·/);
    assert.doesNotMatch(render(location), /· 支持证据 ·/);
    seed({ ...experience, canManage: false });
    assert.doesNotMatch(render(location), /纠正经验|撤回经验|恢复经验|历史修订/);
    seed({ ...experience, state: 'clue' });
    assert.match(render(location), /独立支持证据不足/);
    seed({ ...experience, state: 'verified', independentCount: 2 });
    assert.match(render(location), /至少两项独立证据支持/);
    client.setQueryData(api.experienceListKey(location), [{ ...experience, state: 'withdrawn' }]);
    client.removeQueries({ queryKey: api.experienceDetailKey(location, experience.experience) });
    assert.match(render(location), /恢复经验/);
    assert.match(render(location), /历史修订/);
    assert.doesNotMatch(render(location), /纠正经验|撤回经验/);
    assert.match(render(location, false), /历史修订/);
    assert.doesNotMatch(render(location, false), /恢复经验|纠正经验|撤回经验/);
  } finally { client.clear(); }
});

test('the workbench pages older management records and keeps stale ordinary details hidden', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const redacted = { ...experience, conditions: { system: '', version: '', symptom: '' }, recommendation: '', observation: '',
    reason: undefined, independentCount: 0, evidence: [] };
  const first = Array.from({ length: 100 }, (_, index) => ({ ...redacted, experience: `PAGE-ONE-${index}` }));
  const cursor = first.at(-1).experience;
  const older = { ...redacted, experience: 'OLDER-REDACTED' };
  client.setQueryData(api.experienceListKey(location), first);
  client.setQueryData(api.experienceListKey(location, cursor), [older]);
  client.setQueryData(api.experienceDetailKey(location, older.experience), { ...experience, experience: older.experience });
  let stage = 0;
  function Probe() {
    const workbench = elements(ui.ExperienceWorkbench({ ...location, writeEnabled: true })).find(node => node.props.location);
    const tree = workbench.type(workbench.props);
    const nodes = elements(tree);
    const previous = nodes.find(node => node.type === 'button' && node.props.children === '上一页');
    const next = nodes.find(node => node.type === 'button' && node.props.children === '下一页');
    if (stage === 0) {
      assert.equal(previous.props.disabled, true);
      assert.equal(next.props.disabled, false);
      stage++;
      next.props.onClick();
    } else if (stage === 1) {
      assert.equal(previous.props.disabled, false);
      assert.equal(next.props.disabled, true);
      const record = nodes.find(node => node.props.value?.experience === older.experience);
      assert.equal(record.props.value.evidence.length, 0);
      assert.equal(record.props.cursor, cursor);
      stage++;
      previous.props.onClick();
    }
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.equal(stage, 2);
    assert.match(html, /PAGE-ONE-0|当前没有可读取的证据/);
    assert.match(html, /纠正经验.*撤回经验/);
    assert.doesNotMatch(html, /TEST-PROOF|重试超时|OLDER-REDACTED/);
  } finally { client.clear(); }
});

test('the history drawer labels the provenance of each audited revision', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const project = { ...location, projectCode: 'P'.repeat(20) };
  const previous = { ...experience.evidence[0], executionCode: 'X'.repeat(20), source: 'Y'.repeat(20) };
  const causes = ['propose', 'record', 'correct', 'withdraw', 'restore', 'reconcile'];
  const redacted = { ...experience, evidence: [], conditions: { system: '', version: '', symptom: '' }, recommendation: '', observation: '' };
  client.setQueryData(api.experienceListKey(project), [redacted]);
  client.setQueryData(api.experienceHistoryKey(project, experience.experience), causes.map((cause, index) =>
    ({ ...redacted, cause, source: `HISTORY-${index}`, revision: index + 1, evidence: index === 1 ? [previous] : [] })));
  let opened = false;
  function Probe() {
    const scope = elements(ui.ExperienceWorkbench({ ...project, writeEnabled: true })).find(node => node.props.location);
    const record = elements(scope.type(scope.props)).find(node => node.props.value?.experience === experience.experience);
    const tree = record.type(record.props);
    if (!opened) {
      opened = true;
      elements(tree).find(node => node.type === 'button' && node.props.children === '历史修订').props.onClick();
    }
    return tree;
  }
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    for (const label of ['自动提出', '追加实测', '人工纠正', '撤回经验', '恢复经验', '重新核验']) assert.ok(html.includes(label), label);
    assert.ok(html.includes('/projects/' + project.projectCode + '/testing?tab=executions&amp;item=' + previous.executionCode + '&amp;result=' + previous.source));
    assert.equal((html.match(/href=/g) ?? []).length, 1);
  } finally { client.clear(); }
});

test('declining discard keeps an edited experience and its unsaved reason open', t => {
  const previous = globalThis.window;
  const prompts = [];
  globalThis.window = { confirm: message => { prompts.push(message); return false; } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  let edited = false, closed = false;
  function Probe() {
    const editor = ui.ExperienceEditor({ value: experience, operation: 'withdraw', onCancel() { closed = true; } });
    if (!edited) {
      edited = true;
      elements(editor).find(node => node.type === 'textarea').props.onChange({ target: { value: '保留这段原因' } });
    } else {
      elements(editor).find(node => node.type === 'button' && node.props.children === '取消').props.onClick();
    }
    return editor;
  }
  assert.match(renderToStaticMarkup(createElement(Probe)), /保留这段原因/);
  assert.deepEqual(prompts, ['当前经验草稿尚未保存，确定要离开吗？']);
  assert.equal(closed, false);
});

test('a stale editor cannot submit to a newer revision or permission set', () => {
  let stage = 0, calls = 0;
  function Probe() {
    const [, refresh] = useState(0);
    const value = stage < 2 ? experience : { ...experience, revision: 2, source: 'REVISION-2', canManage: false };
    const tree = ui.ExperienceEditor({ value, operation: 'withdraw', onSave: async () => { calls++; }, onCancel() {} });
    const nodes = elements(tree);
    const submit = nodes.find(node => node.type === 'button' && node.props.type === 'submit');
    if (stage === 0) {
      stage++;
      nodes.find(node => node.type === 'textarea').props.onChange({ target: { value: '撤回无效经验' } });
    } else if (stage === 1) {
      assert.equal(submit.props.disabled, false);
      stage++;
      refresh(1);
    } else {
      assert.equal(submit.props.disabled, true);
      tree.props.onSubmit({ preventDefault() {} });
    }
    return tree;
  }
  assert.match(renderToStaticMarkup(createElement(Probe)), /当前修订或权限已变化/);
  assert.equal(calls, 0);
});

test('corrections retain the source witness and recovery can replace expired evidence', () => {
  let stage = 0;
  const saved = [];
  function Correction() {
    const editor = ui.ExperienceEditor({ value: experience, operation: 'correct',
      onSave: async input => { saved.push(input); }, onCancel() {} });
    const fields = elements(editor).filter(node => node.type === 'textarea');
    if (stage === 0) {
      stage++;
      fields[0].props.onChange({ target: { value: '按日志时间重新计算间隔' } });
      fields.at(-1).props.onChange({ target: { value: '对比最新重复执行记录' } });
    } else if (stage === 1) {
      stage++;
      editor.props.onSubmit({ preventDefault() {} });
    }
    return editor;
  }
  renderToStaticMarkup(createElement(Correction));
  assert.equal(saved.length, 1);
  const [{ eventId, ...input }] = saved;
  assert.match(eventId, /^web\.[0-9A-HJKMNP-TV-Z]{20}$/);
  assert.deepEqual(input, { scope: 'project', experience: experience.experience, expectedRevision: 1,
    operation: 'correct', reason: '对比最新重复执行记录', recommendation: '按日志时间重新计算间隔' });
  const recovered = renderToStaticMarkup(createElement(ui.ExperienceEditor, { operation: 'restore',
    value: { ...experience, state: 'withdrawn', evidence: [], conditions: { system: '', version: '', symptom: '' } },
    onSave: async () => {}, onCancel() {} }));
  assert.match(recovered, /恢复经验/);
  assert.match(recovered, /来源编号/);
  assert.doesNotMatch(recovered, /保留原证据/);
});

test('experience history and governance send only the selected project, scope and immutable revision witness', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(url, 'http://fixture.invalid').pathname;
    requests.push([pathname, init.method, JSON.parse(init.body)]);
    const data = pathname.endsWith('/history') ? [experience, { ...experience, source: 'PREVIOUS', revision: 0 }]
      : pathname.endsWith('/read') ? null : { ...experience, source: 'REVISION-2', revision: 2, state: 'withdrawn' };
    return new Response(JSON.stringify({ ok: true, data }), { headers: { 'Content-Type': 'application/json' } });
  };
  const input = { scope: 'project', experience: experience.experience, expectedRevision: experience.revision,
    operation: 'withdraw', reason: '撤回无效经验', eventId: 'withdrawal-fixture' };
  assert.equal((await api.experienceHistory(location, experience.experience)).length, 2);
  assert.equal((await api.manageExperience(location, input)).revision, 2);
  await assert.rejects(api.readExperience(location, experience.experience), { code: 'api_bad_response' });
  await assert.rejects(api.manageExperience({ ...location, scope: 'personal' }, input), { code: 'experience_scope_mismatch' });
  await assert.rejects(api.experienceHistory(location, 'OTHER-EXPERIENCE'), { code: 'api_bad_response' });
  assert.deepEqual(requests, [
    ['/api/projects/PROJECT-A/memory/experiences/history', 'POST', { scope: 'project', experience: experience.experience }],
    ['/api/projects/PROJECT-A/memory/experiences/manage', 'POST', input],
    ['/api/projects/PROJECT-A/memory/experiences/read', 'POST', { scope: 'project', experience: experience.experience }],
    ['/api/projects/PROJECT-A/memory/experiences/history', 'POST', { scope: 'project', experience: 'OTHER-EXPERIENCE' }],
  ]);
});

test('list requests preserve the first-page shape and isolate page caches by scope, project and account', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const bodies = [];
  globalThis.fetch = async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, data: [experience] }), { headers: { 'Content-Type': 'application/json' } });
  };
  const cursor = '0123456789ABCDEFGHJK';
  assert.deepEqual(await api.listExperiences(location), [experience]);
  assert.deepEqual(await api.listExperiences(location, undefined, cursor), [experience]);
  assert.deepEqual(bodies, [{ scope: 'project' }, { scope: 'project', cursor }]);
  assert.deepEqual(api.experienceListKey(location), ['experiences', 'ALICE', 'PROJECT-A', 'project', 'list']);
  assert.deepEqual(api.experienceListKey(location, cursor), [...api.experienceListKey(location), cursor]);
  for (const other of [{ ...location, ownerCode: 'BOB' }, { ...location, projectCode: 'PROJECT-B' }, { ...location, scope: 'personal' }]) {
    assert.notDeepEqual(api.experienceListKey(other, cursor), api.experienceListKey(location, cursor));
  }
});
