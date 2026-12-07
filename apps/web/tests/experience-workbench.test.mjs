import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';

let vite, ui, api;
before(async () => {
  vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false } });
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
  const causes = ['propose', 'record', 'correct', 'withdraw', 'restore', 'reconcile'];
  const redacted = { ...experience, evidence: [], conditions: { system: '', version: '', symptom: '' }, recommendation: '', observation: '' };
  client.setQueryData(api.experienceListKey(location), [redacted]);
  client.setQueryData(api.experienceHistoryKey(location, experience.experience), causes.map((cause, index) =>
    ({ ...redacted, cause, source: `HISTORY-${index}`, revision: index + 1 })));
  let opened = false;
  function Probe() {
    const scope = elements(ui.ExperienceWorkbench({ ...location, writeEnabled: true })).find(node => node.props.location);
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
  } finally { client.clear(); }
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
  assert.match(eventId, /^[A-Za-z0-9-]+$/);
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
