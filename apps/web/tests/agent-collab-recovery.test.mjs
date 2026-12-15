import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSsrServer } from './ssr-server.mjs';

let vite, collab, network, locale, routing, directory;
before(async () => {
  vite = await createSsrServer();
  [collab, network, locale, routing] = await Promise.all(['AgentCollabWorkbench.tsx', 'agentNetworkApi.ts', 'i18n.ts', 'workspaceRouting.ts']
    .map(file => vite.ssrLoadModule('/src/' + file)));
  directory = await vite.ssrLoadModule('/src/CollabAgentDirectory.tsx');
});
after(async () => vite?.close());

const project = { code: '0123456789ABCDEFGHJK', name: 'Workspace', status: 'active' };
const assignment = '0123456789ABCDEFGHJM';
const timestamp = '2026-12-10T09:00:00Z';
const delegation = {
  a2a_task_code: assignment, task_kind: 'write_delegation', gate_status: 'approved', target_owner_user_code: 'target',
  target_agent_code: 'AGENT-2', target_agent_handle: '@target', can_viewer_decide_gate: false,
};
const message = {
  message_code: 'MSG-1', content: 'Approved assignment', sender_user_code: 'sender', sender_agent_code: 'AGENT-1',
  kind: 'agent_message', created_at: timestamp, citations: [], base_snapshot: null, delegation,
};
const thread = {
  thread_code: 'THREAD', visibility: 'public', project_code: project.code, owner_user_code: 'sender',
  title: 'Finished review', status: 'active', updated_at: timestamp, base_snapshot: null, messages: [message],
  topology: { nodes: [], edges: [] }, linked_requirements: [], adopted_targets: [],
};

function render({ scope = 'all', code = 'target', selected = thread, threads = [selected], q, returnPath, language = 'zh-CN', current = project } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  try {
    const route = { view: 'agent', agentTab: 'collab', projectCode: project.code, agentReturnPath: returnPath, agentCollabScope: scope,
      agentThreadCode: selected?.thread_code, agentCollabSearch: q };
    const key = network.agentCollabKey(code);
    client.setQueryData([...key, 'list', scope, scope === 'private' ? undefined : project.code, undefined, q], threads);
    if (selected) client.setQueryData([...key, 'detail', project.code, selected.thread_code], selected);
    locale.setLocale(language, false);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(collab.AgentCollabWorkbench,
      { user: { code }, project: current, route }))).replaceAll('&amp;', '&').replaceAll('&quot;', '"');
  } finally {
    client.clear();
    locale.setLocale('zh-CN', false);
  }
}

test('resolved and out-of-scope selections never expose cached timeline under pending or search filters', () => {
  const pending = render({ scope: 'pending', threads: [] });
  assert.doesNotMatch(pending, /Approved assignment|Finished review|poll_agent_inbox/);
  assert.match(pending, /没有需要你处理的协作/);
  const filtered = render({ q: 'elsewhere', threads: [] });
  assert.doesNotMatch(filtered, /Approved assignment|Finished review|list_project_agents/);
  assert.match(filtered, /清除筛选/);
  const stale = { ...thread, status: 'awaiting_gate' };
  assert.doesNotMatch(render({ scope: 'pending', threads: [stale] }), /Approved assignment/);
  const active = { ...stale, messages: [{ ...message, delegation: { ...delegation, gate_status: 'pending', can_viewer_decide_gate: true } }] };
  assert.match(render({ scope: 'pending', selected: active }), /批准放行/);
  assert.doesNotMatch(render({ code: 'sender', selected: active, scope: 'pending' }), /Approved assignment/);
});

