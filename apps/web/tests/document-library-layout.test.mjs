import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;
let ProjectDocumentHeader;
let ProjectDocumentHistory;
before(async () => {
  vite = await createSsrServer();
  ({ ProjectDocumentHeader, ProjectDocumentHistory } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx'));
});
after(async () => { await vite?.close(); });

const revisions = [2, 1].map(revision => ({ revision_code: `REV-${revision}`, revision, title: `版本标题 ${revision}`, summary: '文档摘要', content: '文档正文', change_summary: `修订说明 ${revision}`, created_at: '2026-10-16T00:00:00Z' }));
const document = { document_code: 'DOC-A', folder_name: '项目规范', kind: 'general', title: '当前标题', summary: '文档摘要', current_revision: 2, can_edit: true, updated_at: '2026-10-16T00:00:00Z', revisions };
const headerProps = { document, historical: null, authorName: 'Liam', historyOpen: false, onToggleHistory() {}, onReturnCurrent() {}, onEdit() {} };

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node?.props) return [];
  return [node, ...elements(node.props.children)];
}

test('历史版本的返回操作位于标题上方工具栏，与当前版本编辑操作使用同一位置和尺寸', () => {
  const current = renderToStaticMarkup(createElement(ProjectDocumentHeader, headerProps));
  const historical = renderToStaticMarkup(createElement(ProjectDocumentHeader, { ...headerProps, historical: revisions[1] }));
  const toolbar = html => html.match(/<div role="group" aria-label="文档操作"[\s\S]*?<\/div>/)[0];
  assert.match(toolbar(current), /w-28 justify-center">编辑文档/);
  assert.match(toolbar(historical), /w-28 justify-center">返回当前版本/);
  assert.doesNotMatch(historical, /编辑文档/);
  assert.match(historical, /版本标题 1/);
  for (const html of [current, historical]) {
    assert.ok(html.lastIndexOf('</button>') < html.indexOf('<h2'), '操作按钮都在标题和摘要上方，不追加内容行');
    assert.match(html, /min-h-8/);
  }
});

test('版本入口提供展开状态，返回当前版本和展开操作分别触发对应回调', () => {
  const actions = [];
  const tree = ProjectDocumentHeader({ ...headerProps, historical: revisions[1], historyOpen: true,
    onReturnCurrent: () => actions.push('current'), onToggleHistory: () => actions.push('history') });
  const buttons = elements(tree).filter(node => node.type === 'button');
  buttons.find(node => node.props.children === '返回当前版本').props.onClick();
  const toggle = buttons.find(node => node.props['aria-controls'] === 'document-version-history');
  assert.equal(toggle.props['aria-expanded'], true);
  toggle.props.onClick();
  assert.deepEqual(actions, ['current', 'history']);
});

test('展开的版本面板可收起，选择历史版本与当前版本保留正确的版本映射', () => {
  const selected = [];
  let closed = false;
  const props = { document, viewRevision: 1, onSelect: revision => selected.push(revision), onClose: () => { closed = true; } };
  const tree = ProjectDocumentHistory(props);
  const buttons = elements(tree).filter(node => node.type === 'button');
  const versions = buttons.filter(node => node.props['aria-pressed'] !== undefined);
  assert.equal(versions[0].props['aria-pressed'], false);
  assert.equal(versions[1].props['aria-pressed'], true);
  versions[1].props.onClick();
  versions[0].props.onClick();
  assert.deepEqual(selected, [1, null]);
  buttons.find(node => node.props['aria-label'] === '收起版本记录').props.onClick();
  assert.equal(closed, true);
  const html = renderToStaticMarkup(createElement(ProjectDocumentHistory, props));
  assert.match(html, /id="document-version-history"/);
  assert.match(html, /absolute inset-y-0 right-0/);
  assert.match(html, /xl:static/);
});

test('DOC、API与架构图复用吸顶页头，图表外壳不截断阅读区的滚动祖先', async () => {
  const { DocumentReaderHeader } = await vite.ssrLoadModule('/src/DocumentReaderHeader.tsx');
  const { ArchitectureDocumentHeader, ArchitectureDocumentReader } = await vite.ssrLoadModule('/src/ArchitectureWorkbench.tsx');
  const architecture = { document_code: 'ARCH-A', project_code: 'PROJECT-A', title: '系统架构', summary: '组件边界',
    current_revision: 1, content_kind: 'image', source_content: 'data:image/png;base64,iVBORw0KGgo=',
    notes_markdown: '架构说明', preview_svg: null, updated_at: document.updated_at, can_edit: true, revisions: [] };
  const architectureProps = { ...headerProps, document: architecture, onDownload() {} };
  const headers = [
    ...['doc', 'api'].map(kind => ProjectDocumentHeader({ ...headerProps, document: { ...document, kind } })),
    ArchitectureDocumentHeader(architectureProps),
  ];
  for (const tree of headers) {
    assert.equal(tree.type, DocumentReaderHeader, '共享组件统一页头结构和滚动行为');
    const html = renderToStaticMarkup(tree);
    assert.match(html, /^<header class="sticky top-0 z-10 /);
    assert.match(html, /\bbg-white\s/);
    assert.doesNotMatch(html, /bg-white\/|backdrop-blur/, '正文不能透过吸顶页头显示');
    assert.match(html, /flex max-w-full flex-wrap items-center gap-2/);
  }
  const diagramHeader = renderToStaticMarkup(headers[2]);
  assert.match(diagramHeader, /架构设计<\/span><span>\/<\/span><span[^>]*>diagram<\/span>/);
  for (const embedded of [false, true]) {
    const html = renderToStaticMarkup(createElement(ArchitectureDocumentReader, { document: architecture, embedded, onEdit() {} }));
    const ancestors = html.slice(0, html.indexOf('<header'));
    assert.match(ancestors, /overflow-clip/);
    assert.doesNotMatch(ancestors, /overflow-(?:hidden|auto|scroll)|overflow-[xy]-(?:hidden|auto|scroll)/,
      '页头与实际阅读滚动区之间不能建立另一个滚动容器');
  }
});

test('文档页滚动视口不留顶部空隙，需求与架构目录共享独立滚动侧栏', async () => {
  const { ArchitectureWorkbench } = await vite.ssrLoadModule('/src/ArchitectureWorkbench.tsx');
  const { RequirementsWorkbench } = await vite.ssrLoadModule('/src/RequirementsWorkbench.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  for (const key of ['architecture-documents', 'requirement-documents', 'requirements', 'project-modules', 'features']) {
    client.setQueryData([key, 'PROJECT-A'], []);
  }
  try {
    for (const component of [ArchitectureWorkbench, RequirementsWorkbench]) {
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component, { projectCode: 'PROJECT-A', initialTab: 'documents' })));
      const main = html.match(/<main class="([^"]+)"/)[1];
      assert.match(main, /overflow-y-auto/);
      assert.doesNotMatch(main, /(?:^|\s)(?:\w+:)?p(?:[ty])?-/, '顶部留白应在内容层，避免正文从吸顶栏上方露出');
      assert.match(html, /<section class="[^"]*\bp-\d/, '页面初始留白保留在内部内容层');
      const sidebar = html.match(/<aside[^>]*class="document-library-sidebar"[\s\S]*?<\/aside>/)?.[0];
      assert.ok(sidebar, '两种目录使用相同的桌面吸顶与小屏堆叠规则');
      assert.match(sidebar, /shrink-0 border-b/, '搜索区不随目录条目滚动');
      assert.match(sidebar, /min-h-0 flex-1 overflow-y-auto overscroll-contain/, '长目录在自己的可收缩区域内滚动');
    }
  } finally {
    client.clear();
  }
});

