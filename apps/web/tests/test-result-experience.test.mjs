import assert from 'node:assert/strict';
import { before, after, afterEach, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, api, testing, reader, i18n, network;
before(async () => {
  vite = await createSsrServer();
  [api, testing, reader, i18n, network] = await Promise.all(['experienceApi.ts', 'testing.ts', 'TestExecutions.tsx', 'i18n.ts', 'agentNetworkApi.ts']
    .map(name => vite.ssrLoadModule('/src/' + name)));
});
afterEach(() => i18n.setLocale('zh-CN', false));
after(async () => vite?.close());

const ownerCode = '0'.repeat(20);
const projectCode = '1'.repeat(20);
const location = { ownerCode, projectCode, scope: 'project' };
const result = {
  case_code: '2'.repeat(20), case_revision: 1, result_code: '3'.repeat(20), actual_result: 'The event arrived once.',
  snapshot: { title: 'Missed callback', revision: 1, tags: [], requirement_codes: [], asset_codes: [],
    priority: 'high', method: 'manual', steps: [{ action: 'Replay the last event', expected: 'One notification' }] },
  result: 'pass', report_urls: [], is_outdated: false,
};
const execution = { code: '4'.repeat(20), project_code: projectCode, title: 'Callback QA', environment: 'Checkout', tested_version: '2',
  source: 'manual', counts: { pass: 1 }, created_at: '2026-10-01T00:00:00Z', assets: [], results: [result] };
const draft = { conditions: { system: 'Checkout', version: '2', symptom: 'Missed callback' },
  recommendation: 'Replay the last event', observation: result.actual_result,
  evidence: [{ kind: 'test_result', source: result.result_code, quote: result.actual_result }] };
const known = { ...draft, experience: '5'.repeat(20), scope: 'project', revision: 2, source: '6'.repeat(20), state: 'clue',
  independentCount: 1, evidence: [{ ...draft.evidence[0], source: '7'.repeat(20), outcome: 'support' }] };
const target = { experience: known.experience, expectedRevision: known.revision };
const recorded = { ...known, independentCount: 2, revision: 3, state: 'verified',
  evidence: [...known.evidence, { ...draft.evidence[0], outcome: 'support' }] };
const success = data => Response.json({ ok: true, data });

test('a pass can draft a project experience with the result code and original conditions, without clipping evidence', () => {
  assert.deepEqual(testing.testExperienceDraft(execution, result), draft);
  for (const patch of [{ is_outdated: true }, { result: 'not_run' }, { result: 'fail' }, { result: 'blocked' }, { actual_result: '  ' },
    { result_code: 'CASE' }, { actual_result: 'x'.repeat(601) }, { case_revision: 2 },
    { snapshot: { ...result.snapshot, steps: [] } }, { snapshot: { ...result.snapshot, steps: [...result.snapshot.steps, ...result.snapshot.steps] } },
    { snapshot: { ...result.snapshot, steps: [{ action: 'x'.repeat(801) }] } }]) {
    assert.equal(testing.testExperienceDraft(execution, { ...result, ...patch }), undefined);
  }
  assert.equal(testing.testExperienceDraft({ ...execution, environment: 'x'.repeat(101) }, result), undefined);
});

test('test results offer a review only after same-account project write preflight, including English', t => {
  function render(canWrite, allowed, project = projectCode, actor = ownerCode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    t.after(() => client.clear());
    client.setQueryData(api.experiencePreflightKey(actor, project), { allowed, serviceEnabled: allowed });
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(reader.TestExecutionReader, { ownerCode, canWrite, execution })));
  }
  const zh = render(true, true);
  assert.ok(zh.includes(result.result_code));
  assert.match(zh, /整理为项目经验/);
  for (const html of [render(false, true), render(true, false), render(true, true, 'P2'), render(true, true, projectCode, 'U2')]) {
    assert.doesNotMatch(html, /整理为项目经验/);
  }
  i18n.setLocale('en-US', false);
  const en = render(true, true);
  assert.ok(en.includes(i18n.t('整理为项目经验')));
  assert.doesNotMatch(en, /整理为项目经验/);
});

test('a duplicate is never a save receipt, the next explicit write appends to the reviewed revision', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push([path, JSON.parse(init.body)]);
    return success(path.endsWith('/propose') ? known : recorded);
  });
  const event = api.newExperienceEventId();
  await assert.rejects(api.saveTestExperience(location, draft, event), { code: 'memory_experience_duplicate', existingExperience: known.experience });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['/api/projects/' + projectCode + '/memory/experiences/propose', { ...draft, scope: 'project', eventId: event }]);
  const result = await api.saveTestExperience(location, draft, event + '.append', target);
  assert.equal(result.independentCount, 2);
  assert.deepEqual(calls[1], ['/api/projects/' + projectCode + '/memory/experiences/outcome',
    { ...target, eventId: event + '.append', scope: 'project', outcome: 'support', observation: draft.observation, evidence: draft.evidence }]);
  await assert.rejects(api.saveTestExperience({ ...location, scope: 'personal' }, draft, event), { code: 'experience_scope_mismatch' });
  assert.equal(calls.length, 2);
});

