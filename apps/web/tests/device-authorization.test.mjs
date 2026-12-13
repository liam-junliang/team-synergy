import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MutationObserver, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, device, consent, errors, i18n;
before(async () => {
  vite = await createSsrServer();
  [device, consent, errors, i18n] = await Promise.all(['DeviceAuthorization.tsx', 'McpConsentWorkspace.tsx', 'apiError.ts', 'i18n.ts']
    .map(file => vite.ssrLoadModule('/src/' + file)));
});
afterEach(() => { onlineManager.setOnline(true); i18n.setLocale('zh-CN', false); });
after(async () => vite?.close());

const user = { code: 'USER-A', account: 'alice', display_name: 'Alice' };
const cli = { user_code: 'ABCD-EFGH', device_name: 'My laptop', client_type: 'cli', platform: 'win32', expires_at: '2099-01-01T00:00:00Z', status: 'pending' };
const request = 'b'.repeat(64);
const mcp = { clientName: 'My assistant', redirectOrigin: 'https://agent.example', requestedTaskWrite: true, requestedPersonalMemory: false, available_agents: [] };
const deviceKey = ['device-authorization', user.code, cli.user_code];
const consentKey = ['mcp-authorization-request', user.code, request];
const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];

function render(client, Component, props = {}) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props)));
}

function fixture(context, isMcp = false, data = isMcp ? mcp : cli) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  context.after(() => client.clear());
  const key = isMcp ? consentKey : deviceKey;
  const Component = isMcp ? consent.McpConsentWorkspace : device.DeviceAuthorization;
  const props = isMcp ? { user, request } : { user, code: cli.user_code };
  client.setQueryData(key, data);
  const query = client.getQueryCache().find({ queryKey: key });
  return { client, key, query, Component, props, html: () => render(client, Component, props) };
}

function mutationState(context, state) {
  const current = MutationObserver.prototype.getCurrentResult;
  context.mock.method(MutationObserver.prototype, 'getCurrentResult', function () {
    return { ...current.call(this), isIdle: false, ...state };
  });
}

function mutationFailure(context, error) {
  mutationState(context, { isError: true, status: 'error', error });
}

function assertClosed(html) {
  assert.doesNotMatch(html, /type="checkbox"|>确认授权<|>Authorize<|My laptop|My assistant|SERVER DETAIL/);
}

function captureDecision({ client, Component, props }) {
  let approve, deny;
  function Probe() {
    const workspace = Component(props);
    const nodes = elements(workspace.type(workspace.props));
    const card = nodes.find(node => node.type === device.DeviceAuthorizationCard);
    if (card) {
      approve = () => card.props.onDecision('approve');
      deny = () => card.props.onDecision('deny');
    } else {
      const form = nodes.find(node => node.type === 'form');
      approve = () => form.props.onSubmit({ preventDefault() {} });
      deny = nodes.find(node => node.type === 'button' && node.props.children === '拒绝').props.onClick;
    }
    return null;
  }
  render(client, Probe);
  return { approve, deny };
}

test('CLI confirmation belongs to the exact account, code and device that were reviewed', () => {
  for (const next of [
    { user: { ...user, code: 'USER-B' } },
    { request: { ...cli, user_code: 'WXYZ-1234' } },
    { request: { ...cli, device_name: 'Another device' } },
    { request: { ...cli, expires_at: '2099-01-01T00:00:01Z' } },
  ]) {
    function Probe() {
      const [changed, setChanged] = useState(false);
      const tree = device.DeviceAuthorizationCard({ request: cli, user, busy: false, ...(changed ? next : {}) });
      if (!changed) {
        elements(tree).find(item => item.props.type === 'checkbox').props.onChange({ target: { checked: true } });
        setChanged(true);
      }
      return tree;
    }
    const html = renderToStaticMarkup(createElement(Probe));
    assert.match(html, /disabled="">确认授权/);
    assert.doesNotMatch(html, /checked=""/);
  }
});

