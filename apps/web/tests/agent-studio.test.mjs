import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, api, network, registration, fleet, studio, history, entry, equipment, personality, revisions, routing;
before(async () => {
  vite = await createSsrServer();
  [api, network, registration, fleet, studio, history, entry, equipment, personality, revisions, routing] = await Promise.all([
    'api.ts', 'agentNetworkApi.ts', 'AgentRegistrationFields.tsx', 'AgentFleetWorkbench.tsx', 'AgentStudio.tsx',
    'AgentWorkHistory.tsx', 'AgentWorkEntry.tsx', 'AgentEquipment.tsx', 'AgentPersonality.tsx', 'AgentIdentityHistory.tsx', 'workspaceRouting.ts',
  ].map(file => vite.ssrLoadModule('/src/' + file)));
});
afterEach(() => api.clearWebSession());
after(async () => vite?.close());

const user = { code: 'A'.repeat(20), account: 'alice', display_name: 'Alice', is_system_admin: false };
const project = { code: 'P'.repeat(20), name: '春天计划', status: 'active' };
const code = 'B'.repeat(20), when = '2026-12-13T04:12:00.000Z';
const agent = {
  agent_code: code, owner_user_code: user.code, owner_account: user.account, owner_display_name: user.display_name,
  display_name: '小栩', handle: '@echo', description: '', default_profile: 'general', harness_kind: 'custom', portrait: 2,
  inbound_policy: 'confirm_write', skills: ['label-only'], online: true, created_at: when, revoked_at: null,
  shared_in_current_project: true, shared_project_codes: [project.code], unread_inbox_count: 0, last_heartbeat_at: null,
  endpoint_url: null, bound_grant_count: 0, active_session_count: 0, auth_summary: '',
};
const skill = { code: 'S'.repeat(20), name: 'release-check', revision: 2, scope_type: 'project',
  project_code: project.code, description: '核对发布清单' };
const runtime = { agent_code: code, handle: agent.handle, display_name: agent.display_name, portrait: 2, revision: 7,
  persona: '先找一个反例', agreements: ['私有约定样本'], skills: agent.skills, equipped_skills: [skill],
  sleep_model_enabled: false, project_code: project.code, project_bound: true, unread_inbox_count: 0 };
const topic = { thread_code: 'T'.repeat(20), thread_key: 'release', title: '发布文档', project_code: project.code,
  summary: '已复核链接', last_event_at: when, event_count: 3, status: 'paused', host: 'codex', sleep_pending: true,
  checkpoint: { summary: '整理后的私有进度', completed: ['发布说明初稿'], pending: ['检查译文'], artifacts: ['rev:123'],
    next_step: '对照新版清单', lessons: ['确认版本后再发布'], superseded: ['旧清单'], created_at: when, source: 'rules', event_count: 2 } };
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const route = { agentTab: 'fleet', projectCode: project.code };
const noop = () => {};
const page = value => ({ pages: [{ has_more: false, ...value }], pageParams: [undefined] });
const detail = thread => page({ thread, events: [{ event_code: 'E'.repeat(20), host: 'codex', kind: 'progress',
  activity_only: true, occurred_at: when, summary: '结束一轮工作', completed: [], pending: [], artifacts: [], next_step: '' }],
  changes: { project_changed: true, current_snapshot: 9, checkpoint_snapshot: 8, new_events: 1 } });
const workKey = (scope = { project: project.code }) => ['agent-work', user.code, code, scope];
const runtimeKey = () => [...network.agentFleetKey(user.code), 'runtime', code, project.code];

function fixture(t) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  function render(Component, props) {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props)));
  }
  function checkPrivate(key) {
    assert.equal(client.getQueryCache().find({ queryKey: key, exact: true })?.gcTime, 0, JSON.stringify(key));
  }
  async function deny(key) {
    await assert.rejects(client.fetchQuery({ queryKey: key, staleTime: 0,
      queryFn: async () => { throw new Error('访问权限已变化'); } }));
    assert.ok(client.getQueryData(key), 'failed refresh retains previous data in the query until unmount');
  }
  return { client, render, checkPrivate, deny };
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

function fields(t, data) {
  const form = new FormData();
  for (const [key, value] of Object.entries(data)) form.set(key, value);
  t.mock.method(globalThis, 'FormData', function () { return form; });
}

async function mockApi(t, reply = () => ({})) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/auth/web/session') return Response.json({ ok: true, data: { user, csrf_token: 'test-csrf' } });
    const request = { url, init, method: init.method ?? 'GET', body: init.body && JSON.parse(init.body) };
    requests.push(request);
    return Response.json({ ok: true, data: reply(request) });
  });
  await api.restoreWebSession();
  return requests;
}

test('a name alone starts an independent Agent with optional persona and no inbound credential', async t => {
  const { render } = fixture(t);
  const html = render(registration.AgentRegistrationFields, { disabled: false });
  const inputs = html.match(/<(?:input|textarea|select)\b[^>]*>/g);
  assert.equal(inputs.filter(tag => tag.includes('required')).length, 1);
  assert.match(inputs.find(tag => tag.includes('required')), /name="agent_display_name"/);
  assert.match(html, /name="agent_persona"/);
  assert.match(html, /<details[\s\S]*name="agent_handle"/);
  assert.match(html, /<option[^>]*value="general"[^>]*selected/);
  const requests = await mockApi(t, () => ({ agent, inbound_token: 'discard-this' }));
  fields(t, { agent_display_name: '  小栩  ' });
  const created = await network.createRegisteredAgent(registration.readAgentRegistration({}));
  assert.deepEqual(created, agent);
  assert.deepEqual(requests[0].body, { display_name: '小栩', harness_kind: 'custom', default_profile: 'general',
    inbound_policy: 'confirm_write', skills: [] });
  assert.equal(requests[0].url, '/api/agents?issue_inbound_token=false');
});

