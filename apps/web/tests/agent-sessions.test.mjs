import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentSessionWorkspacePath, parseWorkspacePath, taskWorkspacePath } from '../src/workspaceRouting.ts';
import { projectSwitchPath } from '../src/projectSwitching.ts';
import { createSsrServer } from './ssr-server.mjs';

const user = { code: 'USER', display_name: 'Liam' };
const project = { code: '0123456789ABCDEFGHJK', status: 'active', name: 'Web' };
const taskCode = '1123456789ABCDEFGHJK';
const lead = '2123456789ABCDEFGHJK';
const partner = '3123456789ABCDEFGHJK';
const sessionCode = '4123456789ABCDEFGHJK';
const context = { projectCode: project.code, agentReturnPath: taskWorkspacePath(project.code, taskCode) };
const route = { view: 'agent', agentTab: 'collab', agentSessions: true, ...context };

test('work session links retain task context and drop all project-specific state on a project switch', () => {
  const create = parseWorkspacePath(agentSessionWorkspacePath(context, { create: true, initiatorCode: partner, taskCode }));
  assert.deepEqual(create, { ...route, createAgentSession: true, sessionInitiatorCode: partner, taskCode });
  const detail = parseWorkspacePath(agentSessionWorkspacePath(context, { sessionCode, taskCode }));
  assert.deepEqual(detail, { ...route, agentSessionCode: sessionCode, taskCode });
  for (const filter of ['pending', 'active', 'closed']) {
    assert.deepEqual(parseWorkspacePath(agentSessionWorkspacePath(context, { filter, taskCode })),
      { ...route, agentSessionFilter: filter, taskCode });
  }
  for (const panel of ['messages', 'decisions', 'activity']) {
    assert.deepEqual(parseWorkspacePath(agentSessionWorkspacePath(context, { sessionCode, taskCode, panel })),
      { ...detail, agentSessionPanel: panel });
  }
  for (const current of [detail, create]) {
    assert.deepEqual(parseWorkspacePath(projectSwitchPath(current, 'Q')),
      { view: 'agent', agentTab: 'collab', agentSessions: true, projectCode: 'Q' });
  }
});

test('ambiguous session links cannot preselect a different agent or inherit private thread context', () => {
  const list = agentSessionWorkspacePath(context);
  for (const query of ['session=one&session=two', 'create=1&agent=x&agent=y', 'create=1&session=x', 'agent=x',
    'create=1&agent=%2F', 'task=bad%20task', 'project=Q', 'view=threads']) {
    assert.deepEqual(parseWorkspacePath(list + '&' + query), { ...route, invalidAgentSession: true });
  }
  assert.deepEqual(parseWorkspacePath(list + '&scope=private&thread=old&q=secret'), route);
});

let vite, collab, api, actions, contracts, i18n, forms;
before(async () => {
  vite = await createSsrServer();
  [collab, api, actions, contracts, i18n, forms] = await Promise.all(
    ['AgentCollabWorkbench.tsx', 'agentNetworkApi.ts', 'agentSessionActions.ts', '../../../packages/contracts/src/agent-collaboration.ts', 'i18n.ts', 'AgentSessionAction.tsx']
      .map(file => vite.ssrLoadModule('/src/' + file)),
  );
});
after(() => vite?.close());

const thirdAgent = '5123456789ABCDEFGHJK';
const timestamp = '2026-12-11T15:00:00Z';
const members = [
  { agent_code: lead, display_name: 'Luke', owner_user_code: user.code, owner_display_name: 'Liam',
    portrait: 5, is_mine: true, available: true, online: true, handle: '@luke' },
  { agent_code: partner, display_name: 'Mia', owner_user_code: user.code, owner_display_name: 'Liam',
    portrait: 6, is_mine: true, available: true, online: false, handle: '@mia' },
  { agent_code: thirdAgent, display_name: 'Nova', owner_user_code: 'OTHER', owner_display_name: 'Other',
    portrait: 7, is_mine: false, available: true, online: true, handle: '@nova' },
];
const task = { task_code: taskCode, title: 'API checks', status: 'running', assignee_user_code: user.code, can_offer: true };
const options = { can_start: true, agents: members, tasks: [task] };
const assignment = { assignment_code: '6123456789ABCDEFGHJK', agent_code: lead, task_code: taskCode,
  task_title: task.title, task_status: task.status, state: 'offered', brief: 'Check the status codes',
  result: null, issue: null, can_accept: true, can_decline: true, can_cancel: true, can_report: false, can_reoffer: false,
  pending_decision_codes: [], can_acknowledge: false };