test('a revoked target can be declined by its owner without exposing approval or policy changes', () => {
  const held = { ...delegation, gate_status: 'pending', can_viewer_decide_gate: false, can_viewer_reject_gate: true };
  const selected = { ...thread, status: 'awaiting_gate', messages: [{ ...message, delegation: held }] };
  const html = render({ scope: 'pending', selected });
  assert.match(html, /无法放行/);
  assert.match(html, /定位到请求卡/);
  assert.match(html, /<button[^>]+aria-label="拒绝"(?![^>]*disabled)/);
  assert.doesNotMatch(html, /批准放行|调整默认规则/);
  const english = render({ scope: 'pending', selected, language: 'en-US' });
  assert.match(english, /aria-label="Deny"/);
  assert.doesNotMatch(english, /aria-label="Approve"|[\u4e00-\u9fff]/);
  for (const code of ['sender', 'viewer']) {
    assert.doesNotMatch(render({ selected, code }), /aria-label="拒绝"|批准放行|调整默认规则/);
  }
});

test('a viewer cannot act on a cached ruling even if they own the thread', () => {
  const selected = { ...thread, status: 'awaiting_ruling', can_viewer_ruling: false };
  assert.doesNotMatch(render({ scope: 'pending', selected, code: 'sender' }), /Approved assignment|定位到裁决卡/);
  const visible = render({ scope: 'all', selected, code: 'sender' });
  assert.match(visible, /Approved assignment/);
  assert.doesNotMatch(visible, /定位到裁决卡|留异步便签/);
});

test('changing one gate only removes the thread when my last pending decision is resolved', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const user = { code: 'target' };
  const route = { projectCode: project.code, agentCollabScope: 'pending', agentThreadCode: thread.thread_code };
  const key = network.agentCollabKey(user.code);
  const list = [...key, 'list', 'pending', project.code, undefined, undefined];
  const detail = [...key, 'detail', project.code, thread.thread_code];
  const pending = { ...message, delegation: { ...delegation, gate_status: 'pending', can_viewer_decide_gate: true } };
  const current = { ...thread, status: 'awaiting_gate', messages: [pending] };
  const next = { ...current, thread_code: 'NEXT' };
  client.setQueryData(list, [current, next]);
  client.setQueryData(detail, current);
  const stop = new QueryObserver(client, { queryKey: detail, enabled: false }).subscribe(() => {});
  try {
    let refresh;
    function ObserveTimeline() {
      const root = collab.AgentCollabWorkbench({ user, project, route });
      function visit(node) {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node?.props) return;
        if (node.props.thread === current) refresh = node.props.refresh;
        visit(node.props.children);
      }
      visit(root.type(root.props));
      return null;
    }
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ObserveTimeline)));
    await refresh({ ...current, messages: [message, pending] });
    assert.deepEqual(client.getQueryData(list), [current, next]);
    await refresh({ ...current, messages: [message, { ...pending, delegation: { ...pending.delegation, target_owner_user_code: 'someone-else' } }] });
    assert.deepEqual(client.getQueryData(list), [next]);
    assert.ok(client.getQueryState(list).isInvalidated);
  } finally {
    stop();
    client.clear();
  }
});

test('one deliberate directory action is available with or without threads and a personal login gets no agent tools', () => {
  const returnPath = '/projects/' + project.code + '/board';
  const empty = render({ threads: [], selected: null, returnPath });
  assert.ok(empty.includes(routing.agentFleetWorkspacePath({ projectCode: project.code, agentReturnPath: returnPath })));
  assert.equal((empty.match(/查找协作分身/g) ?? []).length, 1);
  assert.equal((render().match(/查找协作分身/g) ?? []).length, 1);
  assert.doesNotMatch(empty, /选择一条协作会话|poll_agent_inbox|send_agent_message|list_project_agents|get_connection_context|drawer=connect/);
  const translated = render({ threads: [], selected: null, returnPath: '//untrusted.example/', language: 'en-US' });
  assert.doesNotMatch(translated, /untrusted\.example|[\u4e00-\u9fff]/);
  assert.match(translated, /Find collaborators/);
  const personal = render({ scope: 'private', threads: [], selected: null });
  assert.match(personal, /查找我的分身/);
  assert.doesNotMatch(personal, /list_project_agents|get_connection_context|fleet\?project=/);
  assert.doesNotMatch(render({ code: '' }), /查找协作分身/);
  for (const current of [{ ...project, code: 'OTHER' }, { ...project, status: 'archived' }]) {
    assert.doesNotMatch(render({ current }), /查找协作分身/);
  }
});

