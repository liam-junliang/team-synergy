import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, routing, i18n;
before(async () => {
  vite = await createSsrServer();
  [routing, i18n] = await Promise.all(['workspaceRouting.ts', 'i18n.ts'].map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => vite?.close());
afterEach(() => i18n.setLocale('zh-CN', false));
const project = { code: 'P-01', team_code: 'TEAM', name: '项目 01', role: 'owner', status: 'active' };
const brief = {
  project_code: project.code, total: 8, cancelled: 2, closed: 3, blocked: 1, failed: 0, submitted: 1,
  my_execution_count: 1, my_review_count: 1, my_coordination_count: 0, items: [
    { task_code: 'T-34', title: 'Handle a blocker', status: 'blocked', responsibility: 'execution' },
    { task_code: 'T-56', title: 'Review the evidence', status: 'submitted', responsibility: 'review' },
  ],
};
function render(component, props, entries = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, value] of entries) client.setQueryData(key, value);
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component, props)));
  } finally { client.clear(); }
}

test('board focus is preserved in task and return links and never inferred from invalid input', async () => {
  for (const focus of ['execution', 'review', 'coordination', 'attention']) {
    const board = routing.taskBoardPath(project.code, focus);
    assert.equal(board, '/projects/P-01/board?focus=' + focus);
    const task = routing.taskWorkspacePath(project.code, 'T-34', focus);
    assert.deepEqual(routing.parseWorkspacePath(task), { view: 'board', projectCode: project.code, boardFocus: focus, taskCode: 'T-34' });
    const link = routing.agentFleetWorkspacePath({ projectCode: project.code, agentReturnPath: task }, { drawer: 'connect' });
    assert.equal(routing.parseWorkspacePath(link).agentReturnPath, task);
  }
  const { projectSwitchPath } = await vite.ssrLoadModule('/src/projectSwitching.ts');
  assert.equal(projectSwitchPath(routing.parseWorkspacePath('/projects/P-01/board?task=T-34&focus=review'), 'P-02'), '/projects/P-02/board?focus=review');
  assert.equal(routing.taskBoardPath(project.code, 'all'), '/projects/P-01/board');
  for (const query of ['focus=unknown', 'focus=execution&focus=review', 'create=task&task=T-34', 'create=task&create=task']) {
    const route = routing.parseWorkspacePath('/projects/P-01/board?' + query);
    assert.equal(route.boardFocus, undefined);
    assert.equal(route.createTask, undefined);
  }
  assert.equal(routing.parseWorkspacePath('/projects/P-01/board?create=task').createTask, true);
});

test('home exposes only current user work and scopes every continuation to the current project', async () => {
  const { ProjectDeliveryPanel } = await vite.ssrLoadModule('/src/ProjectDeliveryPanel.tsx');
  const entries = [
    [['project-delivery-brief', project.code, 'U1'], brief],
    [['agent-collab', 'U1', 'pending-count', project.code], { thread_count: 2 }],
  ];
  const html = render(ProjectDeliveryPanel, { project, viewerCode: 'U1' }, entries);
  assert.match(html, /我的待办/);
  assert.match(html, /50%/);
  assert.match(html, /href="\/projects\/P-01\/board\?focus=review"/);
  assert.match(html, /href="\/projects\/P-01\/board\?task=T-34&amp;focus=execution"/);
  assert.match(html, /href="\/agent\/collab\?project=P-01[^"]*scope=pending"/);
  assert.match(html, /Review the evidence/);
  for (const props of [{ project, viewerCode: 'U2' }, { project: { ...project, code: 'P-02' }, viewerCode: 'U1' }]) {
    const pending = render(ProjectDeliveryPanel, props, entries);
    assert.doesNotMatch(pending, /Handle a blocker|Review the evidence|50%|暂无待办|还没有任务/);
  }
  i18n.setLocale('en-US', false);
  assert.doesNotMatch(render(ProjectDeliveryPanel, { project, viewerCode: 'U1' }, entries), /[\u4e00-\u9fff]/);
});

test('empty projects suggest a first action without sending read-only viewers to a write form', async () => {
  const { ProjectDeliveryPanel } = await vite.ssrLoadModule('/src/ProjectDeliveryPanel.tsx');
  const empty = { ...brief, items: [], total: 0, cancelled: 0, closed: 0, submitted: 0, blocked: 0, my_review_count: 0, my_execution_count: 0 };
  const show = (role, data = empty) => render(ProjectDeliveryPanel, { project: { ...project, role }, viewerCode: 'U1' }, [
    [['project-delivery-brief', project.code, 'U1'], data],
  ]);
  assert.match(show('owner'), /board\?create=task/);
  assert.match(show('member'), /board\?create=task/);
  assert.match(show('admin'), /创建草稿后分派/);
  assert.match(show('member'), /项目负责人或管理员分派/);
  assert.doesNotMatch(show('member'), /创建草稿后分派给执行人/);
  assert.doesNotMatch(show('viewer'), /board\?create=task/);
  assert.match(show('viewer'), /只读/);
  const cancelled = show('owner', { ...empty, total: 4, cancelled: 4 });
  assert.doesNotMatch(cancelled, /NaN|Infinity|100%|0 \/ 0|创建第一个任务|focus=attention/);
  assert.match(cancelled, /全部任务已取消/);
  const done = show('owner', { ...empty, total: 4, cancelled: 1, closed: 3 });
  assert.match(done, /100%/);
  assert.match(done, /交付已完成/);
  assert.match(done, /查看交付记录/);
  assert.match(done, /\/agent\/memory\?project=P-01.*memory_view=experiences/);
  assert.doesNotMatch(done, /focus=attention|创建第一个任务|未分派的任务/);
  const almost = show('member', { ...empty, total: 200, closed: 199 });
  assert.doesNotMatch(almost, /100%|交付已完成/);
  assert.match(almost, /99%/);
});

test('the agent handoff only contains safe identifiers, valid read commands and explicit stop conditions', async () => {
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const web = agentStarterPrompt('zh-CN', { projectCode: 'P-01', taskCode: 'T-34', mode: 'remote' });
  assert.match(web, /get_connection_context/);
  assert.match(web, /get_task_workflow/);
  assert.match(web, /"task_code":"T-34"/);
  assert.match(web, /只读/);
  assert.match(web, /停止/);
  const cli = agentStarterPrompt('en-US', { projectCode: 'P-01', taskCode: 'T-34', mode: 'local' });
  assert.match(cli, /tsp tools call get_project_delivery_brief --project P-01/);
  assert.match(cli, /tsp task status T-34\ntsp task workflow T-34/);
  assert.doesNotMatch(cli, /[\u4e00-\u9fff]|claim |submit |verify /);
  assert.match(agentStarterPrompt('en-US', { mode: 'remote' }), /list_projects[\s\S]*nextOffset/);
  for (const mode of ['remote', 'local']) {
    const docs = agentStarterPrompt('en-US', { projectCode: 'P-01', mode, goal: 'materials' });
    assert.match(docs, /nextOffset[\s\S]*not checked/i);
    assert.ok(docs.includes(mode === 'local' ? '--offset' : 'offset'));
  }
  for (const projectCode of [undefined, '', 'P01 & copy', 'X\nINJECT', '--help', 'P;$x']) {
    const raw = agentStarterPrompt('zh-CN', { projectCode, taskCode: 'T-34', mode: 'local' });
    assert.doesNotMatch(raw, /T-34|PROJECT_CODE|--project|--help|INJECT|P01|\$x/);
  }
});

