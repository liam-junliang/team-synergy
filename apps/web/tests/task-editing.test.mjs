import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;
before(async () => {
  vite = await createSsrServer();
});
after(async () => vite?.close());
const original = {
  code: 'T-1', title: 'First title', brief: 'First instructions', project_code: 'P-1',
  requirement_codes: ['OLD'], status: 'assigned', base_snapshot: 5,
  acceptance: [{id: 'AC-1', text: 'Keep this'}, {id: 'AC-3', text: 'Check this'}],
  validation_seams: ['check'], scope: { writable_paths: ['src/**'] },
};
const updated = { ...original, base_snapshot: 6, brief: 'Changed in CLI', requirement_codes: ['NEW'] };
function render(component, props, caches = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['requirements', 'P-1'], []);
  for (const [key, value] of caches) client.setQueryData(key, value);
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component, props)));
  } finally { client.clear(); }
}

test('an open edit keeps its snapshot until the person explicitly merges the new changes', async () => {
  const { contractDraft, contractUpdate, mergeTaskDraft } = await vite.ssrLoadModule('/src/taskContractDraft.ts');
  const draft = { ...contractDraft(original), title: ' My title ' };
  const input = contractUpdate(original, draft);
  assert.equal(input.base_snapshot, 5);
  assert.equal(input.brief, original.brief);
  assert.equal('requirement_codes' in input, false);
  const merge = mergeTaskDraft(original, draft, updated);
  assert.deepEqual(merge.changed, ['brief', 'requirements']);
  assert.deepEqual(merge.conflicts, []);
  assert.equal(merge.draft.title, draft.title);
  assert.equal(merge.draft.brief, updated.brief);
  assert.equal(draft.brief, original.brief);
  assert.deepEqual(merge.draft.requirements, ['NEW']);
  const rebased = contractUpdate(updated, merge.draft);
  assert.deepEqual(rebased, { ...input, title: 'My title', base_snapshot: 6, brief: updated.brief });
});

test('overlaps need a separate choice per field and never silently remove links or criteria', async () => {
  const { contractDraft, contractUpdate, mergeTaskDraft } = await vite.ssrLoadModule('/src/taskContractDraft.ts');
  const draft = { ...contractDraft(original), brief: 'Web text', requirements: [], acceptance: [{id: 'WEB', text: 'Local'}] };
  const next = { ...updated, acceptance: [{id: 'CLI', text: 'Remote'}] };
  const pending = mergeTaskDraft(original, draft, next);
  assert.equal(pending.draft, null);
  assert.deepEqual(pending.conflicts.sort(), ['acceptance', 'brief', 'requirements']);
  assert.equal(mergeTaskDraft(original, draft, next, { brief: 'latest' }).draft, null);
  const { draft: merged } = mergeTaskDraft(original, draft, next, { brief: 'latest', requirements: 'mine', acceptance: 'latest' });
  assert.deepEqual(merged.acceptance, next.acceptance);
  assert.equal(merged.brief, next.brief);
  assert.deepEqual(contractUpdate(next, merged).requirement_codes, []);
  assert.deepEqual(mergeTaskDraft(original, contractDraft(updated), updated).conflicts, []);
});

test('acceptance names remain unique after removing a middle row, and empty or duplicate fields cannot save', async () => {
  const { contractDraft, contractUpdate, nextCriterionId } = await vite.ssrLoadModule('/src/taskContractDraft.ts');
  const draft = contractDraft(original);
  assert.equal(nextCriterionId(draft.acceptance), 'AC-2');
  assert.equal(contractUpdate(original, { ...draft, acceptance: [] }), null);
  assert.equal(contractUpdate(original, { ...draft, title: '  ' }), null);
  assert.equal(contractUpdate(original, { ...draft, acceptance: [...draft.acceptance, { id: ' AC-1 ', text: 'Copy' }] }), null);
  assert.equal(contractUpdate(original, { ...draft, acceptance: [{ id: 'AC-1', text: '  ' }] }), null);
  const input = contractUpdate(original, { ...draft, paths: ' ', validation: ' a \n\n b ' });
  assert.equal(input.scope, null);
  assert.deepEqual(input.validation_seams, ['a', 'b']);
});