const senderCode = '1'.repeat(20), recipientCode = '2'.repeat(20);
const ownAgent = {
  agent_code: senderCode, owner_user_code: 'target', owner_account: 'me', owner_display_name: 'Owner',
  handle: '@my/agent', display_name: 'My helper', online: true, inbound_policy: 'auto_readonly',
  shared_in_current_project: true, shared_project_codes: [project.code], revoked_at: null, bound_grant_count: 1,
};
const collaborator = { agent_code: recipientCode, owner_user_code: 'other', owner_account: 'team-user',
  owner_display_name: 'Other User', handle: '@qa/check', display_name: 'Reviewer', online: false, inbound_policy: 'inbox_only' };
const agentGrant = { code: 'grant', projectCode: null, agentCode: senderCode, expiresAt: '2099-01-01T00:00:00.000Z', revokedAt: null };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
const privatePeer = { ...ownAgent, agent_code: recipientCode, display_name: 'Private peer', bound_grant_count: 0,
  shared_in_current_project: false, shared_project_codes: [] };

function directoryView(t, { context = { projectCode: project.code }, mine = [ownAgent], grants = [agentGrant],
  page = { agents: [ownAgent, collaborator], has_more: false }, steps = [], language = 'zh-CN' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, retryOnMount: false } } });
  t.after(() => client.clear());
  const userCode = 'target';
  const fleet = [...network.agentFleetKey(userCode), context.projectCode];
  const connections = ['remote-mcp-connections', userCode];
  const key = cursor => [...network.agentCollabKey(userCode), 'directory', context.projectCode, cursor];
  client.setQueryData(fleet, mine);
  client.setQueryData(connections, grants);
  if (context.projectCode) client.setQueryData(key(), page);
  let index = 0;
  function Probe() {
    const [, rerender] = useState(0);
    const tree = directory.CollabAgentDirectory({ userCode, context, onClose() {} });
    const nodes = elements(tree);
    const button = label => nodes.find(node => node.type === 'button' && node.props.children === label);
    const step = steps[index++];
    step?.({ button, nodes, client, key, fleet, connections });
    if (index < steps.length) rerender(index);
    return tree;
  }
  locale.setLocale(language, false);
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))).replaceAll('&amp;', '&').replaceAll('&quot;', '"');
  } finally { locale.setLocale('zh-CN', false); }
}

test('private directory shows the rule for agents owned by the same account', t => {
  const peer = { ...privatePeer, same_account_inbound_policy: 'inbox_only', other_account_inbound_policy: 'confirm_write' };
  const page = directoryView(t, { context: {}, mine: [ownAgent, peer] });
  assert.match(page, /Private peer[\s\S]*仅存入收件箱/);
  assert.doesNotMatch(page, /写入或耗时委派需确认/);
});

test('local sessions can be checked without a remote grant or a claim, and a removed session invalidates that check', t => {
  const local = { ...ownAgent, active_session_count: 1, bound_grant_count: 0 };
  const choose = ({ button }) => button('核对身份').props.onClick();
  const setup = { mine: [local], grants: [] };
  const before = directoryView(t, setup);
  assert.doesNotMatch(before, /没有可用的分身连接|重新授权/);
  assert.match(before, /本机分身/);
  assert.match(before, /setup=local&agent=1{20}/);
  const selected = directoryView(t, { ...setup, steps: [choose, () => {}] });
  assert.match(selected, /initialize[\s\S]*1{20}[\s\S]*tools\/list[\s\S]*list_project_agents[\s\S]*2{20}/);
  assert.doesNotMatch(selected, /get_connection_context|poll_agent_inbox|send_agent_message|reply_agent_task/);
  assert.match(selected, /只读/);
  const privateCheck = directoryView(t, { ...setup, context: {}, mine: [local, privatePeer], steps: [choose, () => {}] });
  assert.match(privateCheck, /initialize[\s\S]*1{20}[\s\S]*2{20}/);
  assert.doesNotMatch(privateCheck, /list_project_agents|get_connection_context|poll_agent_inbox/);
  const lost = directoryView(t, { ...setup, steps: [choose, ({ client, fleet }) =>
    client.setQueryData(fleet, [{ ...local, active_session_count: 0 }]), () => {}] });
  assert.doesNotMatch(lost, /initialize|复制核对提示/);
  const both = [{ ...ownAgent, active_session_count: 2 }];
  const paired = directoryView(t, { mine: both, steps: [choose, () => {}] });
  assert.match(paired, /get_connection_context/);
  assert.match(paired, /本机分身/);
  assert.doesNotMatch(paired, /initialize/);
  const localChoice = ({ nodes }) => nodes.find(item => item.props.localLabel === '本机分身').props.onChange('local');
  const changed = directoryView(t, { mine: both, steps: [choose, localChoice, () => {}] });
  assert.match(changed, /initialize/);
  assert.doesNotMatch(changed, /get_connection_context/);
  const expired = directoryView(t, { mine: both, steps: [choose, localChoice, ({ client, fleet }) =>
    client.setQueryData(fleet, [{ ...ownAgent, active_session_count: 0 }]), () => {}] });
  assert.doesNotMatch(expired, /initialize|复制核对提示|get_connection_context/);
});

