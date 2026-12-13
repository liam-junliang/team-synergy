import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider, dehydrate } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, guide, ApiError, setLocale;
before(async () => {
  vite = await createSsrServer();
  ({ RemoteMcpConnectionGuide: guide } = await vite.ssrLoadModule('/src/RemoteMcpConnectionGuide.tsx'));
  ({ ApiError } = await vite.ssrLoadModule('/src/apiError.ts'));
  ({ setLocale } = await vite.ssrLoadModule('/src/i18n.ts'));
});
beforeEach(() => setLocale('zh-CN', false));
after(() => vite?.close());

const configKey = ['platform-client-config'];
const listKey = ['remote-mcp-connections', 'U'];
const config = { remote_mcp_url: 'https://workspace.example/connector' };
const project = { code: 'PR-1', name: 'Billing', status: 'active' };
const agent = { agent_code: 'A-1', handle: '@owner/helper', display_name: 'Helper', shared_project_codes: ['PR-1', 'PR-2'] };
const props = { accountCode: 'U', target: { account: 'owner', agent, project }, projects: [project, { ...project, name: 'Store', code: 'PR-2' }] };
const grant = { code: 'G', name: 'Trusted host', projectCode: null, agentCode: 'A-1', credentialType: 'manual', expiresAt: '2099-01-01T00:00:00Z', revokedAt: null };
const issued = { connection: grant, token: 'fixture-credential-once' };
const options = { allowTaskWrite: false, allowWorkspaceWrite: false, allowPersonalMemory: false, allowPersonalExperienceWrite: false, allowProjectExperienceWrite: false, allowPersonalPlugins: false };
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const open = ({ button }) => button('为此分身手动接入').onClick();
const issue = ({ dialog }) => dialog.props.onCreated(issued);
const fail = (client, queryKey, status) => client.getQueryCache().find({ queryKey }).setState({
  status: 'error', error: new ApiError(status === 403 ? 'access_forbidden' : 'unavailable', 'error', status),
});

function scenario(t, draw, steps = [], seed = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  if (seed) {
    client.setQueryData(configKey, config);
    client.setQueryData(listKey, []);
  }
  let index = 0;
  function Probe() {
    const [, render] = useState(0);
    const tree = draw();
    const all = nodes(tree);
    const find = type => all.find(node => node.type === type || node.type?.name === type);
    steps[index++]?.({
      client, find, all, dialog: find('CreateRemoteMcpDialog'),
      button: label => all.find(node => node.type === 'button' && node.props.children === label)?.props,
      submit: () => find('form').props.onSubmit({ preventDefault() {} }),
    });
    if (index < steps.length) render(index);
    return tree;
  }
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  assert.ok(index >= steps.length);
  assert.doesNotMatch(JSON.stringify(dehydrate(client)), /fixture-credential-once/);
  return html;
}

test('浏览器 OAuth 优先，手动接入收在高级设置，说明分身目前全部共享范围和私有状态', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('no request until explicit submission'));
  const html = scenario(t, () => guide(props), [open]);
  assert.match(html, /OAuth[\s\S]*<details[^>]*><summary[^>]*>高级接入/);
  assert.match(html, /Billing[\s\S]*Store/);
  assert.match(html, /可信宿主/);
  assert.match(html, /生成分身凭据/);
  assert.match(html, /读取已共享项目/);
  assert.match(html, /收发协作消息/);
  assert.match(html, /管理项目/);
  assert.doesNotMatch(html, /Bearer|fixture-credential-once|仅限项目|管理团队和项目/);
  const personal = { ...props, target: { agent: { ...agent, shared_project_codes: [] } } };
  const own = scenario(t, () => guide(personal), [open]);
  assert.match(own, /尚未共享给任何项目/);
  assert.doesNotMatch(own, /Billing|Store|已共享给 <|仅限项目/);
  setLocale('en-US', false);
  const english = scenario(t, () => guide(personal), [({ button }) => button('Connect this agent manually').onClick()]);
  assert.match(english, /not shared with any project/i);
  assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('没有配置、未读到授权列表、分身已撤销或身份暂停时无法新建，空列表可新建', t => {
  const blocked = ({ button, dialog }) => {
    assert.ok(!button('为此分身手动接入') || button('为此分身手动接入').disabled === true);
    assert.equal(dialog, undefined);
  };
  scenario(t, () => guide(props), [
    step => { blocked(step); step.client.setQueryData(configKey, config); },
    step => { blocked(step); fail(step.client, listKey, 503); },
    step => { blocked(step); step.client.setQueryData(listKey, []); },
    open,
  ], false);
  for (const extra of [{ identityPaused: true }, { target: { agent: { ...agent, revoked_at: '2026-01-01' } } },
    { target: { project, agent: { ...agent, shared_project_codes: [] } } }]) scenario(t, () => guide({ ...props, ...extra }), [blocked]);
});