test('registration offers all eight portraits, a visible default client and an opt-in wake session history', async t => {
  const { render } = fixture(t);
  const html = render(registration.AgentRegistrationFields, { disabled: false });
  const visible = html.split('<details')[0];
  assert.match(visible, /默认客户端[\s\S]*name="agent_harness_kind"[\s\S]*value="antigravity">Antigravity/);
  assert.match(visible, /name="agent_wake_session_mode"[\s\S]*value="ephemeral" selected/);
  assert.doesNotMatch(visible, /value="client" selected/);
  assert.doesNotMatch(html, /已绑定的执行器|哪些客户端支持/);
  function EnableHistory() {
    const [selected, choose] = useState(false);
    const preferences = registration.AgentClientFields({});
    if (!selected) {
      choose(true);
      elements(preferences).find(node => node.props.name === 'agent_wake_session_mode').props.onChange({ target: { value: 'client' } });
    }
    return preferences;
  }
  assert.match(render(EnableHistory), /value="client" selected[\s\S]*哪些客户端支持[\s\S]*未分组[\s\S]*Team Synergy/);
  assert.equal((visible.match(/name="agent_portrait"/g) ?? []).length, 9);
  assert.match(visible, /aria-label="自动选择"[^>]*checked/);
  assert.match(visible, /珊瑚粉花[\s\S]*金色星星[\s\S]*双叶小芽[\s\S]*翘尾蓝鲸/);
  for (const portrait of [4, 5, 6, 7]) {
    const picker = render(registration.AgentPortraitPicker, { value: portrait });
    assert.ok(picker.includes('/agent/companion-' + portrait + '.webp'));
    assert.equal(picker.match(/name="agent_portrait"[^>]*checked="" value="(\d)"/)?.[1], String(portrait));
  }
  fields(t, { agent_display_name: 'Echo', agent_harness_kind: 'antigravity', agent_wake_session_mode: 'client', agent_portrait: '7' });
  const created = registration.readAgentRegistration({});
  assert.equal(created.portrait, 7);
  assert.equal(created.harness_kind, 'antigravity');
  assert.equal(created.wake_session_mode, 'client');
});

test('fleet separates presence, listener state and actual automatic replies for each client', async t => {
  const { client, render } = fixture(t);
  const locale = await vite.ssrLoadModule('/src/i18n.ts');
  t.after(() => locale.setLocale('zh-CN', false));
  const show = (wake_clients, online = true) => {
    client.setQueryData([...network.agentFleetKey(user.code), project.code], [{ ...agent, online, wake_clients }]);
    return render(fleet.AgentFleetWorkbench, { user, project, route, connection: noop });
  };
  const listening = { harness_kind: 'codex', status: 'listening', last_heartbeat_at: when, last_auto_reply_at: null };
  for (const rows of [undefined, [], [{ ...listening, status: 'legacy' }], [{ ...listening, harness_kind: 'unknown' }],
    [{ ...listening, last_heartbeat_at: 'invalid' }]]) {
    const unknown = show(rows);
    assert.match(unknown, /唤醒状态未知/);
    assert.doesNotMatch(unknown, /监听中|最近自动应答/);
  }
  assert.doesNotMatch(show([listening], false), /监听中/);
  const active = show([listening]);
  assert.match(active, /在线[\s\S]*Codex · 监听中/);
  assert.ok(active.includes('dateTime="' + when + '"'));
  assert.match(active, /暂无自动应答记录/);
  assert.doesNotMatch(active, /最近自动应答/);
  assert.match(show([{ ...listening, status: 'responding' }]), /正在应答[\s\S]*暂无自动应答记录/);
  const replied = '2026-12-13T04:10:00.000Z';
  const clients = [listening, { ...listening, harness_kind: 'dsh', status: 'model_required', last_auto_reply_at: replied }];
  const mixed = show(clients);
  assert.match(mixed, /DSH · 需配置模型[\s\S]*最近自动应答/);
  assert.equal(mixed.split('dateTime="' + replied + '"').length, 2);
  locale.setLocale('en-US', false);
  assert.match(show(clients), /Codex · Listening[\s\S]*DSH · Model required[\s\S]*Last automatic reply/);
  assert.match(show([]), /Wake status unknown/);
});

