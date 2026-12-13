import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

test('the experience dialog promotes an existing receipt with the conditions and original evidence entered by the user', async t => {
  const vite = await createSsrServer();
  t.after(() => vite.close());
  const { AgentCollabContext } = await vite.ssrLoadModule('/src/AgentCollabContext.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => client.clear());
  const receipt = { kind: 'system_event', protocol_meta: 'adopt.experience', content: 'Callback review', artifact_code: 'CURATION' };
  const thread = { thread_code: 'THREAD', visibility: 'public', project_code: 'PROJECT', linked_requirements: [],
    topology: { nodes: [], edges: [] }, adopted_targets: ['experience'], messages: [receipt],
    can_viewer_adopt: true, can_viewer_propose_experience: true };
  const saved = { ...thread, messages: [receipt, { kind: 'system_event', protocol_meta: 'adopt.experience.saved', artifact_code: 'EXPERIENCE' }] };
  const evidence = [{ kind: 'test_result', source: '1'.repeat(20), quote: 'Timeout cleared' }];
  const fields = new FormData();
  for (const [key, value] of Object.entries({ summary: 'Review', system: 'Checkout API', version: '42',
    symptom: 'Callback timed out', recommendation: 'Increase timeout', observation: 'Timeout cleared' })) fields.set(key, value);
  t.mock.method(globalThis, 'FormData', function () { return fields; });
  const transport = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, data: saved })));
  let refreshDetail, focusReceipt;
  const props = { userCode: 'OWNER', onHighlight() {}, refresh: async detail => { refreshDetail = detail; } };

  let stage = 0;
  function FillDialog({ dialog }) {
    const content = dialog.type({ ...dialog.props, onClose: saved => { focusReceipt = saved; } });
    const nodes = elements(content);
    if (stage++ === 0) {
      nodes.find(node => node.props.evidence)?.props.onChange(evidence);
    } else if (stage === 2) {
      nodes.find(node => node.type === 'form').props.onSubmit({ preventDefault() {}, currentTarget: {} });
    }
    return content;
  }
  function OpenDialog() {
    const context = AgentCollabContext({ ...props, thread });
    const nodes = elements(context);
    const dialog = nodes.find(node => node.props.target === 'experience');
    if (dialog) return createElement(FillDialog, { dialog });
    nodes.find(node => node.props.label === '补充证据并存入经验库').props.onClick();
    return context;
  }
  const render = element => renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
  const form = render(createElement(OpenDialog));
  for (const name of ['system', 'version', 'symptom', 'recommendation', 'observation']) assert.match(form, new RegExp('name="' + name + '"'));
  assert.match(form, /来源编号/);
  assert.match(form, /原文引用/);
  assert.doesNotMatch(form, /仅提交摘要供整理/);
  await setImmediate();
  assert.equal(transport.mock.callCount(), 1);
  const [url, init] = transport.mock.calls[0].arguments;
  assert.equal(url, '/api/agent-collab/threads/THREAD/adopt');
  assert.deepEqual(JSON.parse(init.body), { target: 'experience', summary: 'Review', experience: {
    conditions: { system: 'Checkout API', version: '42', symptom: 'Callback timed out' }, recommendation: 'Increase timeout', observation: 'Timeout cleared', evidence,
  } });
  assert.deepEqual(refreshDetail, saved);
  assert.equal(focusReceipt, true, 'only a completed experience submission requests focus for the receipt link');
  assert.match(render(createElement(AgentCollabContext, { ...props, thread: saved })), /已存入项目经验 EXPERIENCE/);
  const linked = { ...thread, linked_requirements: [{ requirement_code: 'REQ-17', title: 'Callback retry' }] };
  const linkedView = render(createElement(AgentCollabContext, { ...props, thread: linked }));
  assert.match(linkedView, /href="\/projects\/PROJECT\/requirements\?tab=checklist&amp;requirement=REQ-17&amp;from_thread=THREAD"/);
});