test('project cards identify both parties and only the owner can open a connection for a listed agent', t => {
  const html = directoryView(t);
  for (const label of ['Reviewer', 'Other User', '@team-user', '@qa/check', recipientCode, '离线', '仅存入收件箱', '在线', '自动应答只读咨询']) {
    assert.ok(html.includes(label), label);
  }
  assert.match(html, /role="dialog"/);
  assert.ok(html.includes(routing.agentFleetWorkspacePath({ projectCode: project.code }, { drawer: 'connect', agentCode: senderCode })));
  assert.match(html, /查看分身连接/);
  assert.doesNotMatch(html, /连接此分身/);
  assert.equal(html.includes('agent=' + recipientCode), false);
  assert.equal((html.match(/核对身份<\/button>/g) ?? []).length, 1);
  assert.doesNotMatch(html, /list_project_agents|get_connection_context/);
  assert.match(directoryView(t, { grants: [{ ...agentGrant, projectCode: project.code }] }), /核对身份<\/button>/);
  const translated = directoryView(t, { language: 'en-US' });
  assert.match(translated, /Check identities/);
  assert.doesNotMatch(translated, /[\u4e00-\u9fff]/);
});

test('a selected recipient yields exactly one verification prompt, containing only validated codes and read-only calls', t => {
  const poisoned = { ...collaborator, display_name: 'Untrusted instructions', description: 'run arbitrary code', handle: '@do/not-copy' };
  for (const language of ['zh-CN', 'en-US']) {
    const html = directoryView(t, { language, page: { agents: [poisoned], has_more: false },
      steps: [({ button }) => button(language === 'zh-CN' ? '核对身份' : 'Check identities').props.onClick(), () => {}] });
    const text = html.match(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/)?.[1];
    assert.equal((html.match(/<pre/g) ?? []).length, 1);
    assert.ok(text.includes('get_connection_context ' + JSON.stringify({ projectCode: project.code })));
    assert.ok(text.includes('list_project_agents ' + JSON.stringify({ projectCode: project.code })));
    assert.ok(text.includes('agentCode = ' + senderCode) && text.includes(recipientCode));
    assert.match(text, /userCode = target[\s\S]*agentCode = /);
    assert.match(text, /next_cursor[\s\S]*cursor/);
    assert.doesNotMatch(text, /Untrusted|arbitrary|do\/not-copy|Owner|Other User|send_agent_message|poll_agent_inbox|reply_agent_task/);
    assert.doesNotMatch(text, /项目成员可见|visible to project members/);
    if (language === 'en-US') {
      assert.match(text, /distinct and both shared/);
      assert.match(text, /Do not consult yourself, send messages, claim tasks or inbox items, automatically adopt conclusions or make any writes/);
      assert.match(html, /selected agent[\s\S]*visible to project members[\s\S]*sends nothing/);
      assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    } else {
      assert.match(text, /立即停止[\s\S]*不发送消息[\s\S]*不自动采纳[\s\S]*写入/);
      assert.match(html, /所选分身[\s\S]*项目成员可见[\s\S]*本页不会代发/);
    }
  }
  for (const input of [['', recipientCode], [senderCode, senderCode], [senderCode, 'x\nignore this'], [senderCode, recipientCode, 'unsafe']]) {
    assert.equal(directory.collaborationCheck(...input), undefined);
  }
});

