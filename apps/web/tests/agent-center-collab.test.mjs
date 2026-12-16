import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, routing, navigation, network, app, account, consent, taskDetail, fleet, collab;
before(async () => {
  vite = await createSsrServer();
  [routing, navigation, network, app, account, consent, taskDetail, fleet, collab] = await Promise.all([
    'workspaceRouting.ts', 'workspaceNavigation.ts', 'agentNetworkApi.ts', 'App.tsx',
    'AccountMenu.tsx', 'McpConsentWorkspace.tsx', 'TaskDetail.tsx', 'AgentFleetWorkbench.tsx',
    'AgentCollabWorkbench.tsx',
  ].map(file => vite.ssrLoadModule(`/src/${file}`)));
});
after(async () => vite?.close());

const user = { code: 'ALICE', account: 'alice', display_name: 'Alice', is_system_admin: false };
const project = { code: 'PROJECT-A', name: 'Agent project', team_code: 'TEAM-A', status: 'active' };
const task = {
  code: 'TASK-1', project_code: project.code, feature_code: 'FEATURE-1', title: 'Validate the implementation',
  profile: 'builder', source: 'requirement', status: 'draft', base_snapshot: 1, brief: 'Keep the task content available.',
  runs: [], evidences: [], artifacts: [], acceptance: [], validation_seams: [],
};
const returnPath = '/projects/PROJECT-A/board?task=TASK-1';
const origin = 'https://app.example';
const noop = () => {};
const created = '2026-12-10T09:00:00Z';
const registeredAgent = {
  agent_code: 'AGENT-1', owner_user_code: user.code, owner_account: user.account, owner_display_name: user.display_name,
  handle: '@alice/build', display_name: 'Alice’s build agent', description: '', harness_kind: 'codex', default_profile: 'builder',
  inbound_policy: 'confirm_write', skills: ['docs'], endpoint_url: null, online: false, last_heartbeat_at: null,
  unread_inbox_count: 0, bound_grant_count: 1, active_session_count: 0, auth_summary: '',
  shared_project_codes: [project.code], shared_in_current_project: true, revoked_at: null, created_at: created,
};

const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

function render(client, Component, props = {}) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props)));
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

function atPath(path, run) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: new URL(path, origin), localStorage: { getItem: () => null } },
  });
  try {
    return run();
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  }
}

function assertCacheTime(client, queryKey) {
  assert.equal(client.getQueryCache().find({ queryKey, exact: true })?.gcTime, 0, JSON.stringify(queryKey));
}

const ok = data => new Response(JSON.stringify({ ok: true, data }), { headers: { 'Content-Type': 'application/json' } });

test('Agent Center keeps three workspaces and preserves context separately from the library', () => {
  const params = new URLSearchParams({ project: project.code, team: project.team_code, return: returnPath });
  const path = `/agent/collab?${params}&thread=PRIVATE-THREAD&scope=private`;
  const route = routing.parseWorkspacePath(path);
  const client = queryClient();
  client.setQueryData(['project', project.code], project, { updatedAt: Date.now() + 60_000 });
  try {
    function WorkspaceNavigation() {
      const workspace = app.AuthenticatedWorkspace({ route, session: user, onLogout: noop, onClosed: noop });
      return elements(workspace).find(node => node.type === 'nav' && node.props['aria-label'] === '工作台导航');
    }
    const html = atPath(path, () => render(client, WorkspaceNavigation));
    assert.match(html, /<nav[^>]*aria-label="工作台导航"/);
    const links = Array.from(html.matchAll(/<a href="(\/agent\/[^"]+)"([^>]*)>([^<]+)<\/a>/g), match => ({
      href: match[1].replaceAll('&amp;', '&'), current: match[2].includes('aria-current="page"'), label: match[3],
    }));
    assert.deepEqual(links, [
      { href: `/agent/fleet?${params}`, current: false, label: '我的 Agent' },
      { href: `/agent/collab?${params}`, current: true, label: '协作记录' },
      { href: `/agent/memory?${params}`, current: false, label: '记忆' },
    ]);
    assert.ok(html.includes(`href="${returnPath}"`));
  } finally {
    client.clear();
  }
});