test('提交只发一次无缓存请求，手动接入使用 agentCode，项目只作为验证上下文，账号连接不绑定分身', async t => {
  let result = issued;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: result }));
  const received = [];
  for (const agentBound of [true, false]) {
    let form;
    scenario(t, () => guide(agentBound ? props : { accountCode: 'U' }), [
      agentBound ? open : ({ button }) => button('新建连接').onClick(),
      ({ dialog }) => { form = dialog; },
    ]);
    result = agentBound ? issued : { ...issued, connection: { ...grant, agentCode: undefined } };
    scenario(t, () => form.type({ ...form.props, onCreated: value => received.push(value) }), [
      ({ find }) => {
        assert.equal(!!find('McpPermissionFields').props.agentBound, agentBound);
        find('input').props.onChange({ target: { value: '  Trusted host ' } });
      },
      ({ submit }) => { submit(); submit(); },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(received.at(-1)?.token, issued.token);
    assert.equal(received.at(-1).connection.agentCode, result.connection.agentCode);
  }
  assert.equal(fetch.mock.callCount(), 2);
  for (const [index, { arguments: [url, init] }] of fetch.mock.calls.entries()) {
    assert.equal(url, '/api/account/mcp-connections');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { name: 'Trusted host', ...options, ...(index === 0 ? { agentCode: agent.agent_code } : {}) });
  }
});

test('身份不符、范围不符、已撤销、令牌为空和暂停期间的提交都不会交付凭据', async t => {
  let result, form;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: result }));
  scenario(t, () => guide(props), [open, ({ dialog }) => { form = dialog; }]);
  const received = [];
  for (const patch of [{ agentCode: undefined }, { agentCode: 'OTHER' }, { projectCode: project.code }, { revokedAt: '2026-01-01' }, {}, null]) {
    result = patch ? { connection: { ...grant, ...patch }, token: Object.keys(patch).length ? issued.token : '' } : issued;
    scenario(t, () => form.type({ ...form.props, paused: patch === null, onCreated: value => received.push(value) }), [
      ({ find }) => find('input').props.onChange({ target: { value: 'DSH' } }),
      ({ submit }) => submit(),
    ]);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(fetch.mock.callCount(), 5);
  assert.deepEqual(received, []);
});

test('账号级连接弹窗在配置刷新暂时失败时保持挂载，暂停提交并允许重试', t => {
  const html = scenario(t, () => guide({ accountCode: 'U' }), [
    ({ button }) => button('新建连接').onClick(),
    ({ dialog, client }) => { assert.ok(dialog); fail(client, configKey, 503); },
    ({ dialog }) => { assert.ok(dialog); assert.equal(dialog.props.paused, true); },
  ]);
  assert.match(html, /role="dialog"[\s\S]*重新同步/);
});

test('503 刷新失败或分身状态待核对时保留同一份凭据，只允许复制，恢复后不重发', t => {
  for (const key of [configKey, listKey, null]) {
    let identityPaused = false;
    const html = scenario(t, () => guide({ ...props, identityPaused }), [
      open, issue,
      ({ client }) => { if (key) fail(client, key, 503); else identityPaused = true; },
      ({ dialog, button }) => {
        assert.equal(dialog.props.paused, true);
        assert.ok(!button('为此分身手动接入') || button('为此分身手动接入').disabled === true);
        assert.equal(dialog.props.created.token, issued.token);
      },
    ]);
    assert.equal(html.split(issued.token).length - 1, 1);
    assert.ok(html.includes('<code>' + issued.token + '</code>'));
    assert.match(html, /DSH[\s\S]*复制原始令牌/);
    assert.match(html, /复制授权头/);
    assert.doesNotMatch(html, /Bearer|生成分身凭据/);
  }
});