test('pending badge reads counts only, without caching, and keeps project scope', async t => {
  const { getPendingThreadCount } = await vite.ssrLoadModule('/src/agentNetworkApi.ts');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([String(url), init.cache]);
    return Response.json({ ok: true, data: { thread_count: 3 } });
  });
  assert.deepEqual(await getPendingThreadCount('P-01'), { thread_count: 3 });
  await getPendingThreadCount();
  assert.deepEqual(calls, [['/api/agent-collab/pending-count?project=P-01', 'no-store'], ['/api/agent-collab/pending-count', 'no-store']]);
});

test('ad hoc work requires a live feature and explicit acceptance, never assigns or runs the draft', async () => {
  const { draftInput, TaskDraftDialog } = await vite.ssrLoadModule('/src/TaskDraftDialog.tsx');
  const values = { title: '  Handle a return ', brief: '  ', acceptance: '  send receipt\n\n persist state ', profile: 'builder' };
  const feature = { project_code: project.code, status: 'active', code: 'F1', title: 'Orders' };
  assert.deepEqual(draftInput(feature, values), {
    title: 'Handle a return', feature_code: 'F1', source: 'ad-hoc', profile: 'builder',
    acceptance: [{ id: 'AC-1', text: 'send receipt' }, { id: 'AC-2', text: 'persist state' }],
  });
  assert.equal(draftInput(undefined, values), null);
  assert.equal(draftInput({ ...feature, status: 'archived' }, values), null);
  assert.equal(draftInput(feature, { ...values, acceptance: ' \n ' }), null);
  const show = (role, features = []) => render(TaskDraftDialog,
    { project: { ...project, role }, onClose() {} }, [[['features', project.code], features]]);
  assert.match(show('owner'), /创建功能并继续/);
  assert.doesNotMatch(show('member'), /创建功能并继续/);
  assert.match(show('member'), /复制请求/);
  assert.match(show('member'), /刷新功能列表/);
  assert.doesNotMatch(show('viewer'), /复制请求|刷新功能列表/);
  const handoff = render(TaskDraftDialog, { project: { ...project, role: 'member' }, onClose() {} }, [
    [['features', project.code], []],
    [['members', project.code], [
      { code: 'M1', display_name: 'Owner name', role: 'owner' },
      { code: 'M2', display_name: 'Admin name', role: 'member', effective_role: 'admin' },
      { code: 'M3', display_name: 'Former manager', role: 'admin', effective_role: 'viewer' },
    ]],
  ]);
  assert.match(handoff, /Owner name/);
  assert.match(handoff, /Admin name/);
  assert.doesNotMatch(handoff, /Former manager/);
  assert.doesNotMatch(show('viewer', [feature]), /创建草稿/);
  const writable = show('member', [feature, { ...feature, code: 'F2', title: 'Archived', status: 'archived' }]);
  assert.match(writable, /创建草稿/);
  assert.match(writable, /Orders/);
  assert.doesNotMatch(writable, /Archived|复制请求/);
  i18n.setLocale('en-US', false);
  for (const html of [show('owner'), show('member'), show('member', [feature])]) {
    assert.match(html, /项目 01/);
    assert.doesNotMatch(html.replaceAll('项目 01', ''), /[\u4e00-\u9fff]/);
  }
});

test('progress on the board excludes cancellations but still shows them in the distribution', async () => {
  const { BoardInsights } = await vite.ssrLoadModule('/src/App.tsx');
  const html = render(BoardInsights, { total: 8, completed: 3, columns: [
    { id: 'done', title: '已完成', count: 3 }, { id: 'cancelled', title: '已取消', count: 2 },
  ], updatedAt: 0, isFetching: false });
  assert.match(html, />50%</);
  assert.match(html, /已取消/);
  const show = (total, completed, count) => render(BoardInsights, { total, completed,
    columns: [{ id: 'cancelled', title: '已取消', count }], updatedAt: 0, isFetching: false });
  assert.match(show(201, 199, 1), />99%</);
  assert.doesNotMatch(show(6, 0, 6), /role="progressbar"|0 \/ 0/);
});

test('task next actions follow the live role and snapshot, not just the task status', async () => {
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const task = { code: 'T-34', project_code: project.code, status: 'assigned', assignee_code: 'U1', base_snapshot: 3,
    runs: [], acceptance: [{ id: 'AC-1', text: 'No duplicates' }] };
  function show(status, viewerCode, delivery, execution = {}) {
    return render(TaskWorkflowPanel, { task: { ...task, status }, viewerCode }, [
      [['task-web-workflow', task.code], { execution: { base_snapshot: 3, ...execution }, delivery: { base_snapshot: 3, ...delivery } }],
    ]);
  }
  const mine = show('assigned', 'U1', { can_record_delivery: true });
  assert.match(mine, /本机领取/);
  assert.match(mine, /\/agent\/fleet\?project=P-01.*setup=local/);
  assert.doesNotMatch(show('assigned', 'U2', {}), /本机领取/);
  assert.match(show('submitted', 'U2', { can_start_review: true }), /逐项核对/);
  assert.doesNotMatch(show('submitted', 'U2', { can_start_review: true, base_snapshot: 2 }), /逐项核对/);
  assert.match(show('submitted', 'U1', { can_assign_review: true }), /成果作者以外/);
  const waiting = show('submitted', 'U2', { reviewer_code: 'U2', review_status: 'needs_evidence' }, { reason: 'project_forbidden' });
  assert.match(waiting, /执行人补交后/);
  assert.doesNotMatch(waiting, /没有执行此操作的权限/);
  const afterSupplement = show('submitted', 'U1', { reviewer_code: 'U2', can_assign_review: true, reason: 'task_review_self' });
  assert.match(afterSupplement, /请等待验收结果/);
  assert.doesNotMatch(afterSupplement, /请由成果作者以外/);
  assert.match(show('submitted', 'U1', { reason: 'task_handover_pending' }), /正在交接/);
  const missing = show('assigned', 'U1', { reason: 'dependency_missing' });
  assert.match(missing, /依赖已失效[\s\S]*项目负责人/);
  assert.doesNotMatch(missing, /本机领取|登记交付/);
  const downgraded = show('assigned', 'U1', { reason: 'project_forbidden' });
  assert.match(downgraded, /只读权限[\s\S]*联系项目负责人/);
  assert.doesNotMatch(downgraded, /本机领取|登记交付|<section aria-label="任务操作"[\s\S]*<button/);
  const replaced = show('assigned', 'U2', { assignee_unavailable: true, can_record_delivery: true }, { can_manage: true });
  assert.match(replaced, /执行人已无法继续[\s\S]*改派任务/);
  assert.doesNotMatch(replaced, /等待执行人领取/);
  const fallback = show('submitted', 'U2', { assignee_unavailable: true, can_record_delivery: true, review_status: 'needs_evidence' }, { can_manage: true });
  assert.match(fallback, /执行人已无法继续[\s\S]*代为补充/);
  assert.doesNotMatch(fallback, /执行人补交后/);
  const closed = show('closed', 'U2', {}, { reason: 'project_forbidden' });
  assert.match(closed, /此任务已结束/);
  assert.doesNotMatch(closed, /没有执行此操作/);
  assert.match(show('verified', 'U2', {}, { reason: 'project_forbidden' }), /等待项目负责人或管理员关闭任务/);
  assert.match(show('failed', 'U1', { review_status: 'returned' }), /重新分派/);
  assert.match(show('blocked', 'U1', {}), /阻塞原因/);
  assert.match(show('ready', 'U1', {}), /等待项目负责人或管理员分派/);
});