test('executor cards reflect project routing, distinguish a standby from a takeover and hide out-of-scope devices', async t => {
  const { client, render } = fixture(t);
  const locale = await vite.ssrLoadModule('/src/i18n.ts');
  t.after(() => locale.setLocale('zh-CN', false));
  function show(executors, patch = {}) {
    client.setQueryData([...network.agentFleetKey(user.code), project.code], [{ ...agent, executors, ...patch }]);
    return render(fleet.AgentFleetWorkbench, { user, project, route, connection: noop });
  }
  const main = { executor_code: 'E'.repeat(20), project_code: project.code, device_name: 'Liam-Laptop', role: 'fixed',
    harness_kind: 'dsh', online: false, status: 'listening', state: 'standby', paused: false, last_heartbeat_at: when, last_auto_reply_at: null };
  const backup = { ...main, executor_code: 'F'.repeat(20), device_name: 'Liam-Studio', role: 'backup', online: true, harness_kind: 'codex' };
  const fixed = show([main, backup]);
  assert.match(fixed, /固定执行器离线/);
  assert.match(fixed, /Liam-Laptop[\s\S]*离线[\s\S]*Liam-Studio[\s\S]*待命/);
  assert.doesNotMatch(fixed, /备用接管|当前执行器/);
  assert.match(show([{ ...main, status: 'model_required' }]), /需配置模型/);
  assert.match(show([{ ...main, status: 'limit_reached' }]), /已达当日上限/);
  assert.match(show([{ ...main, status: 'unsupported' }]), /不支持唤醒/);
  assert.doesNotMatch(show([{ ...main, status: 'unavailable' }]), /当前执行器|监听中/);
  assert.match(show([{ ...main, paused: true, state: 'paused' }]), /已暂停[\s\S]*恢复执行器/);
  assert.match(show([backup]), /请指定固定或首选执行器/);
  const failover = [{ ...main, role: 'preferred' }, { ...backup, state: 'ready', last_auto_reply_at: when }];
  assert.match(show(failover), /备用接管[\s\S]*Liam-Studio[\s\S]*最近自动应答/);
  assert.doesNotMatch(show([main], { revoked_at: when }), /Liam-Laptop/);
  assert.doesNotMatch(show([main], { shared_in_current_project: false }), /Liam-Laptop/);
  assert.doesNotMatch(show([{ ...main, project_code: 'Z'.repeat(20) }, { ...backup, executor_code: '../invalid' }]), /Liam-(Laptop|Studio)/);
  assert.doesNotMatch(show(undefined), /暂停执行器|设为固定|设为首选/);
  assert.doesNotMatch(show([], { executor_managed: false }), /恢复客户端自动应答/);
  assert.doesNotMatch(show([main], { executor_managed: true }), /恢复客户端自动应答/);
  assert.doesNotMatch(show([main], { executor_managed: true, shared_in_current_project: false }), /Liam-Laptop|恢复客户端自动应答/);
  assert.match(show([], { executor_managed: true }), /后台协作已停止[\s\S]*恢复客户端自动应答/);
  assert.doesNotMatch(show([], { executor_managed: true }), /唤醒状态未知/);
  assert.match(show([], { executor_managed: true, shared_in_current_project: false, shared_project_codes: [] }), /恢复客户端自动应答/);
  locale.setLocale('en-US', false);
  assert.match(show(failover), /Backup active[\s\S]*Liam-Studio[\s\S]*Last automatic reply/);
  assert.match(show([], { executor_managed: true }), /Restore client auto-replies/);
});

test('executor management sends only the confirmed change to the selected agent and device', async t => {
  const requests = await mockApi(t);
  const device = 'E'.repeat(20);
  await network.updateAgentExecutor(code, device, { paused: true });
  await network.updateAgentExecutor(code, device, { paused: false });
  await network.updateAgentExecutor(code, device, { role: 'fixed' });
  await network.updateAgentExecutor(code, device, { role: 'preferred' });
  await network.disconnectAgentExecutor(code, device);
  assert.deepEqual(requests.map(r => [r.method, r.body]), [
    ['PATCH', { paused: true }], ['PATCH', { paused: false }], ['PATCH', { role: 'fixed' }],
    ['PATCH', { role: 'preferred' }], ['DELETE', undefined],
  ]);
  for (const request of requests) {
    assert.equal(request.url, '/api/agents/' + code + '/executors/' + device);
    assert.equal(request.init.cache, 'no-store');
  }
  await network.releaseAgentExecutors(code, project.code);
  assert.equal(requests.at(-1).url, '/api/agents/' + code + '/executors/release');
  assert.equal(requests.at(-1).method, 'POST');
  assert.deepEqual(requests.at(-1).body, { project_code: project.code });
});

test('removing project visibility warns about losing executor bindings before writing', async t => {
  const { client, render } = fixture(t);
  const requests = await mockApi(t, () => agent);
  client.setQueryData([...network.agentFleetKey(user.code), project.code],
    [{ ...agent, executors: [{ executor_code: 'E'.repeat(20), project_code: project.code }] }]);
  let confirm, cancel;
  function Unshare() {
    const [opened, setOpened] = useState(false);
    const workbench = fleet.AgentFleetWorkbench({ user, project, route, connection: noop });
    const card = elements(workbench.type(workbench.props)).find(node => node.props.onPreview);
    const panel = card.type(card.props);
    if (!opened) {
      setOpened(true);
      elements(panel).find(node => node.props['aria-label'] === '共享给当前项目').props.onChange({ target: { checked: false } });
    }
    const dialog = elements(panel).find(node => node.props.title === '取消项目共享？');
    if (dialog) {
      cancel = dialog.props.onClose;
      confirm = elements(dialog.props.footer).find(node => node.props.children === '确认取消共享').props.onClick;
    }
    return panel;
  }
  assert.match(render(Unshare), /断开此分身在当前项目的所有后台执行器/);
  cancel();
  await setImmediate();
  assert.equal(requests.length, 0);
  render(Unshare);
  confirm();
  await setImmediate();
  assert.deepEqual(requests.map(({ url, body }) => [url, body]),
    [['/api/projects/' + project.code + '/agents/' + code + '/binding', { enabled: false }]]);
});

test('changing the default client, wake session mode or account policy only patches the selected setting', async t => {
  const { client, render } = fixture(t);
  const requests = await mockApi(t, () => agent);
  client.setQueryData([...network.agentFleetKey(user.code), project.code], [agent]);
  const changes = [['harness_kind', 'dsh'], ['harness_kind', 'antigravity'], ['wake_session_mode', 'client'],
    ['wake_session_mode', 'ephemeral'], ['same_account_inbound_policy', 'auto_readonly'], ['other_account_inbound_policy', 'inbox_only']];
  for (const [name, value] of changes) {
    let change;
    function Settings() {
      const workbench = fleet.AgentFleetWorkbench({ user, project, route, connection: noop });
      const card = elements(workbench.type(workbench.props)).find(node => node.props.onPreview);
      const panel = card.type(card.props);
      const controls = elements(panel);
      const policies = controls.find(node => node.type === registration.AgentRequestPolicies);
      const preferences = controls.find(node => node.type === registration.AgentClientFields);
      const inputs = [...elements(preferences.type(preferences.props)), ...elements(policies.type(policies.props))];
      change = inputs.find(node => node.props.name === 'agent_' + name).props.onChange;
      return panel;
    }
    render(Settings);
    change({ target: { value } });
    await setImmediate();
    const request = requests.at(-1);
    assert.equal(request.url, '/api/agents/' + agent.agent_code);
    assert.equal(request.method, 'PATCH');
    assert.deepEqual(request.body, { [name]: value });
  }
  assert.equal(requests.length, changes.length);
});