test('项目文档库的页头、索引和正文共享主滚动面，目录独立可达且完整显示长标题', async () => {
  const { ProjectDocumentsWorkbench } = await vite.ssrLoadModule('/src/ProjectDocumentsWorkbench.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const projectCode = 'QA-DOCS';
  const title = '项目文档库中用于区分相似文件的完整长标题';
  const item = { ...document, title, project_code: projectCode, folder_code: null, status: 'active', content: '# 第一章\n\n最后一段正文' };
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'viewer', status: 'active' });
  client.setQueryData(['handoff-library', projectCode, ''], { project_code: projectCode, can_create: false, folders: [], documents: [item] });
  client.setQueryData(['handoff-document', item.document_code], item);
  const render = props => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ProjectDocumentsWorkbench, props)));
  try {
    const html = render({ projectCode });
    const main = html.match(/<main[^>]*>/)[0];
    assert.match(main, /tabindex="0"/i);
    assert.match(main, /overflow-y-auto/);
    assert.doesNotMatch(main, /overflow-hidden/);
    const aside = html.match(/<aside id="project-document-directory"[\s\S]*?<\/aside>/)[0];
    assert.match(aside, /lg:sticky/);
    assert.match(aside, /role="region" aria-label="文档目录"[^>]*lg:overflow-y-auto/);
    assert.match(aside, /aria-current="page" title="项目文档库中用于区分相似文件的完整长标题"/);
    assert.doesNotMatch(aside, /truncate/);
    const pane = html.match(/<section tabindex="-1" aria-label="文档正文"[^>]*>/i)[0];
    assert.doesNotMatch(pane, /overflow-(?:hidden|auto|scroll)|overflow-y-(?:auto|scroll)/);
    assert.match(html, /最后一段正文/);
    assert.match(render({}), /选择项目/);
    assert.doesNotMatch(render({}), /资料检索索引/);
  } finally { client.clear(); }
});

