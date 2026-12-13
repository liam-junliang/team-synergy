import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSsrServer } from './ssr-server.mjs';

let vite;
before(async () => {
  vite = await createSsrServer();
});
after(async () => vite?.close());


const base = { title: 'A', content: 'First', folder: 'F', keywords: ['red', 'blue'] };
const latest = { ...base, content: 'Latest', folder: 'Other', keywords: ['blue', 'red'] };
const draft = { ...base, content: 'Mine', title: 'My title', keywords: [] };
test('an explicit three-way merge preserves independent document edits, including clears and list order', async () => {
  const { mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts');
  assert.equal(mergeDraftFields(base, draft, latest).draft, null);
  assert.deepEqual(mergeDraftFields(base, draft, latest).conflicts, ['content', 'keywords']);
  assert.equal(mergeDraftFields(base, draft, latest, { content: 'mine' }).draft, null);
  const result = mergeDraftFields(base, draft, latest, { content: 'latest', keywords: 'mine' });
  assert.deepEqual(result.draft, { ...draft, content: 'Latest', folder: 'Other' });
  assert.equal(draft.folder, 'F');
  assert.equal(latest.title, 'A');
  assert.deepEqual(mergeDraftFields(base, latest, latest).conflicts, []);
});

test('a fresh version shows both texts and blocks adoption until all overlapping fields are resolved', async () => {
  const { DraftChanges } = await vite.ssrLoadModule('/src/DraftChanges.tsx');
  const labels = { title: '标题', content: 'Markdown 正文', folder: '所属文件夹', keywords: '检索关键词' };
  const markup = renderToStaticMarkup(createElement(DraftChanges, { revision: 8, base, draft, latest, labels, onMerge: assert.fail }));
  assert.match(markup, /第 8 版/);
  assert.match(markup, /Latest/);
  assert.match(markup, /Mine/);
  assert.match(markup, /Other/);
  assert.equal((markup.match(/type="radio"/g) ?? []).length, 4);
  assert.match(markup, /<button[^>]*disabled=""[^>]*>合并到草稿/);
  assert.doesNotMatch(markup, /type="submit"/);
});

test('dialog keyboard navigation includes embedded editors', () => {
  const source = readFileSync(new URL('../src/DialogLayer.tsx', import.meta.url), 'utf8');
  assert.match(source, /focusableSelector = .*\biframe\b/);
});

test('a large diagram and its preview stay together without serializing the entire drawing to compare them', async () => {
  const { mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts');
  const image = { content_kind: 'image', source_content: 'x'.repeat(6 * 1024 * 1024), preview_svg: null };
  const source = { ...image, preview_svg: '<svg/>' };
  const next = { ...image, source_content: 'new' };
  for (const value of [source, next]) Object.defineProperty(value, 'toJSON', { value: assert.fail });
  assert.equal(mergeDraftFields({ image }, { image: source }, { image: next }).draft, null);
  assert.equal(mergeDraftFields({ image }, { image: source }, { image: next }, { image: 'mine' }).draft.image, source);
  assert.deepEqual(mergeDraftFields({ image }, { image: { ...image } }, { image: next }).draft.image, next);
});

const projectDoc = {
  project_code: 'P', document_code: 'D', can_edit: true, title: 'Document A', kind: 'deployment', status: 'active',
  folder_code: null, current_revision: 4, summary: '', content: 'Private document text',
};

async function renderDocument(document, error) {
  const { HandoffDocumentEditor } = await vite.ssrLoadModule('/src/HandoffDocumentEditor.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const queryKey = ['handoff-document', 'D'];
  client.setQueryData(queryKey, document);
  if (error) client.getQueryCache().find({ queryKey }).setState({ error, status: 'error' });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(HandoffDocumentEditor, {
      projectCode: 'P', documentCode: 'D', folders: [], onSaved: assert.fail, onClose: assert.fail,
    })));
  } finally { client.clear(); }
}

test('only the editable document with matching project and code can initialize the shared editor', async () => {
  const ready = await renderDocument(projectDoc);
  assert.match(ready, /Private document text/);
  assert.match(ready, /保存新版本/);
  assert.match(ready, /aria-describedby/);
  for (const changes of [{ can_edit: false }, { status: 'archived' }, { project_code: 'other' }, { document_code: 'other' },
    { source_kind: 'architecture' }, { source_kind: 'testing' }, { source_kind: 'requirement' }]) {
    const rejected = await renderDocument({ ...projectDoc, ...changes });
    assert.doesNotMatch(rejected, /Private document text|Document A|保存新版本/);
    assert.match(rejected, /role="alert"/);
  }
});