test('gallery and fleet links start a work session only for the selected agent shared in the current project', t => {
  const { client, render } = fixture(t);
  function show(overrides = {}) {
    client.setQueryData([...network.agentFleetKey(user.code), project.code], [{ ...agent, ...overrides }]);
    return render(fleet.AgentFleetWorkbench, { user, project, route, connection: noop }).replaceAll('&amp;', '&');
  }
  const startPath = routing.agentSessionWorkspacePath(route, { create: true, initiatorCode: agent.agent_code });
  assert.ok(show().includes(startPath));
  client.setQueryData(runtimeKey(), runtime);
  assert.ok(show().split('class="studio-panel"')[0].includes(startPath));
  assert.doesNotMatch(show({ shared_in_current_project: false, shared_project_codes: [] }), /发起工作会话/);
  assert.doesNotMatch(show({ revoked_at: when }), /发起工作会话/);
});

test('gallery offers the client settings of the active agent and older records keep temporary wake sessions', async t => {
  const { client, render } = fixture(t);
  const locale = await vite.ssrLoadModule('/src/i18n.ts');
  t.after(() => locale.setLocale('zh-CN', false));
  function show(overrides = {}) {
    client.setQueryData([...network.agentFleetKey(user.code), project.code], [{ ...agent, harness_kind: 'antigravity', ...overrides }]);
    return render(fleet.AgentFleetWorkbench, { user, project, route, connection: noop });
  }
  const gallery = show({ wake_session_mode: 'client', portrait: 7 });
  assert.match(gallery.split('class="studio-panel"')[0], /客户端设置[^<]*Antigravity/);
  assert.match(gallery, /name="agent_harness_kind"[\s\S]*value="antigravity" selected/);
  assert.match(gallery, /name="agent_wake_session_mode"[\s\S]*value="client" selected/);
  assert.match(gallery, /data-look="7"/);
  assert.match(gallery, /tspd/);
  assert.match(gallery, /已绑定的执行器[\s\S]*未分组[\s\S]*CLI 历史[\s\S]*1\.14\.21[\s\S]*桌面端是否同步/);
  assert.match(gallery, /codex resume --all --include-non-interactive[\s\S]*tsp service doctor/);
  assert.match(gallery, /Antigravity 通过 agy 接入本地 MCP，暂不支持后台自动唤醒/);
  function OpenClientSettings() {
    const [opened, setOpened] = useState(false);
    const workbench = fleet.AgentFleetWorkbench({ user, project, route, connection: noop });
    const active = elements(workbench.type(workbench.props)).find(node => node.type === studio.AgentStudio);
    const view = active.type(active.props);
    if (!opened) {
      setOpened(true);
      elements(view).find(node => node.props.className === 'studio-client-settings').props.onClick();
    }
    return view;
  }
  const opened = render(OpenClientSettings);
  assert.match(opened, /aria-pressed="true">连接与共享<\/button>/);
  assert.doesNotMatch(opened, /<div hidden=""><article/);
  assert.match(show(), /name="agent_wake_session_mode"[\s\S]*value="ephemeral" selected/);
  assert.doesNotMatch(show(), /哪些客户端支持/);
  assert.doesNotMatch(show({ revoked_at: when }).split('class="studio-panel"')[0], /客户端设置/);
  assert.match(show({ revoked_at: when }), /<fieldset disabled=""[^>]*>[\s\S]*name="agent_harness_kind"/);
  locale.setLocale('en-US', false);
  assert.match(show(), /Client settings[^<]*Antigravity/);
  assert.match(show(), /Default client[\s\S]*Temporary session/);
  assert.match(show({ wake_session_mode: 'client' }), /Which clients support this[\s\S]*Ungrouped[\s\S]*CLI history/);
  assert.doesNotMatch(render(registration.AgentRegistrationFields, { disabled: false }), /[\u4e00-\u9fff]/);
});

test('gallery isolates the active owner, responds to revoke and does not render stale runtime after denied refresh', async t => {
  const { client, render, checkPrivate, deny } = fixture(t);
  const fleetKey = [...network.agentFleetKey(user.code), project.code];
  const show = (overrides = {}) => render(fleet.AgentFleetWorkbench, { user, project, route, connection: noop, ...overrides });
  show();
  checkPrivate(fleetKey);
  client.setQueryData(fleetKey, []);
  assert.match(show(), /先给我一个名字/);
  const stranger = { ...agent, owner_user_code: 'Z'.repeat(20), display_name: '别人的伙伴' };
  const other = { ...agent, agent_code: 'C'.repeat(20), display_name: '星星', handle: '@star', unread_inbox_count: 3 };
  client.setQueryData(fleetKey, [stranger, agent, other]);
  show();
  checkPrivate(runtimeKey());
  client.setQueryData(runtimeKey(), runtime);
  const html = show();
  for (const text of ['伙伴画廊', '先找一个反例', 'release-check · v2', '继续昨天的工作', '人格与默契', '切换 Agent', '星星', '未读留言 3 条']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /别人的伙伴|私有约定样本/);
  assert.doesNotMatch(show({ user: { ...user, code: stranger.owner_user_code } }), /小栩|先找一个反例|release-check/);
  client.setQueryData(fleetKey, [{ ...agent, revoked_at: when }]);
  const revoked = show();
  assert.match(revoked, /已吊销/);
  assert.doesNotMatch(revoked, /先找一个反例|release-check|继续昨天的工作|人格与默契/);
  client.setQueryData(fleetKey, [agent]);
  await deny(runtimeKey());
  const denied = show();
  assert.match(denied, /重试/);
  assert.doesNotMatch(denied, /先找一个反例|release-check|工作时间线/);
});