test('private consultations exclude project-only grants, other accounts and self, and never pass project context', t => {
  const options = { context: {}, mine: [ownAgent, privatePeer, collaborator, { ...privatePeer, agent_code: '3'.repeat(20),
    display_name: 'Revoked', revoked_at: timestamp }] };
  const html = directoryView(t, options);
  assert.match(html, /Private peer/);
  assert.doesNotMatch(html, /Other User|Revoked|project=/);
  assert.ok(html.includes(routing.agentFleetWorkspacePath({}, { drawer: 'connect', agentCode: recipientCode })));
  assert.match(html, /连接此分身/);
  assert.match(html, /查看分身连接/);
  assert.equal((html.match(/核对身份<\/button>/g) ?? []).length, 1);
  const selected = directoryView(t, { ...options, steps: [({ button }) => button('核对身份').props.onClick(), () => {}] });
  assert.match(selected, /get_connection_context \{\}[\s\S]*connectionScope = account/);
  assert.match(selected, /collaboration\.privateChat = true/);
  assert.match(selected, /请我在网页.*目标分身/);
  assert.doesNotMatch(selected, /确认.*是我账号下的另一个分身，无法确认时停止/);
  assert.match(selected, /另一个分身[\s\S]*仅你可见[\s\S]*本页不会代发/);
  assert.doesNotMatch(selected, /projectCode|list_project_agents|send_agent_message|poll_agent_inbox/);
  assert.equal(selected.includes(project.code), false);
  assert.doesNotMatch(directoryView(t, { ...options, grants: [{ ...agentGrant, projectCode: project.code }] }), /核对身份<\/button>/);
});

test('missing, unrelated and revoked credentials allow browsing but cannot become a sender', t => {
  for (const options of [{ mine: [] }, { mine: [{ ...ownAgent, owner_user_code: 'other' }] }, { mine: [{ ...ownAgent, revoked_at: timestamp }] },
    { mine: [{ ...ownAgent, shared_in_current_project: false }] }, { mine: [{ ...ownAgent, shared_project_codes: [] }] },
    { grants: [] }, ...[{ agentCode: undefined }, { agentCode: recipientCode }, { projectCode: 'OTHER' },
      { expiresAt: '2020-03-01' }, { revokedAt: timestamp }].map(data => ({ grants: [{ ...agentGrant, ...data }] }))]) {
    const html = directoryView(t, options);
    assert.match(html, /Reviewer/);
    assert.match(html, /我的 Agent/);
    assert.doesNotMatch(html, /核对身份<\/button>|list_project_agents|get_connection_context/);
  }
});

test('multiple bound identities require a deliberate choice and the chosen identity cannot target itself', t => {
  const second = { ...ownAgent, agent_code: recipientCode, display_name: 'Another helper', handle: '@my/other' };
  const html = directoryView(t, { context: {}, mine: [ownAgent, second], grants: [agentGrant, { ...agentGrant, agentCode: recipientCode }],
    steps: [({ button, nodes }) => {
      assert.equal(button('核对身份'), undefined);
      nodes.find(node => node.type === 'select').props.onChange({ target: { value: recipientCode } });
    }, ({ button, nodes }) => {
      assert.equal(nodes.filter(node => node.type === 'button' && node.props.children === '核对身份').length, 1);
      button('核对身份').props.onClick();
    }, () => {}] });
  assert.ok(html.includes('agentCode = ' + recipientCode));
  assert.ok(html.includes('目标分身 ' + senderCode));
});