const session = {
  collaboration_code: sessionCode, project_code: project.code, title: 'Release review', status: 'active',
  initiator_agent_code: lead, lead_agent_code: partner, pending_lead_agent_code: null,
  lead_revision: 3, creator_user_code: user.code, members, task_count: 1, pending_count: 1,
  created_at: timestamp, updated_at: timestamp, assignments: [assignment], events: [], questions: [],
  can_write: true, can_manage: true, can_transfer: true, can_accept_transfer: false, can_cancel_transfer: false, can_close: false,
};
const detail = { ...route, agentSessionCode: sessionCode };

function render(current, { currentUser = user, currentProject = project, directory = options, selected = session,
  items = [session], locale = 'zh-CN' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const key = api.agentSessionKey(user.code, project.code);
  try {
    i18n.setLocale(locale, false);
    client.setQueryData([...key, 'options'], directory);
    client.setQueryData([...key, 'detail', sessionCode], selected);
    client.setQueryData([...key, 'list', current.taskCode], items);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(
      collab.AgentCollabWorkbench, { route: current, user: currentUser, project: currentProject },
    ))).replaceAll('&amp;', '&');
  } finally {
    i18n.setLocale('zh-CN', false);
    client.clear();
  }
}

test('the project list separates concurrent sessions and filters out cached sessions from other projects', () => {
  const items = [session, { ...session, collaboration_code: '7123456789ABCDEFGHJK', title: 'Documentation',
    lead_agent_code: lead, initiator_agent_code: partner }, { ...session, project_code: 'other', title: 'Hidden' }];
  const html = render({ ...route, taskCode }, { items });
  assert.match(html, /2 场/);
  assert.match(html, /待我处理 1 项/);
  assert.match(html, /Release review[\s\S]*本场负责人[\s\S]*Mia/);
  assert.match(html, /Documentation[\s\S]*本场负责人[\s\S]*Luke/);
  assert.ok(html.includes(agentSessionWorkspacePath(context, { taskCode, sessionCode })));
  assert.doesNotMatch(html, /Hidden|companion-7/);
  assert.doesNotMatch(render({ ...route, taskCode }, { directory: { ...options, tasks: [] } }), /Release review|发起工作会话/);
  assert.doesNotMatch(render(route, { locale: 'en-US' }), /[\u4e00-\u9fff]/);
});

test('the creation form only lets the current owner start from a shared agent and never substitutes a different identity', () => {
  const create = { ...route, createAgentSession: true, sessionInitiatorCode: partner, taskCode };
  const html = render(create);
  const initiators = html.match(/<select[\s\S]*?<\/select>/)?.[0];
  assert.ok(initiators?.includes(partner + '" selected=""'));
  assert.doesNotMatch(initiators, /Nova/);
  assert.match(html, /Nova/);
  assert.match(html, /API checks/);
  const changed = render(create, { directory: { ...options, tasks: [{ ...task, can_offer: false }] } });
  assert.match(changed, /当前任务不可提议分工/);
  assert.doesNotMatch(changed, /创建后可为当前任务提议分工/);
  assert.doesNotMatch(html, /companion-7|自动领取/);
  assert.match(render({ ...create, sessionInitiatorCode: thirdAgent }), /原发起分身已不可用/);
  assert.doesNotMatch(render(create, { directory: { ...options, can_start: false } }), /<form/);
  assert.doesNotMatch(render(create, { locale: 'en-US' }), /[\u4e00-\u9fff]/);
});