const studioProps = { agent, roster: [agent], select: noop, project, refresh: async () => {}, context: route, onFork: noop };
const historyProps = { agent, project, hasProject: true, modelEnabled: false, day: 'yesterday', setDay: noop, onLesson: noop };

test('a mismatched runtime cannot disclose a persona or trigger queries for work or equipment', t => {
  const { client, render } = fixture(t);
  const foreign = 'X'.repeat(20);
  for (const mismatch of [{ project_code: foreign }, { project_code: null }, { agent_code: foreign }]) {
    client.setQueryData(runtimeKey(), { ...runtime, ...mismatch });
    for (const context of [route, { ...route, agentPanel: 'equipment' }]) {
      const html = render(studio.AgentStudio, { ...studioProps, context });
      assert.doesNotMatch(html, /先找一个反例|release-check|工作时间线|配置技能/);
      assert.match(html, /<button[^>]*disabled[^>]*>继续昨天的工作/);
      assert.match(html, /<button[^>]*disabled[^>]*>人格与默契/);
    }
  }
  assert.equal(client.getQueryCache().findAll({ queryKey: ['agent-work'] }).length, 0);
  assert.equal(client.getQueryCache().findAll({ queryKey: [...network.agentFleetKey(user.code), 'equipped'] }).length, 0);
});

test('continue yesterday asks which subject, waits for the last page, and shows a single open topic with changes', async t => {
  const { client, render, checkPrivate, deny } = fixture(t);
  const listKey = [...workKey(), 'list', 'yesterday', timezone];
  const detailKey = [...workKey(), 'detail', topic.thread_code];
  client.setQueryData(runtimeKey(), runtime);
  let clicked = false;
  function ContinueYesterday() {
    const view = studio.AgentStudio(studioProps);
    if (!clicked) {
      clicked = true;
      elements(view).find(node => node.type === 'button' && node.props.children[0] === '继续昨天的工作').props.onClick();
    }
    return view;
  }
  assert.match(render(ContinueYesterday), /aria-pressed="true">昨天/);
  checkPrivate(listKey);
  const show = () => render(history.AgentWorkHistory, historyProps);
  const alt = { ...topic, thread_code: 'Q'.repeat(20), title: '核对编译', status: 'active' };
  for (const list of [{ threads: [topic, alt] }, { threads: [topic], has_more: true }]) {
    client.setQueryData(listKey, page(list));
    const html = show();
    assert.match(html, /多个工作主题，请选择/);
    assert.doesNotMatch(html, /整理后的私有进度|核对最新变化/);
    assert.equal(client.getQueryState(detailKey), undefined);
  }
  client.setQueryData(listKey, page({ threads: [topic, { ...alt, status: 'done' }] }));
  show();
  checkPrivate(detailKey);
  client.setQueryData(detailKey, detail(topic));
  const html = show();
  for (const text of ['整理后的私有进度', '对照新版清单', '检查译文', 'rev:123', '已被替代', '项目快照已变化',
    '8 → 9', '核对最新变化', '复制接续命令', '立即睡眠整理', '使用规则整理，不调用模型', '客户端活动', '遗忘此主题']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /写入约定草稿/);
  const pending = Array.from({ length: 24 }, (_, i) => '核对第 ' + i + ' 项');
  client.setQueryData(detailKey, detail({ ...topic, checkpoint: { ...topic.checkpoint, pending, pending_omitted: 3 } }));
  const long = show();
  assert.match(long, /另有 3 项待办/);
  assert.match(long, /展开剩余 19 项[\s\S]*核对第 23 项/);
  await deny(detailKey);
  const denied = show();
  assert.match(denied, /核对账号和项目权限/);
  assert.doesNotMatch(denied, /整理后的私有进度|对照新版清单|核对最新变化|遗忘此主题/);
  await deny(listKey);
  assert.doesNotMatch(show(), /发布文档|核对编译|已复核链接/);
});

test('related project snapshots are suggested only in the owner’s all-project history and opened on demand', t => {
  const { client, render } = fixture(t);
  const match = { thread_code: 'R'.repeat(20), title: '关联发布文档', project_code: 'Q'.repeat(20), reason: 'git' };
  for (const [scope, props, visible] of [
    [{ project: project.code }, historyProps, false],
    [{ scope: 'personal' }, { ...historyProps, project: undefined }, false],
    [{}, { ...historyProps, project: undefined, hasProject: false }, true],
  ]) {
    const data = detail(topic);
    data.pages[0].related = [match, { ...match, project_code: project.code, title: '同项目误关联' }];
    client.setQueryData([...workKey(scope), 'list', 'yesterday', timezone], page({ threads: [topic] }));
    client.setQueryData([...workKey(scope), 'detail', topic.thread_code], data);
    const html = render(history.AgentWorkHistory, { ...props,
      projects: [project, { name: '设备项目', code: match.project_code, status: 'active' }] });
    assert.equal(html.includes('关联发布文档'), visible);
    assert.equal(html.includes('设备项目'), visible);
    assert.equal(html.includes('同一提交'), visible);
    assert.doesNotMatch(html, /同项目误关联/);
    assert.equal(client.getQueryState([...workKey({ project: match.project_code }), 'preview', match.thread_code]), undefined);
  }
});