test('a denied editor never reuses a cached document, pending sync leaves controls paused', async () => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const paused = await renderDocument(projectDoc, new ApiError('unavailable', 'timeout', 503));
  assert.match(paused, /重新同步/);
  assert.match(paused, /role="dialog"[\s\S]*<fieldset[^>]*disabled=""[\s\S]*Private document text/);
  const denied = await renderDocument(projectDoc, new ApiError('project_document_forbidden', 'denied', 403));
  assert.doesNotMatch(denied, /Private document text|Document A|保存新版本/);
});

test('the revision shown when editing is pinned until an explicit merge includes the latest folder and legacy kind', async () => {
  const { projectDocumentDraft, handoffRevisionInput } = await vite.ssrLoadModule('/src/HandoffDocumentEditor.tsx');
  const { mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts');
  const initial = projectDocumentDraft(projectDoc);
  const draft = { ...initial, title: 'My title' };
  const incoming = { ...projectDoc, title: 'Other title', current_revision: 5, content: 'New body', folder_code: 'new', kind: 'operations' };
  const current = projectDocumentDraft(incoming);
  assert.equal(handoffRevisionInput(projectDoc, draft).base_revision, 4);
  assert.equal(mergeDraftFields(initial, draft, current).draft, null);
  const resolved = mergeDraftFields(initial, draft, current, { title: 'mine' }).draft;
  const payload = handoffRevisionInput(incoming, { ...resolved, change_summary: 'My reason' });
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
    title: 'My title', summary: '', content: 'New body', folder_code: 'new', change_summary: 'My reason', base_revision: 5,
  });
});

test('a failed local text import keeps the draft, allows choosing the same file, then reports the name without its extension', async () => {
  const { MarkdownEditorField } = await vite.ssrLoadModule('/src/MarkdownEditorField.tsx');
  let pick;
  const states = [], imported = [];
  function Probe() {
    const view = MarkdownEditorField({ value: 'Keep this', onChange: assert.fail,
      onImport: (...args) => imported.push(args), onReading: value => states.push(value) });
    function visit(node) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node?.type === 'input' && node.props.type === 'file') pick = node.props.onChange;
      else if (node?.props) visit(node.props.children);
    }
    visit(view);
    return view;
  }
  const markup = renderToStaticMarkup(createElement(Probe));
  assert.match(markup, /导入本地文件/);
  const file = { name: 'Import.md', async text() { throw new Error('read failed'); } };
  const target = { files: [file], value: 'Import.md' };
  await pick({ target });
  assert.equal(target.value, '');
  assert.deepEqual(imported, []);
  file.text = async () => 'From file';
  await pick({ target });
  assert.deepEqual(imported, [['From file', 'Import']]);
  assert.deepEqual(states, [true, false, true, false]);
});

test('modal layers pause the page once and restore it after nested or out-of-order closes', async () => {
  const { registerDialogLayer } = await vite.ssrLoadModule('/src/DialogLayer.tsx');
  const layer = () => ({
    inert: false, hidden: null, contains: () => false, getAttribute() { return this.hidden; },
    setAttribute(name, value) { assert.equal(name, 'aria-hidden'); this.hidden = value; },
    removeAttribute(name) { assert.equal(name, 'aria-hidden'); this.hidden = null; },
  });
  const root = layer(), first = layer(), second = layer();
  for (const parentFirst of [false, true]) {
    const closeFirst = registerDialogLayer(first, root);
    assert.equal(root.inert, true);
    assert.equal(root.hidden, 'true');
    const closeSecond = registerDialogLayer(second, root);
    assert.equal(first.hidden, 'true');
    assert.equal(first.inert, true);
    assert.equal(second.inert, false);
    const [close, finish] = parentFirst ? [closeFirst, closeSecond] : [closeSecond, closeFirst];
    assert.equal(close(), !parentFirst);
    assert.equal(close(), false);
    assert.equal(root.inert, true);
    if (!parentFirst) assert.equal(first.inert, false);
    if (!parentFirst) assert.equal(first.hidden, null);
    assert.equal(finish(), true);
    assert.equal(root.inert, false);
    assert.equal(root.hidden, null);
  }
  root.hidden = 'false';
  registerDialogLayer(first, root)();
  assert.equal(root.hidden, 'false');
  root.inert = true;
  registerDialogLayer(first, root)();
  assert.equal(root.inert, true, 'respect an already inert application');
});