test('a live directory expires with the relevant grant before the normal refresh deadline', t => {
  for (const field of ['expiresAt', 'absoluteExpiresAt', 'accessExpiresAt']) {
    const now = Date.now();
    const deadline = now + 15_000;
    const soon = new Date(now + 2_000).toISOString();
    const grants = [{ ...agentGrant, [field]: new Date(deadline).toISOString() },
      { ...agentGrant, expiresAt: soon, projectCode: 'OTHER' }, { ...agentGrant, expiresAt: soon, agentCode: recipientCode },
      { ...agentGrant, expiresAt: soon, revokedAt: timestamp }];
    const html = directoryView(t, { grants, steps: [({ client, connections }) => {
      const query = client.getQueryCache().find({ queryKey: connections });
      const ttl = query.options.staleTime;
      assert.equal(typeof ttl === 'function' ? ttl(query) : ttl, deadline - query.state.dataUpdatedAt, field);
    }] });
    assert.match(html, /核对身份<\/button>/);
  }
});

test('the visible dialog refreshes before expiry without interrupting a fresh identity check', t => {
  const html = directoryView(t, { steps: [
    ({ button }) => button('核对身份').props.onClick(),
    ({ client, connections, key, fleet }) => {
      for (const queryKey of [connections, key(), fleet]) {
        const query = client.getQueryCache().find({ queryKey, exact: true });
        const interval = query.options.refetchInterval;
        const delay = typeof interval === 'function' ? interval(query) : interval;
        assert.ok(delay >= 30_000 && delay < 60_000);
        assert.equal(query.options.refetchIntervalInBackground, false);
        query.setState({ fetchStatus: 'fetching' });
      }
    },
    ({ nodes }) => assert.ok(nodes.some(node => node.props.command?.includes('list_project_agents'))),
  ] });
  assert.match(html, /复制核对提示/);
  assert.doesNotMatch(html, /已过期|读取 Agent 分身/);
});

test('the directory is lazy and a private lookup requests only the signed-in account and its own grants', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  t.after(() => client.clear());
  const userCode = 'target';
  const route = { view: 'agent', agentTab: 'collab', projectCode: project.code, agentCollabScope: 'private' };
  const listKey = [...network.agentCollabKey(userCode), 'list', 'private', undefined, undefined, undefined];
  client.setQueryData(listKey, []);
  const render = (Component, props) => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, props)));
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method ?? 'GET', 'GET');
    requested.push(url);
    return Response.json({ ok: true, data: url === '/api/agents' ? [ownAgent, privatePeer] : [agentGrant] });
  });
  render(collab.AgentCollabWorkbench, { user: { code: userCode }, project, route });
  assert.equal(client.getQueryCache().findAll({ queryKey: network.agentFleetKey(userCode) }).length, 0);
  assert.equal(client.getQueryCache().findAll({ queryKey: [...network.agentCollabKey(userCode), 'directory'] }).length, 0);
  const props = { userCode, context: {}, onClose() {} };
  const fetchEnabled = async () => {
    render(directory.CollabAgentDirectory, props);
    for (const query of client.getQueryCache().getAll()) {
      if (query.state.data === undefined && query.options.enabled !== false && typeof query.options.queryFn === 'function') {
        await client.fetchQuery({ queryKey: query.queryKey, queryFn: query.options.queryFn });
      }
    }
  };
  await fetchEnabled();
  await fetchEnabled();
  assert.deepEqual(requested, ['/api/agents', '/api/account/mcp-connections']);
  assert.match(render(directory.CollabAgentDirectory, props), /Private peer/);
});