test('关闭、切换账号或分身、替换服务地址、权限硬拒绝和撤销都会清除凭据，迟到的响应不能重新打开', t => {
  const actions = [
    ({ dialog }) => dialog.props.onClose(),
    ({ client, input }) => { client.setQueryData([listKey[0], 'OTHER'], []); input.accountCode = 'OTHER'; },
    ({ input }) => { input.target = { agent: { ...agent, agent_code: 'OTHER' } }; },
    ({ client }) => client.setQueryData(configKey, { remote_mcp_url: 'https://other.example/mcp' }),
    ({ client }) => fail(client, configKey, 403),
    ({ client }) => fail(client, listKey, 403),
    ({ client }) => client.setQueryData(listKey, [{ ...grant, revokedAt: '2026-12-01' }]),
    ({ client }) => client.setQueryData(listKey, [{ ...grant, agentCode: 'OTHER' }]),
    ({ client }) => client.setQueryData(listKey, [{ ...grant, expiresAt: '2000-01-01' }]),
  ];
  for (const invalidate of actions) {
    const input = { ...props };
    let late;
    const html = scenario(t, () => guide(input), [
      open, step => { late = step.dialog.props.onCreated; issue(step); },
      step => invalidate({ ...step, input }),
      ({ client, dialog }) => {
        assert.equal(dialog, undefined);
        Object.assign(input, props);
        client.setQueryData(configKey, config);
        client.setQueryData(listKey, []);
      },
      step => { assert.equal(step.dialog, undefined); open(step); },
      () => late(issued),
      ({ dialog }) => assert.equal(dialog.props.created, undefined),
    ]);
    assert.doesNotMatch(html, /fixture-credential-once|复制原始令牌/);
  }
});

test('恢复同步后只在明确复制时写入剪贴板，DSH 令牌与完整请求头分开', t => {
  const clipboard = [];
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => clipboard.push(text) } } });
  t.after(() => navigator ? Object.defineProperty(globalThis, 'navigator', navigator) : delete globalThis.navigator);
  let form;
  scenario(t, () => guide(props), [
    open, issue,
    ({ client }) => fail(client, listKey, 503),
    ({ dialog, client }) => { assert.ok(dialog.props.paused); client.setQueryData(listKey, [grant]); },
    ({ dialog }) => { form = dialog; assert.equal(dialog.props.paused, false); },
  ]);
  const buttons = [];
  setLocale('en-US', false);
  const html = scenario(t, () => form.type(form.props), [
    ({ all }) => buttons.push(...all.filter(node => ['Copy raw token', 'Copy authorization header'].includes(node.props.copyLabel))),
  ]);
  assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
  assert.deepEqual(clipboard, []);
  assert.equal(buttons.length, 2);
  for (const command of buttons) scenario(t, () => command.type(command.props), [({ button }) => button(command.props.copyLabel).onClick()]);
  assert.deepEqual(clipboard, [issued.token, 'Authorization: Bearer ' + issued.token]);
});

test('手动授权遭拒后关闭表单并刷新身份，不交付凭据，网络故障则允许手动重试', async t => {
  let status = 403;
  const calls = [];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: false, error: { code: status === 403 ? 'mcp_project_forbidden' : 'unavailable', message: 'denied' },
  }, { status }));
  let form;
  scenario(t, () => guide(props), [open, ({ dialog }) => { form = dialog; }]);
  for (status of [403, 503]) {
    let client, retry;
    scenario(t, () => form.type({ ...form.props, onCreated: () => calls.push('created'), onDenied: () => calls.push(status) }), [
      step => { client = step.client; client.setQueryData(['agent-fleet', 'U', project.code], [agent]); step.find('input').props.onChange({ target: { value: 'DSH' } }); },
      ({ submit }) => { retry = submit; submit(); },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    if (status === 403) assert.ok(client.getQueryState(['agent-fleet', 'U', project.code]).isInvalidated);
    retry();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetch.mock.callCount(), status === 403 ? 1 : 3);
  }
  assert.deepEqual(calls, [403]);
});

test('浏览器暂停后台网络请求时不发起新授权，已生成的凭据仍可复制', t => {
  for (const queryKey of [configKey, listKey]) {
    const html = scenario(t, () => guide(props), [
      open, issue,
      ({ client }) => client.getQueryCache().find({ queryKey }).setState({ fetchStatus: 'paused' }),
      ({ dialog }) => assert.equal(dialog.props.paused, true),
    ]);
    assert.ok(html.includes('<code>' + issued.token + '</code>'));
  }
});

test('撤销需要单独确认，身份暂停时禁止提交，重复确认只发一条删除请求', async t => {
  let form;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: { code: 'G' } }));
  scenario(t, () => guide(props), [
    ({ client }) => client.setQueryData(listKey, [grant]),
    ({ button }) => button('撤销连接').onClick(),
    ({ find }) => { form = find('RevokeRemoteMcpDialog'); assert.ok(form); },
  ]);
  assert.equal(fetch.mock.callCount(), 0);
  for (const paused of [true, false]) {
    scenario(t, () => form.type({ ...form.props, paused }), [
      ({ button }) => {
        const confirm = button('确认撤销连接');
        assert.equal(confirm.disabled, paused);
        confirm.onClick();
        confirm.onClick();
      },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetch.mock.callCount(), paused ? 0 : 1);
  }
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/account/mcp-connections/G');
  assert.equal(fetch.mock.calls[0].arguments[1].method, 'DELETE');
});