test('标题换行或切换语言后，章节定位偏移跟随实际头部高度且卸载时清理', async (context) => {
  const { trackDocumentReaderHeaderHeight } = await vite.ssrLoadModule('/src/DocumentReaderHeader.tsx');
  const original = globalThis.ResizeObserver;
  const values = new Map();
  let resize;
  let height = 180;
  let disconnected = false;
  const header = { getBoundingClientRect: () => ({ height }), parentElement: { style: {
    setProperty: (name, value) => values.set(name, value), removeProperty: name => values.delete(name),
  } } };
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(target) { assert.equal(target, header); }
    disconnect() { disconnected = true; }
  };
  context.after(() => {
    if (original === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = original;
  });
  const cleanup = trackDocumentReaderHeaderHeight(header);
  assert.equal(values.get('--document-reader-header-height'), '180px');
  height = 260;
  resize();
  assert.equal(values.get('--document-reader-header-height'), '260px');
  cleanup();
  assert.equal(disconnected, true);
  assert.equal(values.size, 0);
});

test('document and diagram readers share a keyboard-operable compact directory on small screens', async () => {
  const { DocumentDirectory } = await vite.ssrLoadModule('/src/DocumentDirectory.tsx');
  const render = count => renderToStaticMarkup(createElement(DocumentDirectory, { label: 'Choose file', count },
    createElement('a', { href: '/documents/ABC' }, 'Read file')));
  const html = render(2);
  const id = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(id && html.includes('id="' + id + '"'));
  assert.match(html, /<button[^>]*aria-expanded="false"[^>]*>[^]*文档目录/);
  assert.match(html, /<aside[^>]*aria-label="Choose file"[^>]*>/);
  assert.match(html, /Read file/);
  assert.doesNotMatch(render(0), /<button/);
  const filtered = renderToStaticMarkup(createElement(DocumentDirectory, {
    label: '选择用例', count: 0, filtered: true, openLabel: '测试用例列表', closeLabel: '返回详情',
  }, 'Empty'));
  assert.match(filtered, /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?测试用例列表/);
  assert.doesNotMatch(filtered, /文档目录/);
});

test('only the current body is requested on entry and writes, history is read on demand', async t => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push([init.method ?? 'GET', path]);
    return Response.json({ ok: true, data: { document_code: 'DOC', project_code: 'P', revisions: [
      { revision: 2, revision_code: 'R2', created_by_user_code: 'U1' },
    ], linked_requirements: [] } });
  });
  await api.getArchitectureDocument('D/1', 'metadata');
  await api.createArchitectureDocument('P', { title: 'T' }, 'metadata');
  await api.reviseArchitectureDocument('D', { base_revision: 1 }, 'metadata');
  await api.getHandoffDocument('D', 'metadata');
  const req = await api.getRequirementDocument('D', 'P', undefined, 'metadata');
  await api.getRequirementDocument('D', 'P', 1, 'metadata');
  assert.deepEqual(calls, [
    ['GET', '/api/architecture-documents/D%2F1?history=metadata'],
    ['POST', '/api/projects/P/architecture-documents?history=metadata'],
    ['PATCH', '/api/architecture-documents/D?history=metadata'],
    ['GET', '/api/handoff-documents/D?history=metadata'],
    ['GET', '/api/requirement-documents/D?project=P&history=metadata'],
    ['GET', '/api/requirement-documents/D?project=P&revision=1'],
  ]);
  assert.equal(req.revisions[0].created_by, 'U1');
  assert.equal(req.revisions[0].content, undefined);
});