test('legacy Agent entry points replace their URLs while authorization routes stay intact', () => {
  const context = new URLSearchParams({ project: project.code, team: project.team_code, return: returnPath, setup: 'capture' });
  const request = 'a'.repeat(64);
  for (const [source, target] of [
    ['/agent', '/agent/collab'],
    [`/agent/skills?${context}&skill_view=shared`, `/library/skills?${context}&skill_view=shared`],
    ['/agent/plugins?view=my#details', '/library/plugins?view=my#details'],
    [`/agent/connect?${context}#setup`, `/agent/fleet?${context}&drawer=connect#setup`],
    ['/agent/guide', '/agent/fleet?drawer=guide'],
    ['/account/memory', '/agent/memory'],
    [`/account/memory?project=${project.code}`, `/agent/memory?source_project=${project.code}&memory_view=personal`],
    [`/agent/connect/authorize?request=${request}`, `/agent/connect/authorize?request=${request}`],
    ['/agent/authorize?code=ABCD-EFGH', '/agent/authorize?code=ABCD-EFGH'],
  ]) {
    assert.equal(routing.isWorkspacePath(source), true, source);
    const state = { previous: '/teams' };
    const replacements = [];
    const browser = {
      location: new URL(source, origin),
      history: { state, replaceState: (...args) => replacements.push(args) },
    };
    assert.equal(navigation.canonicalizeWorkspaceLocation(browser), source !== target, source);
    assert.deepEqual(replacements, source === target ? [] : [[state, '', target]], source);
    assert.equal(routing.workspacePathAfterLogin(`${origin}${source}`, false), target, source);
    assert.deepEqual(routing.parseWorkspacePath(source), routing.parseWorkspacePath(target), source);
  }
  assert.deepEqual(routing.parseWorkspacePath(`/agent/connect?${context}`), {
    view: 'agent', agentTab: 'fleet', projectCode: project.code, teamCode: project.team_code,
    agentReturnPath: returnPath, agentDrawer: 'connect', agentSetup: 'capture',
  });
  assert.deepEqual(routing.parseWorkspacePath(`/agent/connect/authorize?request=${request}`), {
    view: 'agent', agentTab: 'mcp-consent', mcpConsentRequest: request,
  });
  assert.deepEqual(routing.parseWorkspacePath('/agent/authorize?code=ABCD-EFGH'), {
    view: 'agent', agentTab: 'authorize', authorizationCode: 'ABCD-EFGH',
  });
});