test('an edit or cancellation does not adopt a polling update, and a task in progress cannot be rebased', async () => {
  const { TaskManagementForm } = await vite.ssrLoadModule('/src/TaskManagementForm.tsx');
  for (const action of ['edit', 'cancel']) {
    const active = render(TaskManagementForm, { action, original, current: original });
    const stale = render(TaskManagementForm, { action, original, current: updated });
    const label = action === 'edit' ? '保存修改' : '确认取消任务';
    const submit = html => html.match(new RegExp('<button [^>]*>' + label + '</button>'))?.[0] ?? '';
    assert.ok(submit(active));
    if (action === 'edit') assert.match(submit(active), /disabled/, 'saving an untouched task should not create a revision');
    else assert.doesNotMatch(submit(active), /disabled/);
    assert.match(submit(stale), /disabled/);
    assert.match(stale, /#5/);
    assert.match(stale, /#6/);
    if (action === 'edit') {
      assert.ok(stale.includes('First instructions') && stale.includes('Changed in CLI'));
      assert.match(stale, /合并到草稿/);
    } else assert.doesNotMatch(stale, /合并到草稿/);
    const running = render(TaskManagementForm, { action, original, current: { ...updated, status: 'running' } });
    assert.doesNotMatch(running, /合并到草稿/);
    assert.match(submit(running), /disabled/);
  }
});

test('only transient reads may keep a previous task visible while a retry is available', async () => {
  const { transientTaskError } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(transientTaskError(new ApiError('service_error', '', status)), true);
  for (const status of [400, 401, 403, 404, 410]) assert.equal(transientTaskError(new ApiError('access_denied', '', status)), false);
  assert.equal(transientTaskError(new ApiError('project_archived', '', 503)), false);
  assert.equal(transientTaskError(new TypeError('Failed to fetch')), true);
  assert.equal(transientTaskError(new DOMException('Session changed', 'AbortError')), false);
  assert.equal(transientTaskError(null), false);
});

test('a sync interruption leaves the form mounted with a retry outside the disabled controls', async () => {
  const { TaskSyncBoundary } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const draft = createElement('input', { defaultValue: 'My unsubmitted draft' });
  try {
    await setLocale('en-US', false);
    const paused = render(TaskSyncBoundary, { retry() {}, children: draft });
    assert.match(paused, /role="alert".*Retry sync.*<fieldset[^>]*disabled[^>]*>.*My unsubmitted draft/);
    const resumed = render(TaskSyncBoundary, { children: draft });
    assert.doesNotMatch(resumed, /disabled|Retry sync/);
    assert.match(resumed, /My unsubmitted draft/);
    const { TaskManagementForm } = await vite.ssrLoadModule('/src/TaskManagementForm.tsx');
    const conflict = render(TaskManagementForm, { action: 'edit', original, current: updated });
    assert.match(conflict, /task changed from #5 to #6/i);
    assert.match(conflict, /Merge into draft/);
    assert.doesNotMatch(conflict, /[\u4e00-\u9fff]/u);
  } finally { setLocale('zh-CN', false); }
});

test('project read recovery prioritizes access loss and pauses portal form and footer without disabling retry', async () => {
  const { ProjectSyncBoundary, projectReadErrors } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  const { WorkspaceFormDialog } = await vite.ssrLoadModule('/src/WorkspaceDialog.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const calls = [];
  const stale = { isError: true, data: [], error: new TypeError('Network'), refetch: () => calls.push('source') };
  const denied = { ...stale, error: new ApiError('project_forbidden', 'Denied', 403) };
  assert.equal(projectReadErrors([stale, denied]).failed, denied);
  const missing = { ...stale, data: undefined };
  assert.equal(projectReadErrors([missing]).failed, missing);
  assert.equal(projectReadErrors([stale]).failed, undefined);
  projectReadErrors([stale, { ...stale, refetch: () => calls.push('features') }]).retry();
  assert.deepEqual(calls, ['source', 'features']);
  const dialog = createElement(WorkspaceFormDialog, { title: 'Edit', description: 'Notes', dirty: false,
    onClose() {}, onSubmit() {}, pending: false, submitLabel: 'Save', submitDisabled: false,
  }, createElement('textarea', { defaultValue: 'In progress' }));
  const paused = render(ProjectSyncBoundary, { retry() {}, children: dialog });
  assert.match(paused, /role="dialog"[\s\S]*?role="alert"[\s\S]*?重新同步[\s\S]*?<fieldset[^>]*disabled[^>]*>[\s\S]*In progress[\s\S]*Save[\s\S]*<\/fieldset>/);
  assert.doesNotMatch(render(ProjectSyncBoundary, { children: dialog }), /disabled|重新同步/);
});