test('only an authorized matching single revision may supply content, notes or a source for download', async t => {
  const { readDocumentRevision } = await vite.ssrLoadModule('/src/api.ts');
  const head = { project_code: 'P', document_code: 'D/1', current_revision: 2, revisions, content: 'Do not fall back to current' };
  const old = { ...revisions[1], project_code: 'P', document_code: 'D/1' };
  const calls = [];
  let row;
  t.mock.method(globalThis, 'fetch', async path => {
    calls.push(path);
    return Response.json({ ok: true, data: row });
  });
  for (const source_kind of ['project', 'requirement', 'architecture']) {
    const kind = source_kind === 'architecture' ? 'architecture' : 'library';
    const expected = { ...head, source_kind };
    const valid = kind === 'architecture'
      ? { ...old, source_content: 'flowchart LR\nA-->B', content_kind: 'mermaid', notes_markdown: 'Old notes', preview_svg: null }
      : { ...old, source_kind, content: 'Old body' };
    row = valid;
    assert.deepEqual(await readDocumentRevision(kind, expected, 1), valid);
    assert.equal(calls.at(-1), '/api/' + (kind === 'architecture' ? 'architecture' : 'handoff') + '-documents/D%2F1/revisions/1');
    const wrong = kind === 'architecture' ? [{ source_content: undefined }, { notes_markdown: null }] :
      [{ source_kind: source_kind === 'project' ? 'requirement' : 'project' }, { content: undefined }];
    for (const change of [{ project_code: 'other' }, { document_code: 'other' }, { revision: 2 }, { revision_code: 'wrong' }, ...wrong]) {
      row = { ...valid, ...change };
      await assert.rejects(() => readDocumentRevision(kind, expected, 1), /api_bad_response|revision_mismatch/);
    }
  }
  const count = calls.length;
  for (const invalid of [0, -1, 1.1, NaN, 3]) {
    await assert.rejects(() => readDocumentRevision('library', head, invalid));
  }
  assert.equal(calls.length, count, 'invalid or unlisted versions make no requests');
});

test('the version reader offers a way back while loading or when access was revoked, with no stale body', async () => {
  const { DocumentVersionContent, documentRevisionKey } = await vite.ssrLoadModule('/src/DocumentVersionHistory.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const head = { ...document, project_code: 'P', source_kind: 'project', content: 'Current private text' };
  const props = { kind: 'library', document: head, revision: 1, onReturn() {}, children: value => value.content };
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DocumentVersionContent, props)));
  try {
    assert.match(render(), /返回当前版本/);
    const key = documentRevisionKey('library', head, 1);
    client.setQueryData(key, { ...revisions[1], source_kind: 'project', project_code: 'P', document_code: 'DOC-A', content: 'Old private text' });
    assert.match(render(), /Old private text/);
    await client.fetchQuery({ queryKey: key, staleTime: 0, queryFn: () => Promise.reject(new ApiError('project_document_forbidden', 'denied', 403)) }).catch(() => {});
    const denied = render();
    assert.match(denied, /返回当前版本/);
    assert.match(denied, /权限/);
    assert.doesNotMatch(denied, /Old private text|Current private text/);
    assert.notDeepEqual(key, documentRevisionKey('library', { ...head, project_code: 'B' }, 1));
    assert.notDeepEqual(key, documentRevisionKey('library', { ...head, source_kind: 'requirement' }, 1));
    assert.notDeepEqual(key, documentRevisionKey('architecture', head, 1));
  } finally { client.clear(); }
});

test('选中版本后仅收起盖住正文的浮层，桌面并排版本可继续切换', t => {
  let compact = true;
  const events = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => original ? Object.defineProperty(globalThis, 'window', original) : delete globalThis.window);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    matchMedia: query => ({ matches: query === '(width < 80rem)' && compact }),
  } });
  const tree = ProjectDocumentHistory({ document, viewRevision: null,
    onSelect: value => events.push(value), onClose: () => events.push('closed') });
  const versions = elements(tree).filter(node => node.props['aria-pressed'] !== undefined);
  versions[1].props.onClick();
  compact = false;
  versions[0].props.onClick();
  versions[1].props.onClick();
  assert.deepEqual(events, [1, 'closed', null, 1]);
});

test('manual document and homepage editing send the revision being edited for atomic conflict protection', async () => {
  const [library, overview] = await Promise.all(['ProjectDocumentsWorkbench.tsx', 'ProjectOverviewWorkbench.tsx'].map(file => vite.ssrLoadModule(`/src/${file}`)));
  const document = { current_revision: 3, kind: 'doc', folder_code: 'F', status: 'active' };
  const draft = { title: 'edited', content: 'draft', kind: 'doc', base_revision: 999 };
  assert.equal(library.handoffRevisionInput(document, draft).base_revision, 3);
  assert.equal(overview.homeDocumentRevision(document, draft).base_revision, 3);
});