test('loss of either project grant hides cached work and project skills while keeping platform skills and personal lessons', t => {
  const { client, render } = fixture(t);
  const personal = { ...topic, title: '个人主题', project_code: null };
  const key = workKey({ scope: 'personal' });
  for (const [scope, thread] of [[workKey(), topic], [workKey({}), topic], [key, personal]]) {
    client.setQueryData([...scope, 'list', '', timezone], page({ threads: [thread] }));
    client.setQueryData([...scope, 'detail', thread.thread_code], detail(thread));
  }
  const platform = { ...skill, code: 'F'.repeat(20), name: 'platform-guide', scope_type: 'platform', project_code: null };
  const team = { ...skill, code: 'D'.repeat(20), name: 'team-notes', scope_type: 'team' };
  const foreign = { ...skill, code: 'G'.repeat(20), name: 'foreign-skill', project_code: 'Y'.repeat(20) };
  const profile = { ...runtime, equipped_skills: [foreign, skill, team, platform], sleep_model_enabled: true };
  client.setQueryData(runtimeKey(), profile);
  const bound = render(studio.AgentStudio, studioProps);
  for (const name of ['release-check', 'team-notes', 'platform-guide', '发布文档']) assert.ok(bound.includes(name), name);
  assert.doesNotMatch(bound, /foreign-skill|个人主题/);
  for (const [profileChange, cardChange] of [
    [{ project_bound: false }, {}], [{}, { shared_in_current_project: false }], [{}, { shared_project_codes: [foreign.project_code] }],
  ]) {
    client.setQueryData(runtimeKey(), { ...profile, ...profileChange });
    const html = render(studio.AgentStudio, { ...studioProps, agent: { ...agent, ...cardChange } });
    assert.match(html, /仅个人经历/);
    assert.match(html, /个人主题/);
    assert.match(html, /写入约定草稿/);
    assert.match(html, /允许平台模型整理工作摘要/);
    assert.match(html, /platform-guide · v2/);
    assert.doesNotMatch(html, /发布文档|release-check|team-notes|foreign-skill/);
  }
});

test('recording progress can reuse exact snapshot items without copying their text into the summary', async t => {
  const { render } = fixture(t);
  const requests = await mockApi(t, () => ({ thread: topic }));
  fields(t, { summary: '已验收', completed: '校验链接', finish_pending: '1' });
  let submit;
  function FinishFromSnapshot() {
    const view = entry.AgentWorkEntry({ agentCode: code, thread: { ...topic, sleep_pending: false, checkpoint: {
      ...topic.checkpoint, pending: ['复核材料', '检查译文（含脚注）'],
    } }, projectCode: project.code, onClose: noop, onRecorded: noop });
    if (view.props.submitDisabled) view.props.children.props.onChange();
    else submit = view.props.onSubmit;
    return view.props.children;
  }
  const html = render(FinishFromSnapshot);
  assert.match(html, /勾选已完成的待办/);
  assert.equal((html.match(/name="finish_pending"/g) ?? []).length, 2);
  assert.equal(requests.length, 0);
  submit({ currentTarget: {} });
  await setImmediate();
  assert.deepEqual(requests[0].body.completed, ['检查译文（含脚注）', '校验链接']);
  assert.equal(requests[0].body.summary, '已验收');
  assert.deepEqual(requests[0].body.pending, []);
});

test('reopening a topic sends only the edited summary and progress in the original project', async t => {
  const { render } = fixture(t);
  const requests = await mockApi(t, () => ({ thread: topic }));
  fields(t, { title: '其他标题', thread_key: 'other', project_code: 'X'.repeat(20), transcript: 'ignored',
    summary: '  需要补录说明  ', completed: '核对文档\n\n复测', pending: '检查译文', artifacts: 'rev:123', next_step: '复查' });
  let submit;
  function Reopen() {
    const view = entry.AgentWorkEntry({ agentCode: code, thread: { ...topic, status: 'done' },
      projectCode: project.code, onClose: noop, onRecorded: noop });
    if (view.props.submitDisabled) view.props.children.props.onChange();
    else submit = view.props.onSubmit;
    return view.props.children;
  }
  const html = render(Reopen);
  assert.match(html, /重新开启/);
  assert.doesNotMatch(html, /完成主题/);
  submit({ currentTarget: {} });
  await setImmediate();
  const { event_key, ...payload } = requests[0].body;
  assert.ok(event_key);
  assert.deepEqual(payload, { kind: 'reopen', host: 'web', project_code: project.code, thread_key: topic.thread_key,
    title: topic.title, summary: '需要补录说明', completed: ['核对文档', '复测'], pending: ['检查译文'], artifacts: ['rev:123'], next_step: '复查' });
});

test('local Codex setup defaults to no recording and never infers a project from unshared context', t => {
  const { client, render } = fixture(t);
  const local = bound => {
    client.setQueryData(runtimeKey(), { ...runtime, project_bound: bound, equipped_skills: [] });
    let opened = false;
    function LocalTab() {
      const view = studio.AgentStudio(studioProps);
      if (!opened) {
        opened = true;
        elements(view).find(node => node.type === 'button' && node.props.children[0] === '本机接入').props.onClick();
      }
      return view;
    }
    return render(LocalTab);
  };
  const connected = local(true);
  assert.match(connected, /drawer=connect&amp;setup=local&amp;agent=/);
  assert.ok(connected.includes('tsp agent use echo --codex --project ' + project.code));
  assert.ok(connected.includes('tsp agent connect --harness codex --project ' + project.code));
  assert.match(connected, /get_agent_runtime/);
  assert.match(connected, /tsp agent clear/);
  assert.doesNotMatch(connected, /--agent |--capture/);
  assert.doesNotMatch(connected, /--record-work|私有约定样本/);
  const unshared = local(false);
  assert.match(unshared, /共享此 Agent/);
  assert.match(unshared, /tsp mcp/);
  assert.doesNotMatch(unshared, /tsp agent connect|--agent |--capture/);
  assert.doesNotMatch(unshared, /--project|--record-work/);
});