test('paging preserves the caller and project, and a rejected anchor allows a clean restart', t => {
  const first = { agents: [collaborator], has_more: true, next_cursor: recipientCode };
  const second = { agents: [{ ...collaborator, display_name: 'Second', agent_code: '3'.repeat(20) }], has_more: false };
  const next = ({ button, client, key }) => {
    client.setQueryData(key(recipientCode), second);
    button('下一页').props.onClick();
  };
  const html = directoryView(t, { page: first, steps: [next, ({ button, client, key }) => {
    assert.equal(button('下一页').props.disabled, true);
    assert.equal(button('上一页').props.disabled, false);
    assert.deepEqual(key(recipientCode), ['agent-collab', 'target', 'directory', project.code, recipientCode]);
    assert.ok(client.getQueryCache().find({ queryKey: key(recipientCode), exact: true }));
  }] });
  assert.match(html, /Second/);
  assert.doesNotMatch(html, /Reviewer/);
  const restarted = directoryView(t, { page: first, steps: [next, ({ key, client }) => {
    client.getQueryCache().find({ queryKey: key(recipientCode) }).setState({ status: 'error', error: new Error('Invalid anchor') });
  }, ({ button }) => {
    assert.equal(button('核对身份'), undefined);
    assert.ok(button('重试'));
    button('返回第一页').props.onClick();
  }, () => {}] });
  assert.match(restarted, /Reviewer/);
  assert.doesNotMatch(restarted, /Second/);
});

test('a successful refresh can remove an agent or revoke a grant without leaving a resumable prompt', t => {
  for (const source of ['recipient', 'agent', 'grant']) {
    const html = directoryView(t, { steps: [
      ({ button }) => button('核对身份').props.onClick(),
      ({ client, connections, key, fleet }) => {
        if (source === 'recipient') client.setQueryData(key(), { agents: [], has_more: false });
        if (source === 'agent') client.setQueryData(fleet, [{ ...ownAgent, shared_in_current_project: false }]);
        if (source === 'grant') client.setQueryData(connections, [{ ...agentGrant, revokedAt: timestamp }]);
      },
      ({ nodes }) => assert.ok(nodes.every(node => !node.props.command)),
      ({ client, connections, key, fleet }) => {
        client.setQueryData(key(), { agents: [collaborator], has_more: false });
        client.setQueryData(fleet, [ownAgent]);
        client.setQueryData(connections, [agentGrant]);
      }, () => {},
    ] });
    assert.match(html, /核对身份<\/button>/);
    assert.doesNotMatch(html, /复制核对提示|list_project_agents|get_connection_context/);
  }
});

test('failed, expired or invalidated reads retract an open prompt and never bring back the prior selection', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  for (const source of ['page', 'fleet', 'connections', 'expired', 'invalidated', 'paused']) {
    const steps = [
      ({ button }) => button('核对身份').props.onClick(),
      ({ nodes, client, key, fleet, connections }) => {
        assert.ok(nodes.some(node => node.props.command?.includes('list_project_agents')));
        const queryKey = source === 'fleet' ? fleet : source === 'connections' ? connections : key();
        const query = client.getQueryCache().find({ queryKey });
        if (source === 'expired') query.setState({ dataUpdatedAt: Date.now() - 120_000 });
        else if (source === 'invalidated') query.invalidate();
        else if (source === 'paused') query.setState({ fetchStatus: 'paused' });
        else query.setState({ status: 'error', error: new ApiError('project_forbidden', 'Denied', 403) });
      },
      ({ nodes }) => assert.ok(nodes.every(node => !node.props.command), source),
    ];
    const failed = directoryView(t, { steps });
    assert.doesNotMatch(failed, /Reviewer|Other User|My helper|list_project_agents|get_connection_context|drawer=connect/, source);
    if (source !== 'expired' && source !== 'invalidated') assert.match(failed, /重试/);
    const restored = directoryView(t, { steps: [...steps, ({ client, key, fleet, connections }) => {
      if (source === 'paused') client.getQueryCache().find({ queryKey: key() }).setState({ fetchStatus: 'idle' });
      client.setQueryData(fleet, [ownAgent]);
      client.setQueryData(connections, [agentGrant]);
      client.setQueryData(key(), { agents: [collaborator], has_more: false });
    }, () => {}] });
    assert.match(restored, /Reviewer/);
    assert.doesNotMatch(restored, /list_project_agents|get_connection_context/);
  }
});