test('private excerpts disambiguate same names, reset the destination across scopes and publish only the reviewed selection', async t => {
  const vite = await createSsrServer();
  t.after(() => vite.close());
  const { AgentCollabContext } = await vite.ssrLoadModule('/src/AgentCollabContext.tsx');
  const { agentCollabKey } = await vite.ssrLoadModule('/src/agentNetworkApi.ts');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  t.after(() => client.clear());
  const key = agentCollabKey('MEMBER');
  const project = { name: 'Checkout', code: 'P', team_name: 'East', role: 'member', status: 'active' };
  const second = { ...project, code: 'Q', team_name: 'West' };
  client.setQueryData([...key, 'publish-projects'], [project, second, { ...project, code: 'V', team_name: 'View only', role: 'viewer' }]);
  const items = ['T1', 'T2'].map(code => ({ title: 'Ship', code }));
  for (const code of ['P', 'Q']) client.setQueryData([...key, 'destinations', 'task', code], items);
  client.setQueryData([...key, 'destinations', 'topic', 'Q'], ['R1', 'R2'].map(code => ({ title: 'Ship', code })));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([url, JSON.parse(init.body)]);
    return Response.json({ ok: true, data: { thread_code: 'PUBLIC', project_code: 'Q', visibility: 'public', topic_code: 'R2' } });
  });
  const thread = { thread_code: 'PRIVATE', visibility: 'private', topology: { nodes: [], edges: [] }, linked_requirements: [],
    can_viewer_publish_excerpt: true, messages: [{ content: 'Must stay private' }] };
  let step = 0;
  function Prepare({ dialog }) {
    const form = dialog.type(dialog.props);
    const fields = elements(form);
    const field = name => fields.find(node => node.props.name === name).props;
    const set = (name, value) => field(name).onChange({ target: { value } });
    const send = () => form.props.onSubmit({ preventDefault() {} });
    if (step === 0) {
      const html = fields.filter(node => node.type === 'option').map(node => [node.props.children].flat().join('')).join('|');
      for (const expected of ['East', 'West', 'Checkout · P', 'Checkout · Q', 'Ship · T1', 'Ship · T2']) assert.ok(html.includes(expected), expected);
      assert.doesNotMatch(html, /View only|Must stay private/);
      set('summary', 'Approved text');
      set('destination', 'T2');
    } else if (step === 1) {
      assert.equal(form.props.submitDisabled, false);
      set('project', 'Q');
    } else if (step === 2) {
      assert.equal(field('destination').value, '');
      assert.equal(form.props.submitDisabled, true);
      assert.equal(field('summary').value, 'Approved text');
      send();
      set('destination', 'T1');
    } else if (step === 3) {
      set('destinationKind', 'topic');
    } else if (step === 4) {
      assert.equal(field('destination').value, '');
      assert.equal(form.props.submitDisabled, true);
      set('destination', 'R2');
    } else if (step === 5) {
      assert.equal(form.props.submitDisabled, false);
      send();
    }
    step++;
    return form;
  }
  function Open() {
    const context = AgentCollabContext({ project, thread, userCode: 'MEMBER', onHighlight() {}, refresh: async () => {} });
    const nodes = elements(context);
    const dialog = nodes.find(node => node.props.onPublished);
    if (dialog) return createElement(Prepare, { dialog });
    nodes.find(node => node.props.label?.includes('摘录')).props.onClick();
    return context;
  }
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Open)));
  assert.match(html, /West[^]*Checkout · Q[^]*Ship · R2/);
  assert.doesNotMatch(html, /Must stay private/);
  await setImmediate();
  assert.deepEqual(requests, [['/api/agent-collab/threads/PRIVATE/publish-excerpt',
    { project_code: 'Q', topic_code: 'R2', summary_markdown: 'Approved text', citations: [] }]]);
});