test('a paused recall receipt must be checked against the readable project evidence before reporting success', async t => {
  let value = recorded;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return url.endsWith('/read') ? success(value) : success({ experience: known.experience, source: known.source, scope: 'project', revision: 3, recallPaused: true });
  });
  const saved = await api.saveTestExperience(location, draft, 'A');
  assert.equal(saved.recallPaused, true);
  assert.equal(saved.experience, known.experience);
  assert.deepEqual(calls[1][1], { experience: known.experience, scope: 'project' });
  value = known;
  await assert.rejects(api.saveTestExperience(location, draft, 'B'), { code: 'memory_experience_duplicate' });
  await assert.rejects(api.saveTestExperience(location, draft, 'C', target), { code: 'memory_experience_evidence_invalid' });
  value = { ...recorded, recommendation: 'Do something else' };
  await assert.rejects(api.saveTestExperience(location, draft, 'D'), { code: 'memory_experience_revision_conflict' });
  value = { ...recorded, scope: 'personal' };
  await assert.rejects(api.saveTestExperience(location, draft, 'E'), { code: 'api_bad_response' });
});

test('only a well-formed duplicate response exposes a project experience reference', async t => {
  let code, status, experience;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error: { code, message: 'Review', details: { experience, other: 'ignored' } } }, { status }));
  for ([code, status, experience] of [['memory_experience_duplicate', 409, known.experience],
    ['memory_experience_duplicate', 409, '../unrelated'], ['memory_experience_duplicate', 403, known.experience], ['other', 409, known.experience]]) {
    await assert.rejects(network.adoptThreadConclusion('TEST', { target: 'experience', experience: draft }), error => {
      assert.equal(error.code, code);
      assert.equal(error.existingExperience, code === 'memory_experience_duplicate' && status === 409 && experience === known.experience ? experience : undefined);
      assert.equal(error.details, undefined);
      return true;
    });
  }
});

test('appending needs a fresh matching project claim and sends the exact reviewed head only after a click', async t => {
  const { ExperienceAppendDialog } = await vite.ssrLoadModule('/src/ExperienceReview.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => client.clear());
  const requests = [];
  function show(value, extra = {}) {
    client.setQueryData([...api.experienceDetailKey(location, known.experience), 'review'], value);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(ExperienceAppendDialog, { location, code: known.experience, draft, onClose() {}, clearError() {},
        onConfirm: next => requests.push(next), pending: false, ...extra })));
  }
  assert.match(show(known), /确认追加证据/);
  assert.match(show({ ...known, recommendation: 'A corrected recommendation' }), /原有条件或建议已变更/);
  assert.match(show(known, { error: new ApiError('memory_experience_revision_conflict', 'Changed', 409) }), /核对最新修订/);
  assert.equal(requests.length, 0);
  const normalized = { ...known, conditions: { ...known.conditions, system: ' CHECKOUT ' } };
  assert.equal(api.matchesExperience(normalized, draft), true);
  assert.equal(api.matchesExperience({ ...known, scope: 'personal' }, draft), false);
  assert.equal(api.matchesExperience({ ...known, state: 'withdrawn' }, draft), false);
  assert.equal(api.matchesExperience({ ...known, recommendation: 'Check again' }, draft), false);
  assert.equal(api.matchesExperience({ ...known, conditions: { ...known.conditions, version: '3' } }, draft), false);
});

test('an adopted project receipt links to this exact experience and never carries the private thread', async t => {
  const { AgentCollabContext } = await vite.ssrLoadModule('/src/AgentCollabContext.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  t.after(() => client.clear());
  const thread = { thread_code: '8'.repeat(20), visibility: 'public', project_code: projectCode, linked_requirements: [],
    topology: { nodes: [], edges: [] }, adopted_targets: ['experience'], can_viewer_adopt: true,
    messages: [{ kind: 'system_event', protocol_meta: 'adopt.experience.saved', artifact_code: known.experience }] };
  const privateThread = { ...thread, thread_code: '9'.repeat(20), visibility: 'private', project_code: null,
    messages: [], adopted_targets: [], excerpt_published_thread_code: thread.thread_code, can_viewer_adopt: false };
  client.setQueryData(['agent-collab', ownerCode, 'excerpt', thread.thread_code], thread);
  for (const entry of [thread, privateThread]) {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AgentCollabContext, {
      thread: entry, userCode: ownerCode, onHighlight() {}, refresh: async () => {},
    })));
    const href = html.match(/href="(\/agent\/memory[^"]+)"/)?.[1];
    assert.ok(href);
    const params = new URL(href.replaceAll('&amp;', '&'), 'https://example.test').searchParams;
    assert.equal(params.get('project'), projectCode);
    assert.equal(params.get('experience'), known.experience);
    assert.equal(params.get('memory_view'), 'experiences');
    assert.doesNotMatch(href, /99999999999999999999/);
  }
});