test('the session distinguishes the initiating agent, current lead, offers, and formal task state', () => {
  const html = render(detail);
  assert.match(html, /发起分身[\s\S]*Luke[\s\S]*本场负责人[\s\S]*companion-6[\s\S]*Mia/);
  assert.match(html, /API checks[\s\S]*companion-5[\s\S]*执行分身/);
  assert.doesNotMatch(html, /companion-7|>v3</);
  assert.match(html, /待接单[\s\S]*API checks[\s\S]*正式任务 · 进行中/);
  assert.match(html, /接受分工[\s\S]*拒绝分工[\s\S]*留言或提问[\s\S]*取消分工/);
  assert.doesNotMatch(html, /汇报成果|结束会话<\/button>|接受移交/);
  assert.ok(html.includes(taskWorkspacePath(project.code, taskCode)));
  const accepted = { ...assignment, state: 'accepted', can_accept: false, can_decline: false, can_report: true };
  assert.match(render(detail, { selected: { ...session, assignments: [accepted] } }), /汇报成果/);
  const pending = render(detail, { selected: { ...session, assignments: [{ ...accepted, pending_decision_codes: ['ONE'] }] } });
  assert.match(pending, /1 项待核对/);
  assert.doesNotMatch(pending, /汇报成果/);
  assert.doesNotMatch(render(detail, { locale: 'en-US' }), /[\u4e00-\u9fff]/);
});

test('handoff respects separate recovery, request and consent capabilities, and revoked members lose their labels', () => {
  const selected = { ...session, can_manage: false, members: members.map(m => m.agent_code === partner ? { ...m, available: false } : m) };
  const rescue = render(detail, { selected });
  assert.match(rescue, /邀请成员[\s\S]*移交负责人[\s\S]*已不可用 · 尾号 GHJK/);
  assert.match(rescue, /请邀请或选择一位成员接任/);
  assert.doesNotMatch(rescue, /Mia|@mia|提议分工/);
  assert.doesNotMatch(render(route, { items: [selected] }), /Mia|@mia|companion-6/);
  const proposed = { ...session, pending_lead_agent_code: lead, can_transfer: false, can_accept_transfer: true, can_cancel_transfer: true };
  assert.match(render(detail, { selected: proposed }), /等待 Luke 接任[\s\S]*接受移交[\s\S]*拒绝移交[\s\S]*撤回移交/);
  const stalled = { ...proposed, can_accept_transfer: false, members: members.filter(m => m.agent_code !== lead) };
  assert.match(render(detail, { selected: stalled }), /接任分身已不可用[\s\S]*撤回移交/);
  assert.doesNotMatch(render(detail, { selected: stalled }), /等待 .*接任|接受移交/);
  assert.doesNotMatch(render(detail, { selected: { ...proposed, status: 'closed' } }), /接受移交|接受分工|留言或提问|提议分工/);
});

test('only the current declined proposal offers the lead a retry for that task', () => {
  const old = { ...assignment, state: 'declined', result: 'Other work', can_accept: false, can_decline: false, can_cancel: false };
  const latest = { ...old, assignment_code: 'LATEST', can_reoffer: true };
  const selected = { ...session, assignments: [old, latest], can_close: true };
  const html = render(detail, { selected });
  assert.equal(html.match(/重新提议分工/g)?.length, 1);
  assert.match(html, /1 项分工被拒绝/);
  assert.doesNotMatch(render(detail, { selected: { ...selected, status: 'closed' } }), /重新提议分工|项分工被拒绝/);
  assert.doesNotMatch(render(detail, { selected: { ...selected, can_manage: false } }), /重新提议分工|项分工被拒绝/);
  assert.doesNotMatch(render(detail, { selected, locale: 'en-US' }), /[\u4e00-\u9fff]/);
  const fields = new FormData();
  fields.set('task', 'UNRELATED');
  fields.set('target', partner);
  fields.set('content', 'Edited deliverable');
  const result = actions.sessionAction(selected, { action: 'offer', previous: latest }, fields);
  assert.equal(result.task_code, latest.task_code);
  assert.equal(result.target_agent_code, partner);
  assert.equal(result.brief, 'Edited deliverable');
});