test('CLI rejects a click exactly on the expiry boundary, including a stale deny button', context => {
  let now = Date.parse(cli.expires_at) - 1;
  context.mock.method(Date, 'now', () => now);
  const actions = [];
  function Probe() {
    const tree = device.DeviceAuthorizationCard({ request: cli, user, busy: false, onDecision: action => actions.push(action) });
    const nodes = elements(tree);
    const box = nodes.find(item => item.props.type === 'checkbox');
    if (!box.props.checked) box.props.onChange({ target: { checked: true } });
    else {
      now++;
      for (const button of nodes.filter(item => item.type === 'button')) button.props.onClick();
    }
    return tree;
  }
  renderToStaticMarkup(createElement(Probe));
  assert.deepEqual(actions, []);
});

test('CLI never offers a mismatched code, and accepts the server’s normal spacing and hyphen variants', context => {
  const { client, html } = fixture(context);
  client.setQueryData(deviceKey, { ...cli, user_code: 'abcd efgh' });
  assert.match(html(), /type="checkbox"/);
  client.setQueryData(deviceKey, { ...cli, user_code: '1234-ABCD' });
  assertClosed(html());
  assert.match(html(), /重新输入授权码/);
});

test('CLI does not present an already handled POST as a new request or a successful approval', context => {
  const { html } = fixture(context);
  mutationFailure(context, new errors.ApiError('access_denied', 'SERVER DETAIL', 200));
  assertClosed(html());
  assert.match(html(), /此授权请求已处理。请返回终端查看结果。/);
  assert.doesNotMatch(html(), /授权已完成/);
});

test('CLI terminal requests give the next step without attributing a decision to the current viewer', context => {
  const { client, html } = fixture(context);
  for (const status of ['denied', 'expired', 'approved', 'consumed']) {
    client.setQueryData(deviceKey, { ...cli, status });
    const result = html();
    assertClosed(result);
    assert.doesNotMatch(result, /@alice|ABCD-EFGH|核对终端中的授权码/);
    assert.match(result, /已拒绝|请在终端重新登录|请返回终端继续/);
  }
});

test('MCP consent only offers identities owned by the signed-in user', context => {
  const { html } = fixture(context, true, { ...mcp, available_agents: [
    { owner_user_code: user.code, agent_code: 'OWN', display_name: 'Mine', handle: '@alice/mine' },
    { owner_user_code: 'USER-B', agent_code: 'OTHER', display_name: 'Other', handle: '@bob/other' },
  ] });
  assert.match(html(), /@alice\/mine/);
  assert.doesNotMatch(html(), /OTHER|@bob/);
});

