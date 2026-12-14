import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, admin, api, web, ui, i18n;
const originalFetch = globalThis.fetch;
const snapshot = {
  provider: 'openai-compatible', source: 'admin', enabled: true, revision: 8,
  base_url: 'https://gateway.example/tenant/v1', model: 'chat/v2', json_mode: true, has_key: true,
};
const base = '/api/admin/settings/memory-model';

before(async () => {
  vite = await createSsrServer();
  [admin, api, web, ui, i18n] = await Promise.all(['AdminWorkspace.tsx', 'adminApi.ts', 'api.ts', 'MemoryModelSettings.tsx', 'i18n.ts']
    .map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => vite?.close());
afterEach(() => {
  i18n.setLocale('zh-CN', false);
  web.clearWebSession();
  globalThis.fetch = originalFetch;
});

function settingsPage(accountCode, current = snapshot, isSystemAdmin = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(api.adminMemoryModelKey('A'), current);
  client.setQueryData(['admin-settings'], { revision: 0 });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(admin.AdminWorkspace, { tab: 'settings', accountCode, isSystemAdmin })));
  } finally { client.clear(); }
}

test('only the active administrator sees their gateway, alongside platform and CLI settings', () => {
  const html = settingsPage('A', { ...snapshot, api_key: 'never-render' });
  for (const text of ['记忆已启用', '管理员配置', 'chat/v2', 'API 密钥', '查询模型', '手动输入', '测试连接', 'JSON 模式', '恢复环境配置', '平台访问地址', 'CLI 安装包']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /type="password"[^>]*autoComplete="new-password"/i);
  assert.doesNotMatch(html, /never-render|type="password"[^>]*value=/);
  for (const other of [settingsPage('B'), settingsPage(''), settingsPage('A', snapshot, false)]) {
    assert.doesNotMatch(other, /gateway\.example\/tenant|chat\/v2|查询模型/);
  }
});

test('a paused local provider is labelled and only opt-in compatible gateways are drafted', () => {
  const html = settingsPage('A', { ...snapshot, source: 'environment', enabled: false, provider: 'ollama',
    has_key: false, base_url: 'http://127.0.0.1:11434', model: 'local:legacy' });
  assert.match(html, /部署环境配置/);
  assert.match(html, /Ollama/);
  assert.match(html, /记忆已暂停/);
  assert.match(html, /TSP_MEMORY_ENABLED=1/);
  assert.doesNotMatch(html, /127\.0\.0\.1|value="local:legacy"|恢复环境配置/);
});

test('admin gateway copy, including diagnostics and confirmations, has English translations', () => {
  const source = readFileSync(new URL('../src/MemoryModelSettings.tsx', import.meta.url), 'utf8');
  for (const match of source.matchAll(/'([^'\n]*[\u4e00-\u9fff][^'\n]*)'/g)) assert.ok(i18n.englishMessages[match[1]], match[1]);
  i18n.setLocale('en-US', false);
  const html = settingsPage('A');
  for (const text of ['Memory model', 'Gateway URL', 'API key', 'Test connection', 'List models', 'Save model settings']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /[\u4e00-\u9fff]/u);
});

function mockApi() {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (url === '/api/auth/web/session') return Response.json({ ok: true, data: {
      user: { code: 'A', account: 'admin', is_system_admin: true }, csrf_token: 'fake-csrf',
    } });
    requests.push({ url, init, body: init.body && JSON.parse(init.body) });
    const data = url === base + '/models' ? { models: ['chat/v2'] } : url === base + '/test' ? { ok: true } : { ...snapshot, api_key: 'unexpected' };
    return Response.json({ ok: true, data });
  };
  return requests;
}