test('invalid, stale and cross-account routes never render cached project details', () => {
  for (const html of [
    render(detail, { currentUser: { code: 'OTHER' } }),
    render(detail, { currentProject: { ...project, status: 'archived' } }),
    render(detail, { currentProject: { ...project, code: 'other' } }),
    render(detail, { selected: { ...session, collaboration_code: 'other' } }),
    render(detail, { selected: { ...session, project_code: 'other' } }),
    render({ ...detail, invalidAgentSession: true }),
  ]) assert.doesNotMatch(html, /Release review|Luke|Mia|API checks/);
});

test('web forms map every operation to the canonical action and reuse only the same in-form idempotency key', () => {
  const question = { event_code: '8123456789ABCDEFGHJK' };
  const decision = { event_code: '9123456789ABCDEFGHJK' };
  const request = actions.sessionAttempt();
  const fields = new FormData();
  fields.set('content', '  message  ');
  fields.set('task', taskCode);
  fields.set('target', partner);
  fields.set('assignment', assignment.assignment_code);
  fields.append('affected', assignment.assignment_code);
  fields.append('affected', 'A123456789ABCDEFGHJK');
  const operations = [
    'invite', 'transfer', 'accept_transfer', 'decline_transfer', 'cancel_transfer', 'offer', 'accept', 'decline',
    'cancel_assignment', 'report', 'note', 'question', 'answer', 'resolve', 'reopen', 'escalate', 'decision', 'acknowledge', 'close',
  ];
  for (const action of operations) {
    fields.set('target', action === 'note' ? '' : partner);
    const op = { action: action === 'question' ? 'note' : action, assignment, decision, question };
    const command = actions.sessionAction(session, op, fields);
    assert.equal(command.action, action);
    assert.equal(command.lead_revision, session.lead_revision);
    assert.equal(command.collaboration_code, sessionCode);
    assert.ok(!('actor_agent_code' in command) && !('sender' in command) && !('project_code' in command));
    if (action === 'decision') assert.deepEqual(command.assignment_codes, fields.getAll('affected'));
    if (action === 'acknowledge') assert.equal(command.event_code, decision.event_code);
    if (action === 'answer') assert.equal(command.event_code, question.event_code);
    if (action === 'question') assert.equal(command.target_agent_code, partner);
    if (action === 'note') assert.ok(!('target_agent_code' in command));
    const first = request(command);
    assert.deepEqual(contracts.AgentCollaborationActionSchema.parse(first), first);
    assert.equal(request(command).idempotency_key, first.idempotency_key);
    assert.notEqual(request({ ...command, lead_revision: 4 }).idempotency_key, first.idempotency_key);
    assert.notEqual(actions.sessionAttempt()(command).idempotency_key, first.idempotency_key);
  }
});

test('task ownership filters eligible agents without preventing the lead from handling a task', () => {
  assert.deepEqual(actions.eligibleAgents(session, task), members.slice(0, 2));
  assert.deepEqual(actions.eligibleAgents(session, { ...task, can_offer: false }), []);
  assert.deepEqual(actions.eligibleAgents(session, { ...task, assignee_user_code: null }), members);
  assert.deepEqual(actions.eligibleAgents(session, { ...task, assignee_user_code: 'OTHER' }), members.slice(2));
});