test('first read is scoped to the selected active project and returns to the task only in that project', async () => {
  const { AgentConnectionWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const user = { code: 'U', account: 'reader', display_name: 'Reader' };
  const config = [['platform-client-config'], { remote_mcp_url: 'https://example.test/mcp', public_web_url: null, public_api_url: null }];
  const task = routing.taskWorkspacePath('P-01', 'T-34', 'review');
  function guide(setup, target = task, current = project) {
    return render(AgentConnectionWorkspace, { user, project: current, setup, route: { view: 'agent', projectCode: 'P-01', agentReturnPath: target } },
      [config, [['remote-mcp-connections', 'U'], []], [['task', 'T-34'], { code: 'T-34', project_code: 'P-01' }],
        [['task', 'T-35'], { code: 'T-35', project_code: 'P-02' }]]);
  }
  const http = guide();
  assert.match(http, /get_task_workflow/);
  assert.match(http, /T-34/);
  assert.match(http, /\/projects\/P-01\/board\?task=T-34&amp;focus=review/);
  assert.match(http, /@reader/);
  assert.match(http, /核对后返回任务/);
  const local = guide('local');
  assert.match(local, /tsp task status T-34/);
  assert.match(local, /tsp task workflow T-34/);
  assert.match(local, /tsp task claim --help/);
  assert.match(local, /tsp task attach --help/);
  assert.doesNotMatch(local, /tsp task (?:claim|attach) T-34/);
  assert.doesNotMatch(guide('local', routing.taskWorkspacePath('P-02', 'T-12')), /T-12/);
  assert.doesNotMatch(guide('local', routing.taskWorkspacePath('P-01', 'T-35')), /tsp task (status|workflow) T-35/);
  assert.doesNotMatch(guide('local', task, { ...project, status: 'archived' }), /T-34|--project P-01|tsp project bind/);
  assert.doesNotMatch(guide('local', task, { ...project, code: 'P-01 && USER_INPUT' }), /USER_INPUT|--project P-01|tsp project bind/);
  assert.match(guide('capture'), /<details open=""[^>]*>[\s\S]*配置会话采集/);
  assert.doesNotMatch(guide('capture'), /tsp memory native install/);
  i18n.setLocale('en-US', false);
  for (const html of [guide(), guide('local')]) {
    assert.doesNotMatch(html.replaceAll(project.name, ''), /[\u4e00-\u9fff]/);
  }
});

test('grant scope, access expiry and refresh failures never imply a verified host', async () => {
  const { matchingGrantStatus } = await vite.ssrLoadModule('/src/RemoteMcpConnectionGuide.tsx');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const future = '2026-08-02T00:00:00Z', past = '2026-01-01T00:00:00Z';
  const basic = { code: 'R', expiresAt: future, projectCode: null, revokedAt: null };
  const match = (...rows) => matchingGrantStatus(rows.map(value => ({ ...basic, ...value })), 'P-01', now);
  assert.equal(match(), 'none');
  assert.equal(match({}), 'authorized');
  assert.equal(match({ projectCode: 'P-02' }), 'other');
  assert.equal(match({ agentCode: 'A1' }), 'agent');
  assert.equal(match({ projectCode: 'P-01', accessExpiresAt: past, canRefresh: true }), 'refresh');
  assert.equal(match({ expiresAt: 'not-a-date' }), 'reconnect');
  assert.equal(match({ accessExpiresAt: past }), 'reconnect');
  assert.equal(match({ absoluteExpiresAt: past }), 'reconnect');
  assert.equal(match({ revokedAt: past }, { expiresAt: past }), 'reconnect');
  assert.equal(match({ lastRefreshFailedAt: past, lastRefreshFailureReason: 'access_lost' }), 'reconnect');
  assert.equal(match({ accessExpiresAt: past }, { projectCode: 'P-01' }), 'authorized');
});

test('tool discovery prompts ask for a permitted read-only schema before use', async () => {
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const http = agentStarterPrompt('zh-CN', { mode: 'remote', projectCode: project.code, goal: 'tools' });
  const input = JSON.parse(http.split('\n').find(line => line.startsWith('search_tools ')).slice(13));
  assert.deepEqual(input, { projectCode: project.code, query: 'get_project_delivery_brief', access: 'read', includeSchema: true });
  const local = agentStarterPrompt('en-US', { mode: 'local', projectCode: project.code, goal: 'tools' });
  assert.match(local, /tsp project list[\s\S]*tsp tools search get_project_delivery_brief --access read --schema/);
  assert.ok(local.includes(project.code));
  assert.doesNotMatch(local, /tsp tools search .*--project/);
});

test('fleet guides first-time account use separately from publishing or connecting a named agent', async () => {
  const { AgentFleetWorkbench } = await vite.ssrLoadModule('/src/AgentFleetWorkbench.tsx');
  const user = { code: 'U', account: 'reader', display_name: 'Reader' };
  const route = { view: 'agent', agentTab: 'fleet', projectCode: project.code, agentReturnPath: '/projects/P-01/overview' };
  const agent = { owner_user_code: user.code, agent_code: 'A', display_name: 'Review agent', handle: '@user/review', harness_kind: 'codex', default_profile: 'verifier',
    skills: [], shared_project_codes: [], active_session_count: 0, bound_grant_count: 0, unread_inbox_count: 0, inbound_policy: 'manual' };
  const show = rows => render(AgentFleetWorkbench, { user, route, project }, [[['agent-fleet', 'U', project.code], rows]]);
  const empty = show([]);
  assert.match(empty, /查看项目和待办无需创建分身/);
  assert.match(empty, /project=P-01&amp;return=%2Fprojects%2FP-01%2Foverview&amp;drawer=connect/);
  assert.doesNotMatch(empty, /当前在线|🔌|📖|list_project_agents/);
  const unshared = show([agent]);
  assert.match(unshared, /共享后，项目成员可找到此分身/);
  assert.doesNotMatch(unshared, /授权时选择此分身|project=P-01[^"]*drawer=connect&amp;agent=/);
  assert.match(unshared, /href="\/agent\/fleet\?drawer=connect&amp;agent=A"/);
  assert.match(unshared, /核对分身编码/);
  const published = show([{ ...agent, shared_project_codes: [project.code], shared_in_current_project: true }]);
  assert.match(published, /接入此分身/);
  const local = show([{ ...agent, shared_project_codes: [project.code], shared_in_current_project: true, active_session_count: 1 }]);
  assert.match(local, /drawer=connect&amp;setup=local&amp;agent=A/);
  assert.match(local, /核对本机分身/);
  assert.doesNotMatch(local, /配置 HTTP Connector|list_project_agents/);
  assert.match(published, /drawer=connect&amp;agent=A/);
  assert.doesNotMatch(show([agent]), /list_project_agents/);
  const shared = { ...agent, shared_project_codes: [project.code], shared_in_current_project: true, bound_grant_count: 1 };
  assert.match(show([shared]), /list_project_agents/);
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const target = { mode: 'remote', projectCode: project.code, goal: 'agents' };
  for (const agentCode of ['A', 'second-2']) {
    assert.ok(show([{ ...shared, agent_code: agentCode }]).includes('agentCode = ' + agentCode));
    const read = agentStarterPrompt('en-US', { ...target, agentCode });
    assert.ok(read.includes('agentCode = ' + agentCode));
    assert.match(read, /get_connection_context[\s\S]*agentCode = .*stop[\s\S]*list_project_agents/i);
  }
  for (const agentCode of [undefined, 'A\nmalicious']) {
    assert.doesNotMatch(agentStarterPrompt('zh-CN', { ...target, agentCode }), /malicious|list_project_agents/);
  }
  assert.match(show([shared]), /collab\?project=P-01/);
  assert.doesNotMatch(show([{ ...shared, revoked_at: '2026-01-01' }]), /list_project_agents/);
  i18n.setLocale('en-US', false);
  assert.doesNotMatch(show([]), /[\u4e00-\u9fff]/);
});

test('the detailed agent reference preserves placeholders for untrusted codes and starts with read-only discovery', async () => {
  const { applyGuideProjectCode, buildConciseAgentGuidePrompt } = await vite.ssrLoadModule('/src/AgentUsageGuide.tsx');
  for (const code of ['--help', 'P & RUN', 'P\ncmd', 'A;B']) {
    assert.equal(applyGuideProjectCode('PROJECT_CODE', code), 'PROJECT_CODE');
    assert.doesNotMatch(buildConciseAgentGuidePrompt('zh-CN', code), /--help|P & RUN|cmd|A;B/);
  }
  for (const locale of ['zh-CN', 'en-US']) {
    const instructions = buildConciseAgentGuidePrompt(locale, 'P-01');
    assert.match(instructions, /get_connection_context[\s\S]*search_tools[\s\S]*get_project_delivery_brief[\s\S]*tsp task claim/);
    assert.match(instructions, /只读|read-only/);
  }
});

test('sign-in guidance follows the destination, does not echo codes and distinguishes service issues', async () => {
  const { LoginPage, loginIssue, SessionUnavailable } = await vite.ssrLoadModule('/src/LoginPage.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  assert.equal(loginIssue(new ApiError('auth_device_limit_reached', 'device', 409)), 'device-limit');
  assert.equal(loginIssue(new ApiError('unauthorized', 'auth', 401)), 'credentials');
  assert.equal(loginIssue(new ApiError('slow_down', 'retry', 429)), 'rate');
  assert.equal(loginIssue(new ApiError('web_auth_https_required', 'https', 403)), 'https');
  assert.equal(loginIssue(new ApiError('unavailable', 'internal', 503)), 'service');
  assert.equal(loginIssue(new TypeError('offline')), 'network');
  const authorization = render(LoginPage, { route: { view: 'agent', agentTab: 'authorize', authorizationCode: 'DO-NOT-ECHO' }, onLogin() {} });
  assert.match(authorization, /核对终端/);
  assert.doesNotMatch(authorization, /DO-NOT-ECHO|TEAM WORKSPACE/);
  const app = render(LoginPage, { route: { view: 'agent', agentTab: 'mcp-consent', mcpConsentRequest: 'PRIVATE' }, onLogin() {} });
  assert.match(app, /客户端/);
  assert.doesNotMatch(app, /PRIVATE/);
  const retry = render(SessionUnavailable, { onRetry() {} });
  assert.match(retry, /重新检查登录状态/);
  assert.doesNotMatch(retry, /name="password"/);
  i18n.setLocale('en-US', false);
  assert.doesNotMatch(render(SessionUnavailable, { onRetry() {} }), /[\u4e00-\u9fff]/);
});

test('home separates evidence, assignment, review setup and closing without guessing from submitted alone', async () => {
  const { ProjectDeliveryPanel } = await vite.ssrLoadModule('/src/ProjectDeliveryPanel.tsx');
  const data = { ...brief, my_coordination_count: 4, items: [
    { task_code: 'T-2', title: 'Evidence needed', status: 'submitted', responsibility: 'execution', needs_evidence: true },
    ...['draft', 'submitted', 'verified', 'blocked'].map((status, i) => ({ task_code: 'C-' + i, title: status, status, responsibility: 'coordination' })),
  ] };
  const html = render(ProjectDeliveryPanel, { project, viewerCode: 'U1' }, [[['project-delivery-brief', project.code, 'U1'], data]]);
  assert.match(html, /task=T-2&amp;focus=execution/);
  assert.match(html, /task=C-1&amp;focus=coordination/);
  for (const label of ['补充证据', '分派任务', '安排验收', '关闭任务', '我的管理待办', '处理阻塞']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /核对证据/);
});

test('a lost review assignment leads from the brief to reassignment, without asking the manager to wait', async () => {
  const { ProjectDeliveryPanel } = await vite.ssrLoadModule('/src/ProjectDeliveryPanel.tsx');
  const { TaskWorkflowPanel } = await vite.ssrLoadModule('/src/TaskWorkflowPanel.tsx');
  const reassignment = { ...brief, my_coordination_count: 1, my_review_count: 0, my_execution_count: 0,
    items: [{ ...brief.items[1], responsibility: 'coordination', reviewer_unavailable: true }] };
  const panel = render(ProjectDeliveryPanel, { project, viewerCode: 'U1' }, [
    [['project-delivery-brief', project.code, 'U1'], reassignment],
  ]);
  assert.match(panel, /改派验收/);
  assert.match(panel, /task=T-56&amp;focus=coordination/);
  const task = { code: 'T-56', project_code: project.code, status: 'submitted', assignee_code: 'U1', base_snapshot: 6,
    runs: [], acceptance: [{ id: 'AC-1', text: 'No duplicates' }] };
  const show = manager => render(TaskWorkflowPanel, { task, viewerCode: 'U1' }, [
    [['task-web-workflow', task.code], { execution: { base_snapshot: 6 }, delivery: {
      base_snapshot: 6, can_assign_review: manager, reviewer_code: 'U2', reviewer_unavailable: true, review_status: 'in_progress',
    } }],
  ]);
  assert.match(show(true), /验收人已无项目写入权限，请改派/);
  assert.doesNotMatch(show(true), /请等待验收结果|验收中/);
  assert.match(show(false), /请联系项目管理者改派/);
  i18n.setLocale('en-US', false);
  assert.match(show(true), /Reassign/);
});

test('a connection preserves a whitelisted goal while switching projects and drops any old task', async () => {
  const { projectSwitchPath } = await vite.ssrLoadModule('/src/projectSwitching.ts');
  const { AgentStarter } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const { AgentConnectionWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const { DeviceAuthorization } = await vite.ssrLoadModule('/src/DeviceAuthorization.tsx');
  const user = { code: 'U', account: 'reader', display_name: 'Reader' };
  const config = [['platform-client-config'], { remote_mcp_url: 'https://example.test/mcp', public_web_url: null, public_api_url: null }];
  const guide = (path, project) => {
    const route = routing.parseWorkspacePath(path);
    return render(AgentConnectionWorkspace, { user, project, route, setup: route.agentSetup },
      [config, [['remote-mcp-connections', 'U'], []], [['task', 'T-34'], { code: 'T-34', project_code: 'P-01' }]]);
  };
  const link = routing.agentFleetWorkspacePath({ projectCode: project.code, agentReturnPath: routing.taskWorkspacePath('P-01', 'T-34') },
    { drawer: 'connect', setup: 'local', goal: 'materials' });
  assert.match(link, /goal=materials/);
  assert.match(guide(link, project), /tsp task status T-34/);
  const switched = projectSwitchPath(routing.parseWorkspacePath(link), 'P-02');
  assert.match(switched, /setup=local&goal=materials/);
  assert.doesNotMatch(switched, /T-34|P-01/);
  assert.match(guide(switched, { ...project, code: 'P-02' }), /tsp docs index --project P-02/);
  assert.match(guide('/agent/fleet?project=P-01&drawer=connect&goal=materials', project), /list_project_materials/);
  assert.match(guide('/agent/fleet?drawer=connect&setup=local'), /aria-label="切换项目"/);
  assert.equal(routing.parseWorkspacePath('/agent/fleet?drawer=connect&goal=post_message').agentGoal, undefined);
  assert.equal(routing.parseWorkspacePath('/agent/fleet?drawer=guide&goal=tools').agentGoal, undefined);
  assert.match(render(AgentStarter, { projectCode: project.code, goal: 'tools' }), /drawer=connect&amp;goal=tools/);
  const back = render(DeviceAuthorization, { user });
  assert.match(back, /href="\/agent\/fleet\?drawer=connect&amp;setup=local"/);
});

test('a named agent setup link verifies ownership, project visibility and the matching grant before instructions', async () => {
  const { AgentFleetWorkbench } = await vite.ssrLoadModule('/src/AgentFleetWorkbench.tsx');
  const { AgentConnectionWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const user = { code: 'U', account: 'reader' };
  const path = routing.agentFleetWorkspacePath({ projectCode: project.code }, { drawer: 'connect', agentCode: 'A-1' });
  assert.equal(path, '/agent/fleet?project=P-01&drawer=connect&agent=A-1');
  const route = routing.parseWorkspacePath(path);
  assert.equal(route.agentConnectCode, 'A-1');
  assert.equal(routing.parseWorkspacePath(path + '&setup=local').agentConnectCode, 'A-1');
  const agent = { owner_user_code: user.code, agent_code: 'A-1', display_name: 'Billing helper', handle: '@user/billing', harness_kind: 'codex', default_profile: 'builder',
    skills: [], shared_project_codes: [project.code], shared_in_current_project: true, active_session_count: 0,
    bound_grant_count: 0, unread_inbox_count: 0, inbound_policy: 'manual' };
  const grant = { code: 'K', name: 'A host', projectCode: null, expiresAt: '2099-01-01T00:00:00Z', revokedAt: null };
  const open = (rows, grants, selected = project) => render(AgentFleetWorkbench, {
    route, project: selected, user,
    connection: selectedAgent => createElement(AgentConnectionWorkspace, { user, project: selected, route, agent: selectedAgent }),
  }, [
    [['platform-client-config'], { remote_mcp_url: 'https://example.test/mcp' }],
    [['agent-fleet', 'U', selected.code], rows],
    [['remote-mcp-connections', 'U'], grants],
  ]).split('role="dialog"').at(-1);
  for (const html of [open([], []), open([{ ...agent, revoked_at: '2026-01-01' }], []),
    open([{ ...agent, owner_user_code: 'OTHER' }], []), open([{ ...agent, shared_project_codes: [] }], []),
    open([{ ...agent, shared_in_current_project: false }], []), open([agent], [], { ...project, code: 'P-02' }),
    open([agent], [], { ...project, status: 'archived' })]) {
    assert.match(html, /无法确认此分身在当前项目可用/);
    assert.doesNotMatch(html, /get_connection_context|list_project_agents|https:\/\/example.test\/mcp/);
  }
  const unmatched = open([agent], [grant, { ...grant, code: 'M', agentCode: 'OTHER' }]);
  assert.match(unmatched, /尚未看到授权记录/);
  assert.doesNotMatch(unmatched, /已找到匹配的账号授权|已有分身授权/);
  assert.match(unmatched, /@user\/billing/);
  assert.match(unmatched, /agentCode = A-1[\s\S]*list_project_agents/);
  assert.doesNotMatch(unmatched, /get_project_delivery_brief|本地 CLI|新建连接/);
  assert.match(unmatched, /href="\/agent\/collab\?project=P-01&amp;return=%2Fprojects%2FP-01%2Foverview"/);
  const matched = open([agent], [{ ...grant, agentCode: 'A-1' }]);
  assert.match(matched, /已有分身授权/);
  i18n.setLocale('en-US', false);
  assert.doesNotMatch(open([agent], [grant]).replaceAll(project.name, ''), /[\u4e00-\u9fff]/);
});

test('a named local collaboration host keeps the selected identity and only uses its actual MCP surface', async () => {
  const { AgentFleetWorkbench } = await vite.ssrLoadModule('/src/AgentFleetWorkbench.tsx');
  const { AgentConnectionWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const user = { code: 'U', account: 'reader' };
  const live = { owner_user_code: user.code, agent_code: 'A-1', display_name: 'Billing', handle: '@user/billing', harness_kind: 'codex',
    default_profile: 'builder', skills: [], shared_project_codes: [project.code], shared_in_current_project: true, active_session_count: 1,
    bound_grant_count: 0, unread_inbox_count: 0, inbound_policy: 'inbox_only' };
  const localPath = routing.agentFleetWorkspacePath({ projectCode: project.code, agentReturnPath: '/projects/P-01/requirements' },
    { drawer: 'connect', setup: 'local', agentCode: live.agent_code });
  const route = routing.parseWorkspacePath(localPath);
  assert.equal(route.agentConnectCode, live.agent_code);
  assert.equal(route.agentSetup, 'local');
  assert.equal(routing.parseWorkspacePath(localPath + '&agent=other').agentConnectCode, '');
  assert.equal(routing.parseWorkspacePath(localPath.replace('setup=local', 'setup=capture')).agentConnectCode, undefined);
  const open = ({ url = localPath, agent = live, paused = false, current = project } = {}) => {
    const path = routing.parseWorkspacePath(url);
    return render(AgentFleetWorkbench, {
      route: path, project: current ?? undefined, user,
      connection: selected => createElement(AgentConnectionWorkspace, { user, project: current ?? undefined, route: path,
        setup: path.agentSetup, agent: selected, identityPaused: paused }),
    }, [
      [['platform-client-config'], { public_api_url: 'https://example.test/api', public_web_url: 'https://example.test' }],
      [['agent-fleet', user.code, current?.code], [agent]],
      [['remote-mcp-connections', user.code], []],
    ]).split('role="dialog"').at(-1).replaceAll('&quot;', '"');
  };
  const html = open();
  assert.match(html, /tsp agent connect --harness codex --project P-01 --agent "@user\/billing" --api https:\/\/example.test\/api --web https:\/\/example.test/);
  assert.ok(html.includes('--agent-code ' + live.agent_code));
  assert.match(html, /tsp agent doctor --harness codex/);
  assert.match(html, /tsp agent disconnect --harness codex/);
  assert.doesNotMatch(html, /--wake|--private-chat|--record-work/);
  assert.match(open({ agent: { ...live, harness_kind: 'dsh' } }), /tsp agent connect --harness dsh --project P-01 --agent "@user\/billing"/);
  const openCode = open({ agent: { ...live, harness_kind: 'opencode' } });
  assert.match(openCode, /tsp agent connect --harness opencode --project P-01/);
  assert.doesNotMatch(openCode, /name="wake"/);
  const antigravity = open({ agent: { ...live, harness_kind: 'antigravity', executors: [] } });
  assert.match(antigravity, /tsp agent connect --harness antigravity --project P-01/);
  assert.match(antigravity, /tsp agent doctor --harness antigravity/);
  assert.doesNotMatch(antigravity, /name="wake"|--background|--capture/);
  assert.match(html, /tsp auth whoami/);
  assert.match(html, /tsp mcp --agent "@user\/billing" --project P-01 --lock-project/);
  assert.match(html, /--read-only/);
  assert.match(html, /initialize[\s\S]*A-1[\s\S]*tools\/list[\s\S]*list_project_agents .*P-01/);
  assert.match(html, /打开项目协作/);
  assert.match(html, /%2Fprojects%2FP-01%2Frequirements/);
  assert.doesNotMatch(html, /get_connection_context|get_project_delivery_brief|tsp skill sync|tsp memory|tsp project bind/);
  const noRemote = open({ url: localPath.replace('setup=local&', '') });
  assert.match(noRemote, /尚未启用 HTTP Connector/);
  assert.match(noRemote, /打开本地接入/);
  for (const agent of [{ ...live, revoked_at: '2026' }, { ...live, owner_user_code: 'other' },
    { ...live, handle: '@one;bad' }, { ...live, shared_in_current_project: false }]) {
    assert.doesNotMatch(open({ agent }), /tsp agent connect|tsp mcp --agent|list_project_agents/);
  }
  assert.doesNotMatch(open({ paused: true }), /tsp agent connect|tsp mcp --agent|list_project_agents/);
  const privatePath = routing.agentFleetWorkspacePath({}, { drawer: 'connect', setup: 'local', agentCode: live.agent_code });
  const personal = open({ url: privatePath, current: null });
  assert.match(personal, /tsp mcp --agent "@user\/billing"/);
  assert.match(personal, /打开内部对话/);
  assert.doesNotMatch(personal, /tsp agent connect|--project P-01|list_project_agents|get_connection_context|poll_agent_inbox/);
  i18n.setLocale('en-US', false);
  for (const page of [open(), open({ url: privatePath, current: null })])
    assert.doesNotMatch(page.replaceAll(project.name, ''), /[\u4e00-\u9fff]/);
});

test('quick setup needs separate consent for wake and private chats and clears both when switching clients', async () => {
  const { CliConnectionGuide } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const agent = { agent_code: 'A-1', handle: '@user/billing', harness_kind: 'dsh', shared_project_codes: [project.code] };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  function setup(...actions) {
    function Interact() {
      const guide = CliConnectionGuide({ user: { code: 'U' }, agent, project });
      const quick = nodes(guide).find(node => node.props.agent === agent && node.props.handle === agent.handle);
      const content = quick.type(quick.props);
      const action = actions.shift();
      if (action === 'switch') nodes(content).find(node => node.type === 'select').props.onChange({ target: { value: 'claudecode' } });
      else if (action) nodes(content).find(node => node.props.name === action).props.onChange({ target: { checked: true } });
      return content;
    }
    return render(Interact, {}, [[['platform-client-config'], {}]]);
  }
  assert.match(setup('wake'), /--wake<\/code>/);
  assert.match(setup('wake'), /DSH Web 中选择默认模型/);
  assert.match(setup('private_chat'), /--private-chat<\/code>/);
  assert.doesNotMatch(setup('private_chat'), /--wake/);
  assert.match(setup('wake', 'private_chat'), /--wake --private-chat<\/code>/);
  const switched = setup('wake', 'private_chat', 'switch');
  assert.match(switched, /tsp agent connect --harness claudecode/);
  assert.doesNotMatch(switched, /--wake|--private-chat|name="wake"/);
});

test('background setup is project scoped, opt-in and independent of host wake and private chat', async () => {
  const { CliConnectionGuide } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const agent = { agent_code: 'A-1', handle: '@user/billing', harness_kind: 'dsh', shared_project_codes: [project.code], executors: [] };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  function setup(target, ...actions) {
    function Interact() {
      const guide = CliConnectionGuide({ user: { code: 'U' }, agent: target, project });
      const quick = nodes(guide).find(node => node.props.agent === target && node.props.handle === target.handle);
      if (!quick) return guide;
      const content = quick.type(quick.props);
      const action = actions.shift();
      if (action) {
        const [name, value] = action.split('=');
        const control = nodes(content).find(node => node.props.name === name);
        assert.ok(control, name);
        if (control.props.onClick) control.props.onClick();
        else control.props.onChange({ target: { value, checked: true } });
      }
      return createElement('main', null, content, guide.props.children.at(-1));
    }
    return render(Interact, {}, [[['platform-client-config'], {}]]);
  }
  assert.match(setup({ ...agent, executors: undefined }), /当前平台暂未提供后台协作/);
  const olderAntigravity = setup({ ...agent, harness_kind: 'antigravity', executors: undefined });
  assert.match(olderAntigravity, /当前平台暂未提供后台协作/);
  assert.doesNotMatch(olderAntigravity, /请选择「后台协作」|--background|name="background"/);
  for (const target of [{ ...agent, executors: undefined }, { ...agent, revoked_at: '2026-12-01' },
    { ...agent, shared_project_codes: [] }, { ...agent, handle: 'unsafe " handle' }]) {
    assert.doesNotMatch(setup(target), /name="background"|--background/);
  }
  assert.doesNotMatch(setup(agent), /--background|--role|--switch/);
  assert.match(setup({ ...agent, executor_managed: true }, 'wake'), /本项目的自动应答由后台管理/);
  const fixed = setup(agent, 'wake', 'private_chat', 'background');
  assert.match(fixed, /tsp agent connect --harness dsh --project P-01 --agent &quot;@user\/billing&quot; .*--agent-code A-1 --background<\/code>/);
  assert.deepEqual([...fixed.matchAll(/<code>(tsp service [^<]+)<\/code>/g)].map(match => match[1]), [
    'tsp service status', 'tsp service doctor', 'tsp service start', 'tsp service restart', 'tsp service stop',
    'tsp service autostart status', 'tsp service autostart enable', 'tsp service autostart disable',
  ]);
  assert.match(fixed, /登录自启默认关闭[\s\S]*登录系统时/);
  assert.doesNotMatch(fixed, /在项目目录运行|开机自启|opencode\.json/);
  assert.match(fixed, /npm[\s\S]*默认模型[\s\S]*授权[\s\S]*无需打开网页/);
  assert.match(fixed, /可能产生费用/);
  assert.match(setup(agent, 'background', 'local_harness=codex'), /请先登录 Codex CLI/);
  const openCode = setup(agent, 'background', 'local_harness=opencode');
  assert.match(openCode, /opencode\.json[\s\S]*免密[\s\S]*本机回环[\s\S]*OpenAI 兼容模型/);
  assert.doesNotMatch(openCode, /DSH 的 npm|请先登录/);
  assert.match(fixed, /tsp agent doctor --harness dsh --background --project P-01 --agent-code A-1/);
  assert.match(fixed, /tsp agent disconnect --harness dsh --background --project P-01 --agent-code A-1/);
  assert.match(fixed, /<option value="backup" disabled/);
  assert.match(fixed, /50 次/);
  assert.doesNotMatch(fixed, /--wake|--role|--switch|--private-chat|tsp mcp|name="wake"|DSH Web/);
  assert.match(setup(agent, 'background', 'executor_role=preferred'), /--background --role preferred<\/code>/);
  const paired = { ...agent, executors: [{ role: 'fixed', device_name: 'Laptop', project_code: project.code }] };
  const preferred = { ...agent, executors: [{ role: 'preferred', device_name: 'Laptop', project_code: project.code }] };
  assert.match(setup(preferred, 'background'), /重新接入保留原角色/);
  assert.doesNotMatch(setup(preferred, 'background'), /--role|--switch/);
  assert.match(setup(preferred, 'background', 'executor_role=fixed'), /--background --role fixed<\/code>/);
  assert.match(setup(paired, 'background', 'executor_role=backup', 'private_chat'), /--background --role backup --private-chat<\/code>/);
  const switched = setup(paired, 'background', 'executor_role=backup', 'private_chat', 'local_harness=claudecode');
  assert.match(switched, /--harness claudecode .*--background<\/code>/);
  assert.match(switched, /请先登录 Claude Code CLI/);
  assert.doesNotMatch(switched, /--private-chat|--switch|--role|--wake/);
  const acp = setup(paired, 'background', 'executor_role=backup', 'private_chat', 'local_harness=antigravity');
  assert.match(acp, /--harness antigravity .*--background<\/code>/);
  assert.match(acp, /Antigravity CLI.*agy acp/);
  assert.doesNotMatch(acp, /--private-chat|--switch|--role|--wake|暂不支持后台/);
  assert.match(setup({ ...agent, harness_kind: 'antigravity' }, 'background'), /--harness antigravity .*--background/);
  assert.match(setup({ ...agent, harness_kind: 'antigravity' }, 'private_chat'), /--harness antigravity .*--private-chat<\/code>/);
  const local = setup(agent, 'background', 'executor_role=preferred', 'private_chat', 'local_mcp');
  assert.match(local, /name="wake"/);
  assert.doesNotMatch(local, /--background|--role|--private-chat|--wake|tsp service autostart/);
  i18n.setLocale('en-US', false);
  assert.match(setup(agent, 'background'), /Background collaboration/);
  const english = setup(agent, 'background', 'local_harness=opencode');
  assert.match(english, /opencode\.json/);
  assert.match(english, /loopback/);
  assert.match(english, /sign-in is off by default/);
  assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
  const agy = { ...agent, harness_kind: 'antigravity' };
  assert.match(setup(agy), /Antigravity.*local MCP/);
  assert.doesNotMatch(setup(agy), /--background|--wake|name="wake"/);
  assert.match(setup(agy, 'background'), /Antigravity CLI.*agy acp/);
});

test('a private agent can verify its identity without a project or a side effect', async () => {
  const { AgentFleetWorkbench } = await vite.ssrLoadModule('/src/AgentFleetWorkbench.tsx');
  const { AgentConnectionWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const user = { code: 'U', account: 'reader' };
  const path = routing.agentFleetWorkspacePath({}, { drawer: 'connect', agentCode: 'A-1' });
  assert.equal(path, '/agent/fleet?drawer=connect&agent=A-1');
  const agent = { owner_user_code: user.code, agent_code: 'A-1', display_name: 'Review helper', handle: '@user/review',
    harness_kind: 'codex', default_profile: 'verifier', skills: [], shared_project_codes: [], active_session_count: 0,
    bound_grant_count: 1, unread_inbox_count: 0, inbound_policy: 'inbox_only' };
  const grant = { code: 'G', name: 'Review host', projectCode: null, agentCode: agent.agent_code,
    expiresAt: '2099-01-01T00:00:00Z', revokedAt: null };
  const open = ({ rows = [agent], grants = [grant], url = path } = {}) => {
    const route = routing.parseWorkspacePath(url);
    return render(AgentFleetWorkbench, {
      route, user,
      connection: selected => createElement(AgentConnectionWorkspace, { user, route, agent: selected }),
    }, [
      [['platform-client-config'], { remote_mcp_url: 'https://example.test/mcp' }],
      [['agent-fleet', user.code, undefined], rows],
      [['remote-mcp-connections', user.code], grants],
    ]);
  };
  const html = open();
  assert.match(html, /核对分身编码[\s\S]*A-1/);
  assert.match(html, /已有分身授权/);
  assert.match(html, /href="\/agent\/collab\?scope=private"/);
  const check = html.split('id="connection-check"').at(-1).split('</section>')[0];
  assert.match(check, /刷新连接状态[\s\S]*打开内部对话/);
  assert.doesNotMatch(check, /身份或项目不符|当前项目|选择项目<\/button>/);
  assert.match(html, /get_connection_context \{\}[\s\S]*agentCode = A-1[\s\S]*connectionScope = account/);
  assert.doesNotMatch(html, /list_projects|list_project_agents|get_project_delivery_brief|poll_agent_inbox|send_agent_message|>选择项目</);
  assert.doesNotMatch(open({ grants: [{ ...grant, projectCode: project.code }] }), /已有分身授权/);
  for (const url of [path + '&agent=A-2', path + '&agent=A-1', path + '&project=', path + '&project=invalid%0Acode',
    path + '&project=P&project=P', path + '&project=P', path.replace('A-1', '')]) {
    assert.doesNotMatch(open({ url }), /https:\/\/example.test\/mcp|get_connection_context|已有分身授权/, url);
  }
  assert.doesNotMatch(open({ rows: [{ ...agent, owner_user_code: 'OTHER' }] }), /Review helper|@user\/review|get_connection_context/);
  assert.doesNotMatch(open({ rows: [{ ...agent, revoked_at: '2026-01-01' }] }), /get_connection_context|drawer=connect&amp;agent=/);
  for (const locale of ['zh-CN', 'en-US']) {
    const input = { goal: 'agents', mode: 'remote', agentCode: agent.agent_code };
    const command = agentStarterPrompt(locale, input);
    assert.match(command, /get_connection_context \{\}[\s\S]*agentCode = A-1[\s\S]*connectionScope = account/);
    assert.doesNotMatch(command, /list_projects|list_project_agents|send_agent_message|poll_agent_inbox/);
    assert.doesNotMatch(agentStarterPrompt(locale, { ...input, agentCode: 'A\nmalicious' }), /malicious|list_projects|list_project_agents/);
    assert.doesNotMatch(agentStarterPrompt(locale, { ...input, projectCode: 'P\nbad' }), /P\nbad|connectionScope = account|list_projects|list_project_agents/);
    const scoped = agentStarterPrompt(locale, { ...input, projectCode: project.code });
    assert.match(scoped, /list_project_agents \{"projectCode":"P-01"\}[\s\S]*next_cursor[\s\S]*cursor/);
    assert.doesNotMatch(scoped, /poll_agent_inbox|send_agent_message|connectionScope = account/);
  }
  i18n.setLocale('en-US', false);
  assert.doesNotMatch(open(), /[\u4e00-\u9fff]/);
});

test('计划到看板、详情、新建任务的功能筛选可以分享，不接受多个或无效功能', () => {
  for (const selection of [undefined, { task: 'T-34' }, { create: 'task' }]) {
    const path = routing.taskBoardPath(project.code, 'review', selection, 'F-12');
    const data = routing.parseWorkspacePath(path);
    assert.equal(data.boardFeature, 'F-12');
    assert.equal(data.boardFocus, 'review');
    assert.equal(data.taskCode, selection?.task);
    assert.equal(data.createTask, selection?.create ? true : undefined);
    if (selection?.task) assert.equal(path, routing.taskWorkspacePath(project.code, selection.task, 'review', 'F-12'));
  }
  for (const invalid of ['feature=A&feature=A', 'feature=', 'feature=%2Fwrong', 'feature=A&feature=B']) {
    const path = routing.parseWorkspacePath('/projects/P-01/board?create=task&' + invalid);
    assert.equal(path.boardFeature, null);
    assert.equal(path.createTask, undefined);
  }
});

test('从排期进入草稿只选择当前项目对应功能，不可用时不能错用唯一功能', async () => {
  const { TaskDraftDialog } = await vite.ssrLoadModule('/src/TaskDraftDialog.tsx');
  const one = { project_code: project.code, status: 'active', code: 'F1', title: 'Orders' };
  const two = { ...one, code: 'F2', title: 'Returns' };
  const show = second => render(TaskDraftDialog,
    { project, initialFeatureCode: 'F2', onClose() {} }, [[['features', project.code], [one, second]]]);
  assert.match(show(two), /<option value="F2" selected="">Returns/);
  for (const invalid of [{ ...two, status: 'archived' }, { ...two, project_code: 'P2' }, { ...two, code: 'OTHER' }]) {
    assert.match(show(invalid), /原功能已不可用/);
    assert.doesNotMatch(show(invalid), /<option value="F1" selected="">/);
  }
});

test('Agent 先按网页用户编码核对 CLI 与工具档案，工具核对不借用项目，超长内容不得提前下结论', async () => {
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  for (const language of ['zh-CN', 'en-US']) {
    const input = { projectCode: 'P12', taskCode: 'T32', userCode: 'USER-2' };
    const local = agentStarterPrompt(language, { ...input, mode: 'local' });
    assert.match(local, /tsp auth whoami\n.*user_code = USER-2.*\ntsp tools call get_connection_context\n.*account\.userCode = USER-2.*[\s\S]*get_project_delivery_brief/);
    assert.doesNotMatch(local, /get_connection_context --project|content_cursor/);
    const remote = agentStarterPrompt(language, { ...input, mode: 'remote' });
    assert.match(remote, /get_connection_context \{"projectCode":"P12"\}\n.*userCode = USER-2.*(?:stop|停止)[\s\S]*get_project_delivery_brief/i);
    assert.match(remote, /partial[\s\S]*next_cursor[\s\S]*content_cursor[\s\S]*content_json/);
    const agent = agentStarterPrompt(language, { mode: 'remote', userCode: 'USER-2', agentCode: 'SECOND', goal: 'agents' });
    assert.match(agent, /userCode = USER-2[\s\S]*agentCode = SECOND[\s\S]*collaboration\.privateChat/);
    if (language === 'en-US') assert.doesNotMatch(local + remote + agent, /[\u4e00-\u9fff]/);
    for (const mode of ['remote', 'local']) {
      for (const userCode of [undefined, '', 'U1\nINJECT', 'U; pass']) {
        const missing = agentStarterPrompt(language, { ...input, mode, userCode });
        assert.doesNotMatch(missing, /INJECT|pass|= undefined/);
        assert.match(missing, /(?:stop|停止).*(?:confirm|确认)/i);
      }
      for (const bad of [{ projectCode: 'X\nINJECT' }, { taskCode: 'T; DROP' }]) {
        const unsafe = agentStarterPrompt(language, { ...input, mode, ...bad });
        assert.doesNotMatch(unsafe, /INJECT|DROP|list_projects|project list|get_project_delivery_brief/);
      }
    }
  }
});

test('skill sync previews and writes are separate copy actions in both local setup and the library', async () => {
  const { SkillsWorkbench } = await vite.ssrLoadModule('/src/SkillsWorkbench.tsx');
  const { CliConnectionGuide } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const library = render(SkillsWorkbench, { project, initialTab: 'project' }, [
    [['skills', 'catalog', 'project', project.code, 'project'], []],
    [['skills', 'installed', project.code], { project_code: project.code, installations: [], can_manage: true }],
  ]);
  const guide = render(CliConnectionGuide, { project, user: { code: 'U', account: 'user' } }, [
    [['platform-client-config'], { public_web_url: null, public_api_url: null }],
  ]);
  for (const html of [library, guide]) {
    const blocks = Array.from(html.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g), match => match[1])
      .filter(block => block.includes('tsp skill sync'));
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /tsp skill sync --project P-01 --check$/);
    assert.equal(blocks[0].match(/tsp skill sync/g).length, 1);
    assert.equal(blocks[1], 'tsp skill sync --project P-01');
    assert.match(html, /--workspace/);
    assert.match(html, /核对技能列表和本机目录后，再单独执行同步。/);
    assert.match(html, /复制检查命令/);
    assert.match(html, /复制同步命令/);
  }
});

test('first visit and connection drawer distinguish no visible projects from a pending or unselected project', async () => {
  const { AgentWorkspace } = await vite.ssrLoadModule('/src/AgentWorkspace.tsx');
  const user = { code: 'NEW', account: 'new' };
  const show = (projects, query = '') => render(AgentWorkspace, {
    user, route: routing.parseWorkspacePath('/agent/fleet?return=%2Fteams' + query),
  }, [
    [['agent-fleet', user.code, undefined], []],
    [['platform-client-config'], { remote_mcp_url: 'https://example.test/mcp' }],
    [['remote-mcp-connections', user.code], []],
    ...(projects ? [[['projects', 'agent', user.code], projects]] : []),
  ]);
  for (const query of ['', '&drawer=connect', '&drawer=connect&setup=local']) {
    const current = rows => query ? show(rows, query).split('role="dialog"').at(-1) : show(rows);
    const empty = current([]);
    assert.match(empty, /href="\/teams"[^>]*>创建或加入项目/);
    assert.match(empty, /还没有可访问的项目/);
    assert.doesNotMatch(empty, /从返回的待办中选择一项|>选择项目</);
    for (const projects of [undefined, [project]]) {
      assert.doesNotMatch(current(projects), /还没有可访问的项目|创建或加入项目|从返回的待办中选择一项/);
    }
    if (!query) assert.match(current([project]), /先选定一个项目/);
  }
  i18n.setLocale('en-US', false);
  assert.match(show([]), /Create or join a project/);
  assert.doesNotMatch(show([]), /[\u4e00-\u9fff]/);
});