test('gateway requests use session ownership, CSRF, no-store and never cache a key in returned settings', async () => {
  const requests = mockApi();
  await web.restoreWebSession();
  const { signal } = new AbortController();
  const draft = { base_revision: 8, base_url: snapshot.base_url, api_key: 'test-only', json_mode: false };
  const selected = { ...draft, model: 'chat/v2' };
  assert.deepEqual(await api.getAdminMemoryModel(signal), snapshot);
  assert.deepEqual(await api.listAdminMemoryModels(draft, signal), { models: ['chat/v2'] });
  assert.deepEqual(await api.testAdminMemoryModel(selected, signal), { ok: true });
  assert.deepEqual(await api.saveAdminMemoryModel(selected, signal), snapshot);
  assert.deepEqual(await api.saveAdminMemoryModel({ base_revision: 8, reset: true }, signal), snapshot);
  assert.deepEqual(requests.map(({ url, init, body }) => [url, init.method ?? 'GET', body]), [
    [base, 'GET', undefined], [base + '/models', 'POST', draft], [base + '/test', 'POST', selected],
    [base, 'PUT', selected], [base, 'PUT', { base_revision: 8, reset: true }],
  ]);
  for (const { init } of requests) {
    assert.equal(init.signal, signal);
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.get('X-TSP-Expected-User'), 'A');
    assert.equal(init.headers.get('X-CSRF-Token'), init.method ? 'fake-csrf' : null);
  }
});

// Walk successive synchronous form renders as in admin-workspace.test.mjs. The ref models an uncontrolled DOM input.
function editForm(...steps) {
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  const password = { value: '' };
  function Probe() {
    const [index, advance] = useState(0);
    const view = ui.MemoryModelForm({ current: snapshot, saved: null, onEdit() {}, onReload() {}, onSaved() {} });
    const nodes = elements(view);
    const input = type => nodes.find(node => node.type === 'input' && node.props.type === type).props;
    input('password').ref.current = password;
    const button = label => nodes.find(node => node.type === 'button' && node.props.children === label)?.props;
    if (steps[index]) {
      steps[index]({ input, button, password, submit: () => view.props.onSubmit({ preventDefault() {} }), busy: view.props['aria-busy'] });
      advance(index + 1);
    }
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
}

test('changing a gateway path clears the typed key and selected ID before discovery, and blocks simultaneous requests', async () => {
  const requests = mockApi();
  editForm(
    ({ password, input }) => { password.value = 'test-only'; input('password').onChange({ target: password }); },
    ({ input }) => input('url').onChange({ target: { value: 'https://gateway.example/other/v1' } }),
    ({ password, input, button }) => {
      assert.equal(password.value, '');
      assert.equal(input('text').value, '');
      assert.equal(button('移除密钥'), undefined);
      assert.ok(button('测试连接').disabled);
      button('查询模型').onClick();
      button('查询模型').onClick();
    },
    ({ busy, button }) => { assert.equal(busy, true); assert.ok(button('恢复环境配置').disabled); },
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, base + '/models');
  assert.deepEqual(requests[0].body, { base_revision: 8, base_url: 'https://gateway.example/other/v1', api_key: null, json_mode: true });
  await new Promise(resolve => setImmediate(resolve));
});

test('unchanged gateways retain a key by omission, removal needs confirmation and reset sends no draft', async () => {
  const requests = mockApi();
  editForm(({ button }) => button('测试连接').onClick());
  assert.equal(requests[0].url, base + '/test');
  assert.equal('api_key' in requests[0].body, false);
  editForm(
    ({ button }) => button('移除密钥').onClick(),
    ({ button, submit }) => { assert.ok(button('撤销移除')); submit(); },
    ({ button }) => { assert.equal(requests.length, 1); button('确认保存').onClick(); },
  );
  assert.equal(requests[1].body.api_key, null);
  assert.equal(requests[1].body.base_revision, 8);
  editForm(
    ({ password, input }) => { password.value = 'test-only'; input('password').onChange({ target: password }); },
    ({ button }) => button('恢复环境配置').onClick(),
    ({ button }) => { assert.equal(requests.length, 2); button('确认恢复').onClick(); },
  );
  assert.deepEqual(requests[2].body, { reset: true, base_revision: 8 });
  await new Promise(resolve => setImmediate(resolve));
});