test('a roundtable uses only selected recipients, an explicit own relay and a single retry key', () => {
  const request = actions.sessionAttempt();
  const fields = new FormData();
  fields.set('content', '  @Luke is quoted. What do you think?  ');
  fields.append('recipients', partner);
  fields.append('recipients', thirdAgent);
  fields.append('recipients', partner);
  const input = () => request(actions.sessionAction(session, { action: 'roundtable' }, fields));
  const human = input();
  assert.deepEqual(human.target_agent_codes, [partner, thirdAgent]);
  assert.equal(human.content, '@Luke is quoted. What do you think?');
  assert.ok(!('via_agent_code' in human) && !('actor_agent_code' in human) && !('assignment_code' in human));
  assert.deepEqual(contracts.AgentCollaborationActionSchema.parse(human), human);
  fields.set('via', lead);
  fields.set('assignment', assignment.assignment_code);
  const forwarded = input();
  assert.equal(forwarded.via_agent_code, lead);
  assert.equal(forwarded.assignment_code, assignment.assignment_code);
  assert.deepEqual(contracts.AgentCollaborationActionSchema.parse(forwarded), forwarded);
  assert.notEqual(forwarded.idempotency_key, human.idempotency_key);
  assert.equal(input().idempotency_key, forwarded.idempotency_key);
  fields.delete('recipients');
  assert.equal(contracts.AgentCollaborationActionSchema.safeParse(input()).success, false);
  assert.equal(actions.roundtableSelectionAvailable(session, user.code, [partner, thirdAgent], lead), true);
  assert.equal(actions.roundtableSelectionAvailable(session, user.code, [partner], ''), true);
  assert.equal(actions.roundtableSelectionAvailable(session, user.code, [partner], partner), false);
  assert.equal(actions.roundtableSelectionAvailable(session, user.code, [partner], thirdAgent), false);
  assert.equal(actions.roundtableSelectionAvailable(session, 'OTHER', [partner], lead), false);
  assert.equal(actions.roundtableSelectionAvailable({ ...session, members: members.slice(0, 2) }, user.code, [partner, thirdAgent], lead), false);
});

test('roundtable recipients remain distinct from the human author and the explicitly chosen relay', () => {
  const renderFields = (via, recipients) => renderToStaticMarkup(createElement(forms.RoundtableFields, {
    session, user, via, recipients, setVia() {}, setRecipients() {},
  }));
  const pending = renderFields('', [thirdAgent, partner]);
  assert.match(pending, /已选 2 位/);
  assert.match(pending, /仅记录待办，等待人工答复/);
  assert.match(pending, /通过 Luke 转交只读咨询/);
  assert.doesNotMatch(pending, /通过 Nova 转交|可能消耗一次模型额度/);
  const relayed = renderFields(lead, [thirdAgent, partner]);
  assert.match(relayed, /负责转交/);
  assert.match(relayed, /每位被点名的分身可能消耗一次模型额度/);
  assert.equal(relayed.match(/type="checkbox"/g)?.length, 3);
  assert.equal(relayed.match(/checked=""/g)?.length, 2);
  try {
    i18n.setLocale('en-US', false);
    assert.doesNotMatch(renderFields(lead, [partner]), /[\u4e00-\u9fff]/);
    assert.doesNotMatch(renderFields('', [partner]), /[\u4e00-\u9fff]/);
  } finally {
    i18n.setLocale('zh-CN', false);
  }
});

test('session requests use the same-origin project-scoped contract and only post explicit commands', async context => {
  const root = '/api/agent-collab/sessions';
  const path = root + '/' + sessionCode;
  const projectQuery = '?project=' + project.code;
  const responses = [{ sessions: [session] }, options, session, session, session];
  const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: responses.shift() }));
  const controller = new AbortController();
  const start = { project_code: project.code, initiator_agent_code: partner, member_agent_codes: [lead], title: 'Review', idempotency_key: 'start' };
  const command = { action: 'accept', collaboration_code: sessionCode, assignment_code: assignment.assignment_code, lead_revision: 3, idempotency_key: 'confirm' };
  assert.deepEqual(await api.listAgentSessions(project.code, taskCode, controller.signal), [session]);
  assert.deepEqual(await api.getAgentSessionOptions(project.code, controller.signal), options);
  assert.deepEqual(await api.getAgentSession(project.code, sessionCode, controller.signal), session);
  assert.deepEqual(await api.startAgentSession(start), session);
  assert.deepEqual(await api.updateAgentSession(project.code, command), session);
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    root + projectQuery + '&task=' + taskCode, root + '/options' + projectQuery, path + projectQuery, root, path + '/actions' + projectQuery,
  ]);
  for (const [index, call] of fetch.mock.calls.entries()) {
    const init = call.arguments[1];
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    if (index < 3) {
      assert.equal(init.signal, controller.signal);
      assert.equal(init.body, undefined);
    } else {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), index === 3 ? start : command);
    }
  }
});

const event = { event_code: '8123456789ABCDEFGHJK', kind: 'question', actor_user_code: user.code,
  actor_agent_code: null, actor_display_name: user.display_name, target_agent_code: lead, content: 'Which response?',
  assignment_code: assignment.assignment_code, affected_assignment_codes: [], created_at: timestamp };