test('confirming a skill change submits the newly selected revision and refreshes scoped equipment', { timeout: 5000 }, async t => {
  const { client, render, checkPrivate, deny } = fixture(t);
  const key = [...network.agentFleetKey(user.code), 'equipped', code, project.code];
  const latest = { ...skill, revision: 4, description: '尚未装备的发布新版' };
  const library = { revision: 7, equipped: [skill], available: [latest, skill] };
  const requests = await mockApi(t, () => ({ ...library, revision: 8, equipped: [latest] }));
  const path = routing.agentFleetWorkspacePath(route, { panel: 'equipment', skillCode: skill.code, skillRevision: 4 });
  const context = routing.parseWorkspacePath(path);
  assert.equal(context.agentPanel, 'equipment');
  assert.equal(context.skillCode, skill.code);
  assert.equal(context.skillRevision, 4);
  assert.equal(routing.parseWorkspacePath(path + '&revision=1').skillRevision, undefined);
  // In SSR no subscriber keeps a private query alive after its zero-delay eviction timer.
  const refreshed = Promise.withResolvers();
  const props = { agent, context, bound: true, refresh: async () => refreshed.resolve() };
  const show = () => render(equipment.AgentEquipment, props);
  show();
  checkPrivate(key);
  client.setQueryData(key, library);
  const html = show();
  assert.match(html, /技能库中选择了 release-check v4/);
  assert.match(html, /当前装备的是 v2/);
  assert.match(html, /项目技能 · v2/);
  assert.match(html, /核对发布清单/);
  assert.match(html, /复制读取命令/);
  assert.doesNotMatch(html, /尚未装备的发布新版|label-only/);
  const existing = render(equipment.AgentEquipment, { ...props, context: { ...context, skillRevision: 2 } });
  assert.match(existing, /已装备 release-check v2/);
  assert.doesNotMatch(existing, /核对上方的 Agent/);
  const unavailable = render(equipment.AgentEquipment, { ...props, context: { ...context, skillRevision: 3 } });
  assert.match(unavailable, /所选版本在当前范围内不可用/);
  assert.equal(requests.length, 0);
  let changed = false, opened = false, submit;
  function SelectVersion({ dialog }) {
    const form = dialog.type(dialog.props);
    const select = elements(form).find(node => node.type === 'select');
    assert.equal(elements(form).find(node => node.type === 'input' && node.props.type === 'search').props.value, skill.name);
    if (!changed) {
      assert.equal(form.props.submitDisabled, true);
      assert.equal(select.props.value, 2);
      changed = true;
      select.props.onChange({ target: { value: '4' } });
    } else {
      assert.equal(form.props.submitDisabled, false);
      assert.equal(select.props.value, 4);
      submit = form.props.onSubmit;
    }
    return null;
  }
  function OpenPicker() {
    const view = equipment.AgentEquipment(props);
    if (!opened) {
      opened = true;
      elements(view).find(node => node.type === 'button' && node.props.children === '配置技能').props.onClick();
      return null;
    }
    return createElement(SelectVersion, { dialog: elements(view).find(node => node.props.onSaved) });
  }
  render(OpenPicker);
  assert.equal(requests.length, 0);
  submit();
  await refreshed.promise;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/agents/' + code + '/skills?project=' + project.code);
  assert.equal(requests[0].method, 'PUT');
  assert.deepEqual(requests[0].body, { base_revision: 7, skills: [{ code: skill.code, revision: 4 }] });
  assert.match(show(), /项目技能 · v4/);
  assert.match(show(), /已装备 release-check v4/);
  await deny(key);
  assert.doesNotMatch(show(), /release-check|核对发布清单|尚未装备的发布新版|复制读取命令/);
  const personal = render(equipment.AgentEquipment, { ...props, bound: false });
  assert.match(personal, /目前可以装备平台技能/);
  assert.doesNotMatch(personal, /核对发布清单|尚未装备的发布新版/);
});

test('personality examples show the same prompt, only append selected traits on request and keep existing text', t => {
  const { render } = fixture(t);
  const html = render(registration.AgentRegistrationFields, { disabled: false });
  assert.match(html, /看看人格示例/);
  assert.doesNotMatch(html, /我想让 Agent 中心更酷一点/);
  const cases = [
    { initial: '', choice: '爱发散', phrase: '小实验' },
    { initial: '保留我的原话。', choice: '敢直说', phrase: '改变主意' },
    { initial: '保留我的原话。', choice: '会倾听', phrase: '复述' },
    { initial: '文'.repeat(1799), choice: '敢直说', blocked: true },
  ];
  for (const { initial, choice, phrase, blocked } of cases) {
    const changed = t.mock.fn();
    function Example() {
      const [phase, update] = useState(0);
      const view = registration.AgentPersonaField({ name: 'persona', initial, onUseExample: changed });
      const all = elements(view);
      const action = name => all.find(el => el.type === 'button' && el.props.children === name);
      const field = all.find(el => el.type === 'textarea').props;
      if (phase < 3) {
        assert.equal(field.value, initial);
        assert.equal(changed.mock.callCount(), 0);
        if (phase === 0) action('看看人格示例').props.onClick();
        if (phase === 1) action(choice).props.onClick();
        if (phase === 2) {
          assert.ok(all.some(el => el.props.children === '我想让 Agent 中心更酷一点。'));
          const insert = action(initial ? '追加到性格' : '用这段性格');
          assert.equal(insert.props.type, 'button');
          if (blocked) { assert.ok(insert.props.disabled); return view; }
          insert.props.onClick();
        }
        update(phase + 1);
      } else {
        assert.equal(changed.mock.callCount(), 1);
        assert.ok(field.value.startsWith(initial ? initial + '\n' : ''));
        assert.ok(field.value.includes(phrase));
        assert.doesNotMatch(field.value, /Agent 中心/);
      }
      return view;
    }
    render(Example);
  }
});