test('the opened account menu contains only personal settings and sign-out', () => {
  let opened = false;
  function OpenMenu() {
    const menu = account.AccountMenu({ user, currentView: 'account', onLogout: noop });
    if (!opened) {
      opened = true;
      elements(menu).find(node => node.props['aria-haspopup'] === 'menu').props.onClick();
    }
    return menu;
  }
  const html = renderToStaticMarkup(createElement(OpenMenu));
  assert.deepEqual(Array.from(html.matchAll(/role="menuitem"[^>]*>([^<]+)<\//g), match => match[1]), ['个人设置', '退出']);
  assert.match(html, /<a role="menuitem" href="\/account" aria-current="page"/);
});

test('collaboration renders a filter list, timeline and context with inline gate controls', async context => {
  const message = {
    message_code: 'MSG-1', kind: 'agent_message', sender_user_code: 'BOB', sender_display_name: 'Bob',
    sender_agent_code: 'AGENT-2', sender_agent_handle: '@bob/plan', sender_harness_kind: 'claudecode', sender_profile: 'planner',
    content: 'Request to delegate a write to the build agent.', artifact_title: null, artifact_code: null,
    citations: [{ source_citation: 'REQ-42', label: 'Interface contract' }], protocol_meta: null, base_snapshot: 4, created_at: created,
    delegation: {
      a2a_task_code: 'DELEGATION-1', target_agent_code: registeredAgent.agent_code,
      target_agent_handle: registeredAgent.handle, target_owner_user_code: user.code,
      task_kind: 'write_delegation', gate_status: 'pending', gate_note: null, gate_decided_at: null, can_viewer_decide_gate: true,
    },
  };
  const thread = {
    thread_code: 'THREAD-1', a2a_context_id: 'CONTEXT-1', visibility: 'private', project_code: project.code, task_code: task.code,
    topic_code: 'TOPIC-2', title: 'Private design check', status: 'awaiting_gate', owner_user_code: user.code,
    participants: [user.code, 'BOB'], last_message_preview: message.content, message_count: 1, pending_gate_count: 1,
    same_principal_self_check: false, excerpt_published_thread_code: null, adopted_targets: [], base_snapshot: 4,
    updated_at: created, created_at: created, messages: [message],
    topology: {
      nodes: [
        { agent_code: 'AGENT-2', handle: '@bob/plan', display_name: 'Plan agent', owner_user_code: 'BOB', owner_display_name: 'Bob', online: true, profile: 'planner' },
        { agent_code: registeredAgent.agent_code, handle: registeredAgent.handle, display_name: registeredAgent.display_name,
          owner_user_code: user.code, owner_display_name: user.display_name, online: false, profile: 'builder' },
      ],
      edges: [{ id: 'EDGE-1', from_agent_code: 'AGENT-2', to_agent_code: registeredAgent.agent_code, label: 'write_delegation', gate_status: 'pending' }],
    },
    linked_task: { task_code: task.code, title: task.title, status: task.status }, linked_requirements: [],
    can_viewer_ruling: true, can_viewer_publish_excerpt: false, can_viewer_adopt: false,
  };
  const owner = network.agentCollabKey(user.code);
  const listKey = [...owner, 'list', 'private', undefined, undefined, undefined];
  const detailKey = [...owner, 'detail', project.code, thread.thread_code];
  const policyKey = [...network.agentFleetKey(user.code), 'gate-policy'];
  const fleetKey = [...network.agentFleetKey(user.code), project.code];
  const client = queryClient();
  const route = routing.parseWorkspacePath(`/agent/collab?project=${project.code}&scope=private&thread=${thread.thread_code}`);
  const props = { user, project, route };
  const fleetRoute = { ...route, agentTab: 'fleet' };
  try {
    render(client, collab.AgentCollabWorkbench, props);
    render(client, fleet.AgentFleetWorkbench, { ...props, route: fleetRoute });
    client.setQueryData(listKey, [thread]);
    client.setQueryData(detailKey, thread);
    render(client, collab.AgentCollabWorkbench, props);
    const scoped = { ...registeredAgent, same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'inbox_only' };
    client.setQueryData(policyKey, [scoped]);
    client.setQueryData(fleetKey, [registeredAgent]);
    const html = render(client, collab.AgentCollabWorkbench, props);
    assert.match(html, /\blg:flex-row\b/);
    const list = html.indexOf('aria-label="协作会话"');
    const timeline = html.indexOf('aria-label="协作时间线"');
    const sidePanel = html.indexOf('aria-label="委派拓扑与关联对象"');
    assert.ok(list >= 0 && timeline > list && sidePanel > timeline, 'list, timeline and topology appear in reading order');
    assert.match(html.slice(list, timeline), /Private design check/);
    assert.match(html, /<svg[^>]*aria-label="委派与沟通拓扑"/);
    assert.match(html, /Interface contract/);
    assert.match(html, /requirements\?tab=topics&amp;topic=TOPIC-2&amp;thread=THREAD-1"/);
    const card = html.match(/<article id="collab-message-MSG-1"[^>]*>(.*?)<\/article>/s)?.[1];
    assert.ok(card);
    for (const label of [message.content, '@bob/plan', '批准放行', '拒绝', '当前规则', '调整默认规则']) assert.ok(card.includes(label), label);
    assert.match(card, /@bob\/plan · Claude Code/);
    assert.match(card, /其他用户的 Agent · 仅存入收件箱/);
    // One sender can use multiple clients. A project conversation can also be between the owner's own agents.
    const sharedThread = { ...thread, visibility: 'public', message_count: 2,
      topology: { ...thread.topology, nodes: thread.topology.nodes.map(node => ({ ...node, owner_user_code: user.code })) },
      messages: [
        { ...message, sender_user_code: user.code, sender_harness_kind: 'codex' },
        { ...message, message_code: 'MSG-2', sender_user_code: user.code, sender_harness_kind: 'dsh', delegation: null },
      ],
    };
    const sharedClient = queryClient();
    context.after(() => sharedClient.clear());
    sharedClient.setQueryData([...owner, 'list', 'public', project.code, undefined, undefined], [sharedThread]);
    sharedClient.setQueryData(detailKey, sharedThread);
    sharedClient.setQueryData(policyKey, [scoped]);
    const sameAccount = render(sharedClient, collab.AgentCollabWorkbench, { ...props, route: { ...route, agentCollabScope: 'public' } });
    assert.match(sameAccount, /@bob\/plan · Codex[\s\S]*@bob\/plan · DSH/);
    assert.match(sameAccount, /我的其他 Agent · 自动应答只读咨询/);
    assert.doesNotMatch(html, /<textarea\b/);
    const inputs = Array.from(html.matchAll(/<input\b[^>]*>/g), match => match[0]);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0], /type="search"/);

    const fleetHtml = render(client, fleet.AgentFleetWorkbench, { ...props, route: fleetRoute });
    assert.match(fleetHtml, /Alice’s build agent/);
    assert.match(fleetHtml, /如何接收请求/);
    const selection = (page, field) => page.match(new RegExp('name="agent_' + field + '"[^>]*>(.*?)</select>'))?.[1]
      .match(/<option value="([^"]+)" selected=""/)?.[1];
    assert.equal(selection(fleetHtml, 'harness_kind'), 'codex');
    for (const source of ['same_account', 'other_account']) {
      assert.equal(selection(fleetHtml, source + '_inbound_policy'), 'confirm_write');
    }
    client.setQueryData(fleetKey, [scoped]);
    const scopedHtml = render(client, fleet.AgentFleetWorkbench, { ...props, route: fleetRoute });
    assert.equal(selection(scopedHtml, 'same_account_inbound_policy'), 'auto_readonly');
    assert.equal(selection(scopedHtml, 'other_account_inbound_policy'), 'inbox_only');
    for (const key of [listKey, detailKey, policyKey, fleetKey]) assertCacheTime(client, key);
    const bob = { code: 'BOB', account: 'bob', display_name: 'Bob' };
    const bobHtml = render(client, collab.AgentCollabWorkbench, { ...props, user: bob });
    assert.doesNotMatch(bobHtml, /Private design check|Request to delegate|Interface contract|批准放行/);
    const bobFleet = render(client, fleet.AgentFleetWorkbench, { ...props, user: bob, route: fleetRoute });
    assert.doesNotMatch(bobFleet, /Alice’s build agent|@alice\/build/);
    assert.notDeepEqual(network.agentCollabKey(user.code), network.agentCollabKey(bob.code));
    assert.notDeepEqual(network.agentFleetKey(user.code), network.agentFleetKey(bob.code));

    const fetch = context.mock.method(globalThis, 'fetch', async () => ok(thread));
    let opened = false;
    let approved = false;
    let savePolicy;
    function OpenPolicyAndApprove() {
      const workspace = collab.AgentCollabWorkbench(props);
      const timelineElement = elements(workspace.type(workspace.props)).find(node => node.props.thread === thread && node.props.contextOpen);
      const gateElement = elements(timelineElement.type(timelineElement.props)).find(node => node.props.delegation === message.delegation);
      const gate = gateElement.type(gateElement.props);
      const controls = elements(gate);
      if (!opened) {
        opened = true;
        controls.find(node => node.type === 'button' && node.props['aria-controls']?.endsWith('-policy')).props.onClick();
      } else if (!approved) {
        approved = true;
        savePolicy = controls.find(node => node.type === 'form').props.onSubmit;
        controls.find(node => node.type === 'button' && node.props['aria-label'] === '批准放行').props.onClick();
      }
      return gate;
    }
    const expandedPolicy = render(client, OpenPolicyAndApprove);
    assert.match(expandedPolicy, /<select name="policy"/);
    for (const choice of ['auto_readonly', 'confirm_write', 'inbox_only']) assert.match(expandedPolicy, new RegExp(`value="${choice}"`));
    await setImmediate();
    const calls = fetch.mock.calls.map(call => call.arguments);
    assert.equal(calls.length, 1);
    const [[url, init]] = calls;
    assert.equal(url, `/api/agent-collab/messages/${message.message_code}/gate`);
    assert.equal(init.method, 'POST');
    assert.equal(init.cache, 'no-store');
    assert.deepEqual(JSON.parse(init.body), { decision: 'approve' });
    const form = new FormData();
    form.set('policy', 'confirm_write');
    context.mock.method(globalThis, 'FormData', function () { return form; });
    savePolicy({ currentTarget: {}, preventDefault: noop });
    await setImmediate();
    const [policyUrl, policyInit] = fetch.mock.calls.at(-1).arguments;
    assert.equal(policyUrl, '/api/agents/' + registeredAgent.agent_code);
    assert.equal(policyInit.method, 'PATCH');
    assert.deepEqual(JSON.parse(policyInit.body), { other_account_inbound_policy: 'confirm_write' });
  } finally {
    client.clear();
  }
});

test('OAuth consent offers account authorization, active agent binding, and create-and-bind', async context => {
  const request = 'b'.repeat(64);
  const previewKey = ['mcp-authorization-request', user.code, request];
  const preview = {
    clientName: 'Browser Connector', redirectOrigin: 'https://connector.example', requestedTaskWrite: true, requestedPersonalMemory: false,
    available_agents: [registeredAgent, { agent_code: 'REVOKED', display_name: 'Revoked agent', handle: '@alice/revoked', revoked_at: created }],
  };
  const fetch = context.mock.method(globalThis, 'fetch', async () => ok({ redirectUrl: `${preview.redirectOrigin}/callback?code=fixture` }));
  const registration = {
    display_name: 'New docs agent', handle: '@alice/docs', harness_kind: 'codex', default_profile: 'verifier',
    inbound_policy: 'confirm_write', same_account_inbound_policy: 'auto_readonly', other_account_inbound_policy: 'inbox_only',
    skills: ['docs', 'platform:review'],
  };
  const form = {};
  const fields = new FormData();
  for (const [key, value] of Object.entries(registration)) fields.set(`agent_${key}`, Array.isArray(value) ? value.join(', ') : value);
  context.mock.method(globalThis, 'FormData', function (target) {
    assert.equal(target, form);
    return fields;
  });

  for (const [selection, binding] of [
    ['', {}],
    [registeredAgent.agent_code, { agent_code: registeredAgent.agent_code }],
    ['new', { new_agent: registration }],
  ]) {
    const client = queryClient();
    try {
      render(client, consent.McpConsentWorkspace, { user, request });
      client.setQueryData(previewKey, preview);
      let selected = false;
      let enabledBeforeSwitch = false;
      let submitted = false;
      function Authorize() {
        const workspace = consent.McpConsentWorkspace({ user, request });
        const tree = workspace.type(workspace.props);
        const nodes = elements(tree);
        const select = nodes.find(node => node.type === 'select');
        const permissions = nodes.find(node => node.props.permissions && typeof node.props.onChange === 'function');
        if (selection && !enabledBeforeSwitch) {
          enabledBeforeSwitch = true;
          permissions.props.onChange({ ...permissions.props.permissions, allowTaskWrite: true, allowPersonalMemory: true });
        } else if (selection && !selected) {
          selected = true;
          select.props.onChange({ target: { value: selection } });
        } else if (!submitted) {
          submitted = true;
          nodes.find(node => node.type === 'form').props.onSubmit({ currentTarget: form, preventDefault: noop });
        }
        return tree;
      }
      const html = render(client, Authorize);
      assert.match(html, /选择授权身份/);
      assert.equal(html.match(/>客户端申请<\/span>/g)?.length, 1);
      assert.match(html, /未选择额外权限/);
      assert.doesNotMatch(html, /type="checkbox"[^>]*checked/);
      assert.match(html, /<option value=""[^>]*>使用账号级授权<\/option>/);
      assert.match(html, /<option value="AGENT-1"[^>]*>Alice’s build agent · @alice\/build<\/option>/);
      assert.match(html, /<option value="new"[^>]*>新建分身并绑定<\/option>/);
      assert.doesNotMatch(html, /Revoked agent/);
      assert.match(html, /取消任务、改派验收人|改派验收人、验收和关闭任务/);
      if (selection) {
        assert.match(html, /收发协作消息/);
        if (selection !== 'new') {
          assert.match(html, /<code[^>]*>@alice\/build<\/code>/);
          assert.match(html, /<code[^>]*>AGENT-1<\/code>/);
        }
        assert.match(html, /共享给当前项目/);
        assert.match(html, /写入委派/);
        assert.doesNotMatch(html, /允许按当前角色创建团队和项目/);
      } else assert.doesNotMatch(html, /收发协作消息/);
      if (selection === 'new') {
        assert.match(html, /name="agent_same_account_inbound_policy"/);
        assert.match(html, /name="agent_other_account_inbound_policy"/);
        assert.match(html, /@workspace\/ui-agent/);
        assert.match(html, /2 至 64 个字符/);
        assert.match(html, /最多 20 个标签/);
      }
      assertCacheTime(client, previewKey);
      await setImmediate();
      const [url, init] = fetch.mock.calls.at(-1).arguments;
      assert.equal(url, `/api/mcp/oauth/requests/${request}`);
      assert.equal(init.method, 'POST');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.credentials, 'same-origin');
      assert.deepEqual(JSON.parse(init.body), {
        decision: 'allow', allowTaskWrite: false, allowWorkspaceWrite: false, allowPersonalMemory: false,
        allowPersonalPlugins: false, allowPersonalExperienceWrite: false, allowProjectExperienceWrite: false, ...binding,
      });
    } finally {
      client.clear();
    }
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test('TaskDetail shows collaboration counts and deep link only when the owner-scoped summary succeeds', async context => {
  const summaryKey = network.taskAgentCollabKey(user.code, task.code);
  const client = queryClient();
  const renderTask = (viewerCode = user.code) => render(client, taskDetail.TaskDetail, { task, events: [], stale: false, viewerCode });
  const assertTaskWithoutSummary = html => {
    assert.match(html, /Keep the task content available\./);
    assert.doesNotMatch(html, /任务协作摘要|href="\/agent\/collab/);
  };
  try {
    assertTaskWithoutSummary(renderTask());
    const summary = { task_code: task.code, public_thread_count: 2, message_count: 7, pending_action_count: 3, latest_thread_code: 'THR-1', participants: [] };
    client.setQueryData(summaryKey, summary);
    const html = renderTask();
    assert.match(html, /aria-label="任务协作摘要"/);
    assert.match(html, /7 条 Agent 协作消息/);
    assert.match(html, /3 项待确认/);
    const link = html.match(/href="(\/agent\/collab[^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(link);
    assert.deepEqual(routing.parseWorkspacePath(link), {
      view: 'agent', agentTab: 'collab', projectCode: project.code, taskCode: task.code, agentReturnPath: returnPath,
    });
    assertCacheTime(client, summaryKey);
    client.setQueryData(summaryKey, { ...summary, message_count: 0, pending_action_count: 0 });
    const empty = renderTask().replaceAll('&amp;', '&');
    assert.ok(empty.includes(routing.agentSessionWorkspacePath({ projectCode: project.code, agentReturnPath: returnPath }, { taskCode: task.code })));
    assert.doesNotMatch(empty, /条 Agent 协作消息|查看完整脉络/);
    assertTaskWithoutSummary(renderTask('BOB'));
    client.removeQueries({ queryKey: summaryKey, exact: true });
    const fetch = context.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Network offline'); });
    await assert.rejects(client.fetchQuery({ queryKey: summaryKey, queryFn: () => network.getTaskAgentCollabSummary(task.code) }));
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(client.getQueryState(summaryKey)?.status, 'error');
    assertTaskWithoutSummary(renderTask());
  } finally {
    client.clear();
  }
});

test('adopted task evidence opens its source thread and preserves the task return path', () => {
  const client = queryClient();
  const base = { type: 'manual', result: 'inconclusive', acceptance_refs: [], recorded_at: created };
  try {
    const html = render(client, taskDetail.TaskDetail, {
      task: { ...task, evidences: [
        { ...base, evidence_code: 'E-1', report_uri: '/agent/collab?thread=SOURCE' },
        { ...base, evidence_code: 'E-2', report_uri: 'https://external.example/report' },
      ] }, events: [], stale: false, viewerCode: user.code,
    });
    const link = html.match(/href="([^"]+)"[^>]*>查看来源会话<\/a>/)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(link);
    assert.deepEqual(routing.parseWorkspacePath(link), { view: 'agent', agentTab: 'collab', projectCode: project.code,
      agentCollabScope: 'public', agentThreadCode: 'SOURCE', agentReturnPath: returnPath });
    assert.match(html, /https:\/\/external\.example\/report/);
    assert.doesNotMatch(html, /href="https:\/\/external\.example/);
  } finally {
    client.clear();
  }
});