const question = { ...event, state: 'pending', can_answer: true, can_resolve: true, can_reopen: false, can_escalate: true,
  escalated: false, thread_code: null, answer: null };

test('the shared discussion interleaves public voices, shows one question, and keeps each individual reply actionable', () => {
  const messages = { ...detail, agentSessionPanel: 'messages' };
  const post = { ...event, event_code: 'RT', kind: 'roundtable', content: 'Where should we run this?', target_agent_code: null,
    target_agent_codes: [partner, thirdAgent], via_agent_code: lead };
  const target = { ...question, content: post.content, event_code: 'QM', roundtable_event_code: 'RT', target_agent_code: partner, thread_code: 'FOR_MIA' };
  const other = { ...target, event_code: 'QN', target_agent_code: thirdAgent, state: 'answered', answer: 'Run in the client',
    can_answer: false, thread_code: 'FOR_NOVA' };
  const events = [
    { ...event, kind: 'note', event_code: 'N1', target_agent_code: null, content: 'A public note' },
    post,
    { ...event, kind: 'note', event_code: 'N2', actor_agent_code: lead, target_agent_code: null, content: 'Add Windows' },
    { ...event, kind: 'answer', event_code: 'A', actor_agent_code: thirdAgent, parent_event_code: 'QN', content: other.answer },
    { ...event, kind: 'decision', event_code: 'D', content: 'Try a pilot' },
  ];
  const selected = { ...session, questions: [target, other], events };
  const html = render(messages, { selected });
  assert.equal(html.match(/Where should we run this\?/g)?.length, 1);
  assert.equal(html.match(/Run in the client/g)?.length, 1);
  assert.match(html, /A public note[\s\S]*Liam[\s\S]*Luke[\s\S]*@Mia[\s\S]*@Nova[\s\S]*Where should we run this\?[\s\S]*Add Windows[\s\S]*Nova[\s\S]*Run in the client[\s\S]*Try a pilot/);
  assert.match(html, /待答复[\s\S]*thread=FOR_MIA[\s\S]*答复<\/button>[\s\S]*已答复[\s\S]*thread=FOR_NOVA/);
  assert.equal(html.match(/>答复<\/button>/g)?.length, 1);
  assert.equal(html.match(/>标为已解决<\/button>/g)?.length, 2);
  assert.match(html, /圆桌提问/);
  assert.doesNotMatch(render(messages, { selected, locale: 'en-US' }), /[\u4e00-\u9fff]/);
  const closed = render(messages, { selected: { ...selected, status: 'closed', can_write: false } });
  assert.match(closed, /Add Windows[\s\S]*Run in the client/);
  assert.doesNotMatch(closed, /答复<\/button>|标为已解决<\/button>|交给本场负责人<\/button>|圆桌提问<\/button>/);
});

test('directed questions show the real human author and target without claiming a client was woken', () => {
  const messages = { ...detail, agentSessionPanel: 'messages' };
  const selected = { ...session, questions: [question], events: [event, { ...event, kind: 'note',
    event_code: 'NOTE', actor_agent_code: thirdAgent, target_agent_code: null, content: 'An update' }] };
  const html = render(messages, { selected });
  assert.match(html, /不会自动唤醒客户端/);
  assert.match(html, /请 Luke 回答[\s\S]*Liam[\s\S]*人工操作[\s\S]*Which response/);
  assert.match(html, /Nova[\s\S]*Agent[\s\S]*An update/);
  assert.match(html, /答复<\/button>[\s\S]*标为已解决[\s\S]*交给本场负责人/);
  assert.doesNotMatch(html, /查看咨询记录|重新打开/);
  const unavailable = render(messages, { selected: { ...selected, members: members.filter(m => m.agent_code !== lead),
    questions: [{ ...question, can_answer: false }] } });
  assert.match(unavailable, /答疑分身已不可用[\s\S]*交给本场负责人/);
  assert.doesNotMatch(unavailable, /请 已不可用/);
  const resolved = { ...question, state: 'resolved', can_answer: false, can_resolve: false, can_escalate: false,
    can_reopen: true, thread_code: 'PUBLIC', answer: '200 OK' };
  const result = render(messages, { selected: { ...selected, questions: [resolved] } });
  assert.match(result, /已解决[\s\S]*thread=PUBLIC&scope=public[\s\S]*200 OK[\s\S]*重新打开/);
  assert.match(result, /答疑分身 · Luke/);
  assert.doesNotMatch(result, /请 Luke 回答|交给本场负责人|答复<\/button>/);
  const answered = render(messages, { selected: { ...selected, questions: [{ ...resolved, state: 'answered' }],
    events: [event, { ...event, kind: 'answer', event_code: 'ANSWER', parent_event_code: event.event_code,
      content: resolved.answer, actor_agent_code: lead, target_agent_code: lead }] } });
  assert.match(answered, /已答复[\s\S]*答疑分身 · Luke/);
  assert.doesNotMatch(answered, /请 Luke 回答|答复<\/span><span>→ Luke/);
  assert.doesNotMatch(render(messages, { selected, locale: 'en-US' }), /[\u4e00-\u9fff]/);
});