for (const isMcp of [false, true]) {
  const name = isMcp ? 'MCP' : 'CLI';
  test(name + ' remounts the consent state for a new user or request and shows a pending first read', context => {
    const { client, Component, props, key } = fixture(context, isMcp);
    const original = Component(props).key;
    assert.notEqual(original, Component({ ...props, user: { ...user, code: 'USER-B' } }).key);
    assert.notEqual(original, Component({ ...props, request: 'z'.repeat(64), code: '1234-5678' }).key);
    client.removeQueries({ queryKey: key });
    const waiting = render(client, Component, props);
    assertClosed(waiting);
    assert.match(waiting, /role="status"/);
    assert.equal(client.getQueryCache().find({ queryKey: key }).gcTime, 0);
  });

  test(name + ' cannot replay a stale click after a refetch or queue approval for reconnection', async context => {
    const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: {} }));
    for (const change of ['replaced', 'offline', 'invalidated', 'denied']) {
      const state = fixture(context, isMcp);
      const { approve, deny } = captureDecision(state);
      if (change === 'replaced') state.client.setQueryData(state.key, isMcp ? { ...mcp, clientName: 'Changed' } : { ...cli, device_name: 'Changed' });
      if (change === 'invalidated') state.query.invalidate();
      if (change === 'denied') state.query.setState({ status: 'error', error: new errors.ApiError('forbidden', 'SERVER DETAIL', 403) });
      if (change === 'offline') onlineManager.setOnline(false);
      approve();
      deny();
      await setImmediate();
      assert.equal(state.client.isMutating(), 0, change);
      onlineManager.setOnline(true);
      await state.client.resumePausedMutations();
      await setImmediate();
      assert.equal(fetch.mock.callCount(), 0, change);
    }
  });

  test(name + ' permits exactly one decision even if an old button receives a second click', async context => {
    const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: isMcp
      ? { redirectUrl: 'https://agent.example/callback' } : { status: 'approved' } }));
    const { approve, deny } = captureDecision(fixture(context, isMcp));
    approve();
    deny();
    await setImmediate();
    assert.equal(fetch.mock.callCount(), 1);
    const [, init] = fetch.mock.calls[0].arguments;
    assert.equal(init.method, 'POST');
    assert.equal(JSON.parse(init.body).decision, isMcp ? 'allow' : 'approve');
  });

  test(name + ' does not keep the approval form when the account cannot grant access', context => {
    const { html } = fixture(context, isMcp);
    mutationFailure(context, new errors.ApiError(isMcp ? 'mcp_project_forbidden' : 'auth_user_disabled', 'SERVER DETAIL', 403));
    assertClosed(html());
    assert.match(html(), /当前账号无法授权/);
    i18n.setLocale('en-US', false);
    assert.match(html(), /This account cannot authorize/);
  });

  test(name + ' reports a pending denial without claiming that access is being authorized', context => {
    const { html } = fixture(context, isMcp);
    mutationState(context, { isPending: true, status: 'pending', variables: isMcp ? { input: { decision: 'deny' } } : { value: 'deny' } });
    assert.match(html(), /正在提交…/);
    assert.doesNotMatch(html(), /正在授权…|<button(?![^>]*disabled)[^>]*>确认授权</);
    i18n.setLocale('en-US', false);
    assert.match(html(), /Submitting…/);
  });

  test(name + ' clears cached consent on a failed read, gives a safe next step and translates it', context => {
    const { query, html } = fixture(context, isMcp);
    for (const [status, code] of [[403, 'forbidden'], [410, 'http_error'], [200, isMcp ? 'mcp_oauth_request_unavailable' : 'expired_token']]) {
      query.setState({ status: 'error', error: new errors.ApiError(code, 'SERVER DETAIL', status) });
      const output = html();
      assertClosed(output);
      assert.match(output, isMcp ? /返回 Agent 接入/ : /返回 CLI 接入/);
      assert.match(output, isMcp ? /href="\/agent\/fleet\?drawer=connect"/ : /href="\/agent\/fleet\?drawer=connect&amp;setup=local"/);
      assert.doesNotMatch(output, />重试</);
      i18n.setLocale('en-US', false);
      assert.doesNotMatch(html(), /[\u4e00-\u9fff]/);
      i18n.setLocale('zh-CN', false);
    }
    query.setState({ status: 'error', error: new TypeError('SERVER DETAIL') });
    assertClosed(html());
    assert.match(html(), />重试</);
  });

  test(name + ' offline or paused authorization does not expose stale approval controls', context => {
    const { query, html } = fixture(context, isMcp);
    query.setState({ fetchStatus: 'paused' });
    assertClosed(html());
    assert.match(html(), /离线/);
    assert.match(html(), /<button(?![^>]*disabled)[^>]*>重试</);
    query.setState({ fetchStatus: 'idle' });
    onlineManager.setOnline(false);
    assertClosed(html());
    assert.match(html(), /离线/);
  });

  test(name + ' closes the form when a decision fails after the preview is loaded', context => {
    const { html } = fixture(context, isMcp);
    const error = new errors.ApiError(isMcp ? 'mcp_oauth_request_unavailable' : 'expired_token', 'SERVER DETAIL', isMcp ? 404 : 200);
    mutationFailure(context, error);
    assertClosed(html());
    assert.match(html(), isMcp ? /在 Agent 中重新发起连接/ : /请在终端重新登录/);
  });

  test(name + ' uncertain POST results can only be retried by loading the request again', async context => {
    const { client, props, Component } = fixture(context, isMcp);
    const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: isMcp ? mcp : cli }));
    mutationFailure(context, new TypeError('SERVER DETAIL'));
    function Retry() {
      const workspace = Component(props);
      const tree = typeof workspace.type === 'function' ? workspace.type(workspace.props) : workspace;
      const retry = elements(tree).find(item => item.type === 'button' && item.props.children === '重试');
      assert.ok(retry);
      retry.props.onClick();
      return tree;
    }
    assertClosed(render(client, Retry));
    await setImmediate();
    assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init.method ?? 'GET']), [
      [isMcp ? '/api/mcp/oauth/requests/' + request : '/api/auth/device/request?user_code=' + cli.user_code, 'GET'],
    ]);
  });
}
