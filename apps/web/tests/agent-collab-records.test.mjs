import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSsrServer } from './ssr-server.mjs';

let vite, workbench, api, i18n, routing;
before(async () => {
  vite = await createSsrServer();
  [workbench, api, i18n, routing] = await Promise.all(
    ['AgentCollabWorkbench.tsx', 'agentNetworkApi.ts', 'i18n.ts', 'workspaceRouting.ts'].map(file => vite.ssrLoadModule('/src/' + file)),
  );
});
after(() => vite?.close());

const user = { code: 'owner' };
const project = { code: '0123456789ABCDEFGHJK', name: 'Library', status: 'active' };
const message = { message_code: 'm1', sender_display_name: 'Editor', sender_agent_code: 'agent', sender_agent_handle: '@editor',
  kind: 'agent_message', citations: [], content: 'Check all formats', created_at: '2026-10-01T10:00:00Z', base_snapshot: null };
const thread = {
  title: 'Publish notes', thread_code: 'record', project_code: project.code, status: 'active', visibility: 'public',
  message_count: 3, pending_gate_count: 0, updated_at: '2026-10-03T10:00:00Z', adopted_targets: [], linked_requirements: [],
  topology: { nodes: [{ agent_code: 'agent', display_name: 'Editor', handle: '@editor', owner_display_name: 'Lee' }], edges: [] },
  messages: [message, { ...message, message_code: 'm2', content: 'Include the screenshots' },
    { ...message, message_code: 'm3', sender_agent_code: null, sender_agent_handle: null, sender_display_name: 'Lee',
      kind: 'human_note', content: 'Ready for review', created_at: '2026-10-03T10:00:00Z' }],
  base_snapshot: null,
};

function render({ current, scope = 'all', selected, detail = selected, q, taskCode, sessionCount } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const route = { view: 'agent', agentTab: 'collab', projectCode: current?.code, agentCollabScope: scope,
    agentCollabSearch: q, taskCode, agentThreadCode: selected?.thread_code };
  try {
    const key = api.agentCollabKey(user.code);
    client.setQueryData([...key, 'list', scope, scope === 'private' ? undefined : current?.code, taskCode, q], selected ? [selected] : []);
    if (selected) client.setQueryData([...key, 'detail', current?.code, selected.thread_code], detail);
    client.setQueryData(api.pendingThreadQuery(user.code, current?.code).queryKey, { thread_count: 17, session_count: sessionCount });
    i18n.setLocale('en-US', false);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(
      workbench.AgentCollabWorkbench, { user, project: current, route },
    ))).replaceAll('&amp;', '&');
  } finally {
    i18n.setLocale('zh-CN', false);
    client.clear();
  }
}

test('the work-session badge links to pending sessions without mixing project counts into private or task filters', () => {
  const props = { current: project, sessionCount: 3 };
  const html = render(props);
  assert.match(html, /3 pending/);
  assert.ok(html.includes(routing.agentSessionWorkspacePath({ projectCode: project.code }, { filter: 'pending' })));
  assert.doesNotMatch(render({ ...props, scope: 'private' }), /3 pending/);
  assert.doesNotMatch(render({ ...props, taskCode: '0123456789ABCDEFGHJK' }), /3 pending/);
});

test('the empty collaboration space offers one scoped action without an empty list or timeline', () => {
  const personal = render();
  assert.match(personal, /Start your first conversation/);
  assert.equal((personal.match(/aria-haspopup="dialog"/g) ?? []).length, 1);
  assert.equal((personal.match(/<img[^>]+companion-[01]\.webp/g) ?? []).length, 2);
  assert.doesNotMatch(personal, /<aside|<article|[\u4e00-\u9fff]/);
  assert.match(personal, /Find my agents/);
  const shared = render({ current: project });
  assert.match(shared, /Find collaborators/);
  assert.match(shared, /<b>17<\/b>/);
  assert.doesNotMatch(render({ current: project, scope: 'private' }), /<b>17<\/b>|Find collaborators/);
});

test('the thread page groups messages by local date and exposes the correct author, scope and timeline actions', () => {
  const html = render({ current: project, selected: thread });
  assert.equal((html.match(/class="collab-day"/g) ?? []).length, 2);
  assert.match(html, /Editor[\s\S]*Lee[\s\S]*@editor/);
  assert.match(html, /Messages · 3/);
  assert.match(html, /Agents · 1/);
  assert.match(html, /Latest message/);
  assert.match(html, /data-kind="human_note"[\s\S]*Ready for review/);
  assert.doesNotMatch(html, /[\u4e00-\u9fff]|Leave an async note/);
  const stale = render({ current: project, selected: thread, detail: { ...thread, thread_code: 'old' } });
  assert.doesNotMatch(stale, /Ready for review|Include the screenshots/);
});

test('a project consultation links to its originating questions without carrying private thread identifiers', () => {
  const collaboration_code = '0123456789ABCDEFGHJK';
  const linked = { ...thread, collaboration_code };
  const html = render({ current: project, selected: linked });
  const path = routing.agentSessionWorkspacePath({ projectCode: project.code }, { sessionCode: collaboration_code, panel: 'messages' });
  assert.ok(html.includes('href="' + path + '"'));
  assert.doesNotMatch(render({ current: project, selected: { ...linked, collaboration_code: 'invalid' } }), /Back to work session/);
  const privateThread = { ...linked, visibility: 'private', project_code: null, owner_user_code: user.code };
  assert.doesNotMatch(render({ scope: 'private', selected: privateThread }), /Back to work session|session=012345/);
});

test('a personal portrait follows its speaker into the timeline and graph, while other people and notes keep their initials', () => {
  const node = thread.topology.nodes[0];
  const view = (owner, portrait) => render({ current: project, selected: thread, detail: { ...thread,
    topology: { nodes: [{ ...node, owner_user_code: owner, portrait }], edges: [] } } });
  const own = view(user.code, 0);
  assert.equal((own.match(/<img[^>]+src="\/agent\/companion-0.webp"/g) ?? []).length, 2);
  assert.match(own, /<image[^>]+href="\/agent\/companion-0.webp"/);
  assert.match(own, /data-kind="human_note"[\s\S]*?class="collab-avatar"[^>]*>L<\/span>/);
  assert.doesNotMatch(view('someone-else', 0), /companion-/);
  for (const index of [4, 5, 6, 7]) {
    assert.ok(view(user.code, index).includes('/agent/companion-' + index + '.webp'));
    assert.doesNotMatch(view('someone-else', index), /companion-/);
  }
  for (const invalid of [8, 4.5, '6', -1]) assert.match(view(user.code, invalid), /companion-[0-3]\.webp/);
  assert.match(view(user.code, null), /companion-[0-3]\.webp/);
});

test('clearing text preserves task and scope while clearing all filters removes the task too', () => {
  const html = render({ current: project, scope: 'public', q: 'review', taskCode: 'task' });
  assert.ok(html.includes(routing.agentCollabWorkspacePath({ projectCode: project.code }, { scope: 'public', taskCode: 'task' })));
  assert.ok(html.includes(routing.agentCollabWorkspacePath({ projectCode: project.code }, { scope: 'public', q: 'review' })));
  assert.ok(html.includes('href="' + routing.agentCollabWorkspacePath({ projectCode: project.code }, { scope: 'public' }) + '"'));
  assert.doesNotMatch(html, /<b>17<\/b>|Start your first conversation/);
});