test('decision checks are per assignment and only the affected assignees get a check action', () => {
  const panel = { ...detail, agentSessionPanel: 'decisions' };
  const first = { ...assignment, state: 'accepted', can_acknowledge: true, pending_decision_codes: ['D'] };
  const second = { ...assignment, state: 'accepted', agent_code: partner, assignment_code: 'J2', task_title: 'UI checks' };
  const third = { ...second, assignment_code: 'J3', task_title: 'Not affected' };
  const decision = { ...event, event_code: 'D', assignment_code: null, kind: 'decision', target_agent_code: null,
    content: 'Use v2', affected_assignment_codes: [first.assignment_code, second.assignment_code] };
  const receipt = { ...event, event_code: 'R', kind: 'acknowledge', assignment_code: 'J2', parent_event_code: 'D' };
  const selected = { ...session, assignments: [first, second, third], events: [decision, receipt] };
  const html = render(panel, { selected });
  assert.equal((html.match(/>核对结论<\/button>/g) ?? []).length, 1);
  assert.match(html, /API checks[\s\S]*待核对[\s\S]*UI checks[\s\S]*已核对/);
  assert.doesNotMatch(html, /Not affected/);
  assert.doesNotMatch(render(panel, { selected: { ...selected, status: 'closed' } }), /核对结论<\/button>|发布结论<\/button>/);
  assert.doesNotMatch(render(panel, { selected, locale: 'en-US' }), /[\u4e00-\u9fff]/);
});

test('refreshes cannot silently retarget a pending form or consent to work after its state changed', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  function disabled(operation, latest, outdated = false) {
    function Probe() {
      const dialog = forms.AgentSessionAction({ operation, user, session: latest, outdated });
      return String(dialog.props.submitDisabled);
    }
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))) === 'true';
  }
  try {
    const accept = { action: 'accept', assignment };
    assert.equal(disabled(accept, session), false);
    assert.equal(disabled(accept, session, true), true);
    assert.equal(disabled(accept, { ...session, assignments: [{ ...assignment, state: 'cancelled' }] }), true);
    const invalid = { ...session, assignments: [{ ...assignment, issue: 'task_reassigned' }] };
    assert.equal(disabled(accept, invalid), true);
    assert.equal(disabled({ action: 'decline', assignment }, invalid), true);
    assert.equal(disabled({ action: 'note', assignment }, invalid), true);
    assert.equal(disabled({ action: 'cancel_assignment', assignment }, invalid), false);
    assert.equal(disabled({ action: 'cancel_assignment', assignment }, { ...invalid, can_manage: false }), true);
    const answer = { action: 'answer', question };
    assert.equal(disabled(answer, { ...session, questions: [question] }), false);
    assert.equal(disabled(answer, { ...session, questions: [{ ...question, target_agent_code: partner }] }), true);
    const current = { ...assignment, state: 'accepted', can_acknowledge: true, pending_decision_codes: ['new'] };
    const check = { action: 'acknowledge', assignment: current, decision: { event_code: 'old' } };
    assert.equal(disabled(check, { ...session, assignments: [current] }), true);
    assert.equal(disabled({ ...check, decision: { event_code: 'new' } }, { ...session, assignments: [current] }), false);
    const blocked = { ...session, assignments: [{ ...current, can_report: true, issue: 'task_cancelled' }] };
    assert.equal(disabled({ ...check, decision: { event_code: 'new' } }, blocked), true);
    assert.equal(disabled({ action: 'report', assignment: current }, blocked), true);
  } finally {
    client.clear();
  }
});