test('personality edits pin the original revision, and a fork omits consent, project access and real equipment', async t => {
  const { render } = fixture(t);
  const requests = await mockApi(t, ({ method }) => method === 'POST' ? { agent } : agent);
  fields(t, { name: '新伙伴', persona: '先列证据', agreements: '  提交前问我  \n\n确认版本', skills: 'types，docs',
    use_model: 'on', agent_portrait: '0', project_code: project.code, inbound_policy: 'auto_readonly' });
  for (const fork of [false, true]) {
    let submit;
    function Editor() {
      const [updated, update] = useState(false);
      const view = personality.AgentPersonality({ identity: updated ? { ...runtime, revision: 9 } : runtime,
        refresh: async () => {}, onFork: noop, onClose: noop, lesson: '确认版本', fork });
      if (!updated) update(true);
      submit = view.props.onSubmit;
      return view.props.children;
    }
    const html = render(Editor);
    assert.match(html, /私有约定样本\n确认版本/);
    if (fork) assert.doesNotMatch(html, /name="use_model"/);
    else {
      assert.match(html, /允许睡眠时使用平台模型/);
      assert.match(html, /可能产生费用/);
      assert.doesNotMatch(html, /<input[^>]*name="use_model"[^>]*checked/);
    }
    assert.equal(requests.length, Number(fork), 'a suggested lesson is only a draft');
    submit({ currentTarget: {} });
    await setImmediate();
  }
  const common = { display_name: '新伙伴', portrait: 0, persona: '先列证据', agreements: ['提交前问我', '确认版本'], skills: ['types', 'docs'] };
  assert.deepEqual(requests.map(({ method, body }) => [method, body]), [
    ['PATCH', { ...common, base_revision: 7, sleep_model_enabled: true }],
    ['POST', { ...common, default_profile: 'general', harness_kind: 'custom', inbound_policy: 'confirm_write' }],
  ]);
});

test('historical personas never cross owners and a denied refresh removes the restore controls', async t => {
  const { client, render, checkPrivate, deny } = fixture(t);
  const key = [...network.agentFleetKey(user.code), 'history', code];
  const show = owner => render(revisions.AgentIdentityHistory, { identity: runtime, owner, edit: noop, refresh: async () => {} });
  show(user.code);
  checkPrivate(key);
  client.setQueryData(key, { revisions: [{ revision: 3, archived_at: when, display_name: '旧伙伴',
    persona: '上次的工作方式', agreements: ['旧版私有约定'], skills: [] }] });
  const html = show(user.code);
  assert.match(html, /旧版私有约定/);
  assert.match(html, /恢复此版本/);
  assert.match(html, /从此版本创建伙伴/);
  assert.doesNotMatch(show('X'.repeat(20)), /旧版私有约定|旧伙伴/);
  await deny(key);
  const denied = show(user.code);
  assert.match(denied, /重试/);
  assert.doesNotMatch(denied, /旧版私有约定|恢复此版本|清空旧版本/);
});

test('private history, identity, and skill requests preserve owner, scope, timezone, cursor and no-store', async t => {
  const requests = await mockApi(t);
  const { signal } = new AbortController();
  const base = '/api/agents/' + code, work = base + '/work', thread = topic.thread_code;
  const event = { thread_key: 'release', event_key: 'step-1', title: '发布', summary: '已检查', project_code: project.code };
  await network.getAgentRuntime(code, project.code, signal);
  await network.readIdentityHistory(code, signal);
  await network.readAgentSkills(code, undefined, signal);
  await network.listAgentWork(code, { project: project.code, day: 'yesterday', timezone: 'Asia/Singapore' }, thread, signal);
  await network.readAgentWork(code, thread, { scope: 'personal' }, undefined, signal);
  await network.equipAgentSkills(code, undefined, { base_revision: 7, skills: [] });
  await network.recordAgentWork(code, event);
  await network.sleepAgentWork(code, thread);
  await network.forgetAgentWork(code, thread);
  await network.clearIdentityHistory(code);
  assert.deepEqual(requests.map(({ method, url, body }) => [method, url, body]), [
    ['GET', base + '/runtime?project=' + project.code, undefined],
    ['GET', base + '/history', undefined],
    ['GET', base + '/skills', undefined],
    ['GET', work + '?project=' + project.code + '&day=yesterday&timezone=Asia%2FSingapore&cursor=' + thread + '&limit=12', undefined],
    ['GET', work + '/' + thread + '?scope=personal&limit=20', undefined],
    ['PUT', base + '/skills', { base_revision: 7, skills: [] }],
    ['POST', work + '/events', event],
    ['POST', work + '/sleep', { thread_code: thread }],
    ['DELETE', work + '/' + thread, undefined],
    ['DELETE', base + '/history', undefined],
  ]);
  for (const { init, method } of requests) {
    if (method === 'GET') assert.equal(init.signal, signal);
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers.get('X-TSP-Expected-User'), user.code);
    assert.equal(init.headers.get('X-CSRF-Token'), method === 'GET' ? null : 'test-csrf');
  }
});