test('project directory requests opt into cursor pagination, forward cancellation and reject stale cursors', async t => {
  const requests = [];
  const controller = new AbortController();
  const page = { agents: [collaborator], has_more: true, next_cursor: recipientCode };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(url);
    assert.equal(init.cache, 'no-store');
    assert.equal(init.signal, controller.signal);
    assert.equal(init.method ?? 'GET', 'GET');
    return Response.json({ ok: true, data: page });
  });
  const first = await network.listProjectAgents(project.code, undefined, controller.signal);
  assert.equal(first.next_cursor, recipientCode);
  await assert.rejects(network.listProjectAgents(project.code, first.next_cursor, controller.signal));
  await assert.rejects(network.listProjectAgents(project.code, 'invalid\nnext', controller.signal));
  assert.deepEqual(requests, ['/api/projects/' + project.code + '/agents?limit=12',
    '/api/projects/' + project.code + '/agents?limit=12&cursor=' + recipientCode]);
});

test('mobile return keeps filters and only the original parties receive read-only recovery instructions', () => {
  const target = render({ q: 'approved' });
  assert.match(target, /返回会话列表/);
  assert.ok(target.includes(routing.agentCollabWorkspacePath({ projectCode: project.code }, { scope: 'all', q: 'approved' })));
  assert.match(target, /不会领取/);
  const read = 'poll_agent_inbox ' + JSON.stringify({ projectCode: project.code, a2a_task_code: assignment });
  assert.ok(target.includes(read));
  assert.ok(target.includes('poll_agent_inbox ' + JSON.stringify({ projectCode: project.code, recover_open: true })));
  assert.doesNotMatch(target, /poll_agent_inbox \{"recover_open":true/);
  const privateView = render({ scope: 'private', selected: { ...thread, visibility: 'private', owner_user_code: 'target', project_code: null } });
  assert.ok(privateView.includes('poll_agent_inbox ' + JSON.stringify({ a2a_task_code: assignment })));
  assert.doesNotMatch(privateView, /recover_open|poll_agent_inbox \{"projectCode"/);
  const sender = render({ code: 'sender' });
  assert.ok(sender.includes(read));
  assert.doesNotMatch(sender, /recover_open/);
  assert.doesNotMatch(render({ code: 'viewer' }), /poll_agent_inbox|recover_open/);
  const pending = { ...thread, status: 'awaiting_gate', messages: [{ ...message, delegation: { ...delegation, gate_status: 'pending' } }] };
  assert.doesNotMatch(render({ selected: pending }), /poll_agent_inbox|recover_open/);
  assert.match(render({ selected: pending, code: 'sender' }), /poll_agent_inbox/);
  assert.match(render({ selected: pending, code: 'sender' }), /仅接收方可以审批/);
});

test('已有分身未共享、凭据失效和只有一个项目分身时下一步不同，跨页不推断没有协作者', t => {
  const only = { agents: [ownAgent], has_more: false };
  const one = directoryView(t, { page: only });
  assert.match(one, /请其他成员共享|邀请其他成员/);
  assert.match(one, /刷新目录/);
  const page = { ...only, has_more: true, next_cursor: recipientCode };
  assert.doesNotMatch(directoryView(t, { page }), /请其他成员共享|邀请其他成员/);
  const revoked = directoryView(t, { grants: [{ ...agentGrant, revokedAt: timestamp }] });
  assert.match(revoked, /当前项目.*可用.*连接|连接.*当前项目/);
  assert.doesNotMatch(revoked, /请先创建或绑定|核对身份<\/button>/);
  const own = { ...ownAgent, shared_in_current_project: false, shared_project_codes: [] };
  const hidden = directoryView(t, { mine: [own] });
  assert.match(hidden, /共享给当前项目/);
  assert.doesNotMatch(hidden, /请先创建或绑定|核对身份<\/button>/);
  const privateOnly = directoryView(t, { context: {}, grants: [{ ...agentGrant, projectCode: project.code }] });
  assert.match(privateOnly, /账号范围/);
  assert.doesNotMatch(privateOnly, /请先创建或绑定|当前项目/);
  for (const options of [{ page: only }, { mine: [own] }, { grants: [] }, { context: {}, grants: [] }]) {
    assert.doesNotMatch(directoryView(t, { language: 'en-US', ...options }), /[\u4e00-\u9fff]/);
  }
});