test('invalid assignments explain recovery and retain the original discussion without offering actions to the old executor', () => {
  const reasons = {
    task_reassigned: '任务已改派', task_cancelled: '任务已取消',
    agent_unavailable: '执行分身不可用', task_no_longer_open: '任务已提交或结束',
  };
  for (const [issue, reason] of Object.entries(reasons)) {
    const bad = { ...assignment, issue, can_report: true, can_acknowledge: true, pending_decision_codes: ['D'] };
    const decision = { ...event, event_code: 'D', kind: 'decision', affected_assignment_codes: [assignment.assignment_code] };
    const selected = { ...session, assignments: [bad], events: [event, decision] };
    const html = render(detail, { selected });
    assert.ok(html.includes(reason + '，请本场负责人撤回分工。'));
    assert.match(html, /1 项分工待撤回[\s\S]*查看原帖[\s\S]*Which response[\s\S]*取消分工/);
    assert.doesNotMatch(html, /接受分工|拒绝分工|汇报成果|留言或提问|项待核对/);
    assert.doesNotMatch(render(detail, { selected: { ...selected, can_manage: false,
      assignments: [{ ...bad, can_cancel: false }] } }), /取消分工|分工待撤回/);
    const decisions = render({ ...detail, agentSessionPanel: 'decisions' }, { selected });
    assert.match(decisions, /待撤回[\s\S]*无需核对/);
    assert.doesNotMatch(decisions, /核对结论<\/button>|发布结论<\/button>|项待核对/);
    assert.doesNotMatch(render(detail, { selected, locale: 'en-US' }), /[\u4e00-\u9fff]/);
    assert.equal(actions.canApplyDecision(bad), false);
    assert.equal(actions.openAssignment(bad), true);
  }
});

test('replacement assignments inherit the task decision, keep separate receipts and never rewrite the original targets', () => {
  const panel = { ...detail, agentSessionPanel: 'decisions' };
  const original = { ...assignment, state: 'declined', assignment_code: 'FIRST1' };
  const withdrawn = { ...assignment, state: 'cancelled', assignment_code: 'SECOND' };
  const next = { ...assignment, state: 'accepted', assignment_code: 'THIRD3', can_acknowledge: true, pending_decision_codes: ['D'] };
  const decision = { ...event, event_code: 'D', assignment_code: null, kind: 'decision', target_agent_code: null,
    content: 'Use v2', affected_assignment_codes: [original.assignment_code] };
  const receipt = { ...event, event_code: 'R', kind: 'acknowledge', assignment_code: withdrawn.assignment_code, parent_event_code: 'D' };
  const selected = { ...session, assignments: [original, withdrawn, next], events: [decision, receipt] };
  const html = render(panel, { selected });
  assert.match(html, /已拒绝 · #FIRST1[\s\S]*无需核对/);
  assert.match(html, /已取消 · #SECOND[\s\S]*已核对/);
  assert.match(html, /已接单 · #THIRD3[\s\S]*待核对/);
  assert.equal((html.match(/>核对结论<\/button>/g) ?? []).length, 1);
  assert.deepEqual(decision.affected_assignment_codes, [original.assignment_code]);
  const done = render(panel, { selected: { ...selected, assignments: [original, withdrawn, { ...next, pending_decision_codes: [] }],
    events: [...selected.events, { ...receipt, event_code: 'R2', assignment_code: next.assignment_code }] } });
  assert.match(done, /已接单 · #THIRD3[\s\S]*已核对/);
  assert.doesNotMatch(done, /核对结论<\/button>/);
});
