import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

test('the experience dialog promotes an existing receipt with the conditions and original evidence entered by the user', async t => {
  const vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false } });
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
  let refreshDetail;
  const props = { userCode: 'OWNER', onHighlight() {}, refresh: async detail => { refreshDetail = detail; } };

  let stage = 0;
  function FillDialog({ dialog }) {
    const content = dialog.type(dialog.props);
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
  assert.match(render(createElement(AgentCollabContext, { ...props, thread: saved })), /已存入项目经验 EXPERIENCE/);
});
