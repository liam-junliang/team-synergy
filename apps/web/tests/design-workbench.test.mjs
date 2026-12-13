import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;
let components;
let DraftChanges;
let mergeDraftFields;

before(async () => {
  vite = await createSsrServer();
  components = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  ({ DraftChanges } = await vite.ssrLoadModule('/src/DraftChanges.tsx'));
  ({ mergeDraftFields } = await vite.ssrLoadModule('/src/draftFields.ts'));
});

after(async () => {
  await vite?.close();
});

test('HTML 原型预览注入隔离策略并保留内联交互', async () => {
  const { prototypePreviewDocument } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const rendered = prototypePreviewDocument('<html><head><title>Demo</title></head><body><button onclick="ok()">确认</button></body></html>');
  assert.match(rendered, /Content-Security-Policy/);
  assert.match(rendered, /connect-src 'none'/);
  assert.match(rendered, /form-action 'none'/);
  assert.match(rendered, /onclick="ok\(\)"/);
});

test('图片原型转换为可离线分发的自包含 HTML', async () => {
  const { createImagePrototypeHtml, imagePrototypeFromHtml } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const image = 'data:image/png;base64,aGVsbG8=';
  const html = createImagePrototypeHtml(image, '登录页「默认」状态');
  assert.match(html, /acp-prototype-kind/);
  assert.match(html, /data:image\/png;base64,aGVsbG8=/);
  assert.deepEqual(imagePrototypeFromHtml(html), { dataUrl: image, alt: '登录页「默认」状态' });
});

test('英文设计编辑器本地化控件，同时保留已有名称、HTML 图源及需求标题', async () => {
  const { PrototypeEditorDialog, designUploadError, imagePrototypeFromHtml, createImagePrototypeHtml } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const initial = { title: '客户自定义方案', summary: '中文设计范围', html_content: '<button>用户原始图源</button>', notes_markdown: '# 用户原始说明', status: 'ready', content_kind: 'html', linked_requirements: [], current_revision: 2 };
  try {
    setLocale('en-US', false);
    const html = renderToStaticMarkup(createElement(PrototypeEditorDialog, { mode: 'edit', initial, requirements: [], pending: false, error: null, onClose() {}, onSubmit() {} }));
    assert.match(html, /Design title/);
    assert.match(html, /Interactive HTML/);
    assert.match(html, /Save as new revision/);
    assert.match(html, /Version 3/);
    assert.doesNotMatch(html, /VISUAL PROTOTYPE|REVISION 3/);
    assert.match(html, /客户自定义方案/);
    assert.match(html, /中文设计范围/);
    assert.match(html, /&lt;button&gt;用户原始图源&lt;\/button&gt;/);
    assert.equal(designUploadError('image', { type: 'image/png', size: 5 * 1024 * 1024 }), 'Image must not exceed 4 MiB');
    const source = createImagePrototypeHtml('data:image/png;base64,YQ==', '中文图片说明');
    assert.match(source, /lang="en-US"/);
    assert.equal(imagePrototypeFromHtml(source).alt, '中文图片说明');
  } finally {
    setLocale('zh-CN', false);
  }
});

test('默认原型直接呈现系统界面，业务与代码说明保存在独立 Markdown 中', async () => {
  const { DEFAULT_DESIGN_NOTES, DEFAULT_VISUAL_PROTOTYPE_HTML } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  assert.match(DEFAULT_VISUAL_PROTOTYPE_HTML, /data-screen="tasks"/);
  assert.match(DEFAULT_VISUAL_PROTOTYPE_HTML, /showScreen\('tasks'\)/);
  assert.match(DEFAULT_VISUAL_PROTOTYPE_HTML, /任务看板/);
  assert.match(DEFAULT_VISUAL_PROTOTYPE_HTML, /视觉原型/);
  assert.doesNotMatch(DEFAULT_VISUAL_PROTOTYPE_HTML, /把需求变成/);
  assert.doesNotMatch(DEFAULT_VISUAL_PROTOTYPE_HTML, /用户目标/);
  assert.match(DEFAULT_DESIGN_NOTES, /业务逻辑/);
  assert.match(DEFAULT_DESIGN_NOTES, /数据逻辑/);
  assert.match(DEFAULT_DESIGN_NOTES, /代码实现提示/);
  assert.match(DEFAULT_DESIGN_NOTES, /注意事项/);
});

test('新建交互原型按当前语言生成完整示例，切换语言保留 HTML 草稿和原版本', async t => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const saved = [];
  const props = { mode: 'create', initial: undefined, onSubmit: input => saved.push(input.html_content) };
  const draft = '<main>我的草稿</main>';
  try {
    await setLocale('en-US', false);
    editScenario(t, props, [
      ({ submit, elements }) => {
        submit();
        change(elements.find(node => node.type === 'textarea' && node.props.required), draft);
        setLocale('zh-CN', false);
      },
      ({ submit }) => submit(),
    ]);
  } finally { await setLocale('zh-CN', false); }
  editScenario(t, props, [({ submit }) => submit()]);
  const [english, edited, chinese] = saved;
  assert.match(english, /<html lang="en-US">/);
  for (const text of ['Visual prototype', 'Requirements', 'Design', 'Plan', 'Task board', 'Defects', 'New task']) {
    assert.ok(english.includes(text), text);
  }
  assert.doesNotMatch(english, /\p{Script=Han}/u);
  assert.equal(edited, draft);
  assert.equal(chinese, components.DEFAULT_VISUAL_PROTOTYPE_HTML);
  const original = { html_content: english, content_kind: 'html', current_revision: 2, linked_requirements: [] };
  assert.equal(components.designNotesRevision(original, '更新说明').html_content, english);
});

test('默认原型五个视图可键盘录入、本地保留和取消，窄屏看板可单列呈现', async () => {
  const { runInNewContext } = await import('node:vm');
  const html = components.prototypePreviewDocument(components.DEFAULT_VISUAL_PROTOTYPE_HTML);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /\.board\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.doesNotMatch(html, /已打开创建面板|\.innerHTML|<form\b|\bfetch\(/);
  const element = () => ({
    value: '', dataset: {}, children: [], focus() {}, setAttribute(key, value) { this[key] = value; },
    click() { if (!this.disabled) this.onclick(); }, prepend(item) { this.children.unshift(item); },
  });
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const nav = [...html.matchAll(/data-screen="([^"]+)"/g)].map(([, screen]) => {
    const items = element(), count = element();
    nodes['screen-' + screen].querySelector = selector => selector === '.items' ? items : count;
    return { ...element(), dataset: { screen }, items };
  });
  assert.deepEqual(nav.map(button => button.dataset.screen), ['requirements', 'design', 'plan', 'tasks', 'defects']);
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: id => nodes[id], querySelectorAll: () => nav, createElement: element },
  }, { timeout: 1000 });
  assert.equal(nodes['screen-tasks'].hidden, false);
  const title = nodes['entry-title'];
  for (const button of nav) {
    button.onclick();
    assert.equal(nodes['screen-' + button.dataset.screen].hidden, false);
    nodes['primary-action'].onclick();
    assert.equal(nodes.composer.hidden, false);
    nodes.composer.onkeydown({ key: 'Escape', target: title });
    assert.equal(nodes.composer.hidden, true);
    nodes['primary-action'].onclick();
    nodes['cancel-entry'].onclick();
    assert.equal(button.items.children.length, 0);
    nodes['primary-action'].onclick();
    title.value = '  ';
    title.oninput();
    assert.equal(nodes['add-entry'].disabled, true);
    title.value = '<b>只作为文字</b>';
    title.oninput();
    nodes.composer.onkeydown({ key: 'Enter', target: title, isComposing: true });
    assert.equal(nodes.composer.hidden, false);
    let prevented = false;
    nodes.composer.onkeydown({ key: 'Enter', target: title, preventDefault() { prevented = true; } });
    // The same key would otherwise activate the newly focused New task button.
    if (!prevented) nodes['primary-action'].click();
    assert.equal(nodes.composer.hidden, true);
    assert.equal(button.items.children[0].textContent, '<b>只作为文字</b>');
  }
  nav[3].onclick();
  assert.equal(nav[3].items.children.length, 1);
});

test('开发代理转发 /api 请求并剥离前缀，项目页面路径不会命中 API 代理', () => {
  const proxies = vite.config.server.proxy;
  const proxyFor = (path) => Object.entries(proxies).find(([key]) => key.startsWith('^') ? new RegExp(key).test(path) : path.startsWith(key))?.[1];
  const apiProxy = proxyFor('/api/projects/PROJECT-A');
  assert.ok(apiProxy);
  assert.equal(apiProxy.rewrite('/api/projects/PROJECT-A'), '/projects/PROJECT-A');
  assert.equal(proxyFor('/api/design-prototypes/PROTO-A/file?revision=3').rewrite('/api/design-prototypes/PROTO-A/file?revision=3'), '/design-prototypes/PROTO-A/file?revision=3');
  assert.equal(proxyFor('/projects/PROJECT-A'), undefined);
  assert.equal(proxyFor('/design-prototypes/PROTO-A'), undefined);
  assert.equal(proxyFor('/apiary'), undefined);
});

test('设计工作台展示设计方案、交互预览、关联元数据与版本记录', async () => {
  const { DesignWorkbench } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const queryClient = new QueryClient();
  const requirement = { code: 'REQ-DESIGN', title: '需求完成后可产出 HTML 原型', status: 'confirmed' };
  const summary = {
    code: 'PROTO-DESIGN',
    project_code: 'PROJECT-A',
    title: '需求到开发体验原型',
    summary: '验证核心路径。',
    status: 'ready',
    current_revision: 2,
    owner_principal_code: 'USER-A',
    linked_requirements: [{
      requirement_code: requirement.code,
      title: requirement.title,
      status: 'confirmed',
      feature_code: 'FEATURE-A',
      feature_name: '设计工作台',
    }],
    updated_at: '2026-08-18T08:00:00.000Z',
  };
  const detail = {
    ...summary,
    html_content: '<!doctype html><html><body><button>开始</button></body></html>',
    notes_markdown: '# 业务逻辑\n\n- 点击开始后进入工作台。',
    change_summary: '补齐主流程',
    can_edit: true,
    revisions: [
      { code: 'REV-2', revision: 2, change_summary: '补齐主流程', has_notes: true, created_by: 'USER-A', created_at: '2026-08-18T08:00:00.000Z' },
      { code: 'REV-1', revision: 1, change_summary: '初始原型', has_notes: false, created_by: 'USER-A', created_at: '2026-08-17T08:00:00.000Z' },
    ],
  };
  queryClient.setQueryData(['project', 'PROJECT-A'], { code: 'PROJECT-A', role: 'owner', status: 'active' });
  queryClient.setQueryData(['design-prototypes', 'PROJECT-A'], [summary]);
  queryClient.setQueryData(['design-prototype', 'PROTO-DESIGN'], detail);
  queryClient.setQueryData(['requirements', 'PROJECT-A'], [requirement]);

  const markup = renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(DesignWorkbench, { projectCode: 'PROJECT-A' }),
  ));

  assert.match(markup, /设计方案/);
  assert.match(markup, /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?设计方案/);
  assert.match(markup, /<aside[^>]*aria-label="设计方案"[^>]*class="document-library-sidebar"/);
  assert.doesNotMatch(markup, /文档目录/);
  assert.match(markup, /交互预览/);
  assert.match(markup, /第 2 版/);
  assert.match(markup, /第 1 版/);
  assert.doesNotMatch(markup, /Interactive preview|Revision \d+|>r2</);
  assert.match(markup, /aria-current="true"/);
  assert.match(markup, /href="\/projects\/PROJECT-A\/requirements\?tab=checklist&amp;requirement=REQ-DESIGN&amp;from_design=PROTO-DESIGN"/);
  assert.ok(markup.indexOf('编辑并创建新版本') < markup.indexOf('<iframe'));
  assert.match(markup, /配套说明/);
  assert.match(markup, /关联需求/);
  assert.match(markup, /版本记录/);
  assert.match(markup, /HTML、图片、URL 链接和特殊文件/);
  assert.match(markup, /需求完成后可产出 HTML 原型/);
  assert.match(markup, /sandbox="allow-scripts"/);
  assert.match(markup, /Content-Security-Policy/);
  assert.match(markup, /编辑并创建新版本/);
  assert.match(markup, /适应画布/);
  assert.match(markup, /自定义尺寸/);
  assert.match(markup, /aria-label="预览宽高"/);
  queryClient.setQueryData(['project', 'PROJECT-A'], { code: 'PROJECT-A', role: 'viewer', status: 'active' });
  const viewer = renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, createElement(DesignWorkbench, { projectCode: 'PROJECT-A' })));
  assert.doesNotMatch(viewer, /编辑并创建新版本|>添加设计资料</);
  assert.match(viewer, /交互预览/);
  const renderTarget = prototypeCode => renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient },
    createElement(DesignWorkbench, { projectCode: 'PROJECT-A', prototypeCode })));
  const first = { ...detail, code: 'FIRST', title: 'Other design', html_content: '<b>Wrong preview</b>' };
  queryClient.setQueryData(['design-prototypes', 'PROJECT-A'], [first, summary]);
  queryClient.setQueryData(['design-prototype', 'FIRST'], first);
  const linked = renderTarget(summary.code);
  assert.match(linked, /sandbox="allow-scripts"/);
  assert.doesNotMatch(linked, /Wrong preview/);
  for (const code of [null, 'NOT-FOUND', 'OTHER-PROJECT']) {
    const missing = renderTarget(code);
    assert.match(missing, /role="alert"/);
    assert.match(missing, /href="\/projects\/PROJECT-A\/design"/);
    assert.doesNotMatch(missing, /<iframe|编辑并创建新版本|Wrong preview/);
  }
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    setLocale('en-US', false);
    const english = renderTarget(summary.code);
    assert.match(english, /Interactive preview/);
    assert.match(english, /Version 2/);
    assert.match(english, />Initial prototype</);
    assert.match(english, />Linked requirements</);
    assert.doesNotMatch(english, /初始原型/);
    assert.match(english, />2 assets</);
    assert.match(english, />1 linked requirement</);
    assert.match(english, />1 requirement</);
    queryClient.setQueryData(['design-prototypes', 'PROJECT-A'], [summary]);
    assert.match(renderTarget(summary.code), />1 asset</);
    assert.doesNotMatch(english, /1 (?:linked )?requirements/);
    assert.doesNotMatch(english, /第 2 版|交互预览/);
  } finally { setLocale('zh-CN', false); }
  queryClient.setQueryData(['design-prototypes', 'PROJECT-A'], []);
  const emptyViewer = renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, createElement(DesignWorkbench, { projectCode: 'PROJECT-A' })));
  assert.doesNotMatch(emptyViewer, /<button[^>]*>添加设计资料<\/button>/);
  assert.doesNotMatch(emptyViewer, /添加第一份设计资料/);
  assert.match(emptyViewer, /暂无设计资料/);
  assert.match(renderTarget('GONE'), /role="alert"/);
  queryClient.clear();
});

test('配套说明使用浅色协作文档编辑器', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/DesignWorkbench.tsx', import.meta.url)), 'utf8');
  const notesPanel = source.slice(source.indexOf('function DesignNotesPanel'), source.indexOf('function EmptyDesignState'));
  assert.match(notesPanel, /bg-white/);
  assert.match(notesPanel, /font-sans text-sm leading-6/);
  assert.doesNotMatch(notesPanel, /bg-slate-950/);
});

test('URL 校验仅接受不含登录凭据的 HTTP(S)，保留定位参数', async () => {
  const { designExternalUrl } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  assert.equal(designExternalUrl(' https://example.com/design?node=42#screen '), 'https://example.com/design?node=42#screen');
  assert.equal(designExternalUrl('http://localhost:3000/prototype'), 'http://localhost:3000/prototype');
  for (const value of ['javascript:alert(1)', 'data:text/html,<script></script>', 'file:///tmp/design.html', '//example.com', 'https://user:secret@example.com', 'not a url']) {
    assert.equal(designExternalUrl(value), null, value);
  }
});

test('文件上传允许任意格式并限制 20 MiB，图片和 HTML 保持单独上限', async () => {
  const { designUploadError } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  assert.equal(designUploadError('file', { type: '', size: 20 * 1024 * 1024 }), null);
  assert.equal(designUploadError('file', { type: 'application/octet-stream', size: 0 }), null);
  assert.match(designUploadError('file', { type: '', size: 20 * 1024 * 1024 + 1 }), /20 MiB/);
  assert.match(designUploadError('image', { type: 'image/svg+xml', size: 20 }), /PNG/);
  assert.match(designUploadError('image', { type: 'image/png', size: 4 * 1024 * 1024 + 1 }), /4 MiB/);
  assert.match(designUploadError('html', { type: 'text/html', size: 6 * 1024 * 1024 + 1 }), /6 MiB/);
});

const fileDetail = {
  project_code: 'PROJECT-A',
  code: 'PROTO-FILE', title: '设计源文件', summary: '交付源文件', status: 'ready', current_revision: 2,
  content_kind: 'file', html_content: '', external_url: null, file_name: '界面源文件.fig',
  file_mime_type: 'application/octet-stream', file_size: 2048, file_sha256: 'abc',
  download_path: 'https://untrusted.example/never-use-this-path',
  notes_markdown: '# 使用说明', linked_requirements: [{ requirement_code: 'REQ-A' }],
  revisions: [], can_edit: true,
};

test('说明修订保留原文件和 URL，不重新上传文件；旧图片仍按图片编辑', async () => {
  const { designNotesRevision, designContentKind, createImagePrototypeHtml } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const input = designNotesRevision(fileDetail, '# 新说明');
  assert.equal(input.base_revision, 2);
  assert.equal(input.content_kind, 'file');
  assert.equal(input.file_name, '界面源文件.fig');
  assert.equal(input.file_mime_type, 'application/octet-stream');
  assert.equal(input.html_content, '');
  assert.equal(input.notes_markdown, '# 新说明');
  assert.deepEqual(input.requirement_codes, ['REQ-A']);
  assert.equal(Object.hasOwn(input, 'file_content_base64'), false);
  const urlInput = designNotesRevision({ ...fileDetail, content_kind: 'url', external_url: 'https://example.com/#42' }, '链接说明');
  assert.equal(urlInput.content_kind, 'url');
  assert.equal(urlInput.external_url, 'https://example.com/#42');
  assert.equal(Object.hasOwn(urlInput, 'file_name'), false);
  const html = createImagePrototypeHtml('data:image/png;base64,aGVsbG8=', '图片');
  assert.equal(designContentKind({ html_content: html }), 'image');
  assert.equal(designContentKind({ html_content: html, content_kind: 'html' }), 'image');
});

const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const change = (field, value) => field.props.onChange({ target: { value } });
const requirements = ['REQ-A', 'REQ-B', 'REQ-C'].map(code => ({ code, title: code }));
const links = (...codes) => codes.map(requirement_code => ({ requirement_code }));
const prototype = { ...fileDetail, linked_requirements: links('REQ-A', 'REQ-B') };
const projectKey = ['project', prototype.project_code];
const detailKey = ['design-prototype', prototype.code];
const listKey = ['design-prototypes', prototype.project_code];

function renderScenario(t, draw, steps, Boundary) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, retryOnMount: false } } });
  t.after(() => client.clear());
  client.setQueryData(projectKey, { code: prototype.project_code, role: 'owner', status: 'active' });
  client.setQueryData(listKey, [prototype]);
  client.setQueryData(detailKey, prototype);
  client.setQueryData(['requirements', prototype.project_code], requirements);
  let index = 0;
  function Probe() {
    const [, render] = useState(0);
    const tree = draw(client);
    const elements = nodes(tree);
    const find = type => elements.find(node => node.type === type)?.props;
    const step = steps[index++];
    step?.({
      client, tree, elements, dialog: find(components.PrototypeEditorDialog), merge: find(DraftChanges),
      notes: elements.find(node => node.type?.name === 'DesignNotesPanel')?.props,
      button: label => elements.find(node => (node.type === 'button' && node.props.children === label) || node.props.label === label && node.props.onClick)?.props,
      field: label => elements.find(node => node.props.label === label)?.props.children,
      submit: () => find('form').onSubmit({ preventDefault() {} }),
    });
    if (index < steps.length) render(index);
    return tree;
  }
  const form = createElement(Probe);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, Boundary ? createElement(Boundary, { retry() {} }, form) : form));
  assert.ok(index >= steps.length);
  return html;
}

function editScenario(t, props, steps, Boundary) {
  return renderScenario(t, () => components.PrototypeEditorDialog({
    mode: 'edit', initial: prototype, pending: false, requirements, error: null,
    onClose() {}, onSubmit() {}, ...props,
  }), steps, Boundary);
}

const workbench = () => components.DesignWorkbench({ projectCode: prototype.project_code });

test('后台更新不会把旧文件与新数据拼在一起，需求顺序和原型内容分组核对，合并后手动保存', t => {
  const saved = [];
  const props = { onSubmit: input => saved.push(input) };
  editScenario(t, props, [
    ({ button, field, elements }) => {
      change(field('本次变更说明'), '本地说明');
      change(field('设计方案名称'), '我修改的名称');
      button('URL 链接').onClick();
      elements.filter(node => node.props.type === 'checkbox')[2].props.onChange();
    },
    ({ field }) => {
      change(field('网页 URL'), 'https://example.com/mine');
      props.latest = { ...prototype, current_revision: 3, file_sha256: 'def', linked_requirements: links('REQ-B', 'REQ-A'), notes_markdown: '新版文档' };
    },
    ({ submit, button, merge }) => {
      assert.equal(button('保存为新版本').disabled, true);
      submit();
      assert.deepEqual(saved, []);
      assert.equal(merge.revision, 3);
      const comparison = mergeDraftFields(merge.base, merge.draft, merge.latest);
      assert.deepEqual(comparison.conflicts.sort(), ['content', 'requirement_codes']);
      assert.equal(comparison.draft, null);
      assert.match(merge.format('content', merge.latest.content), /界面源文件\.fig.*def/);
      assert.match(merge.format('content', merge.draft.content), /https:\/\/example.com\/mine/);
      merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest, { content: 'mine', requirement_codes: 'latest' }).draft);
    },
    ({ submit, merge, field }) => {
      assert.equal(merge, undefined);
      assert.equal(field('本次变更说明').props.value, '本地说明');
      assert.deepEqual(saved, []);
      submit();
    },
  ]);
  assert.deepEqual(saved, [{
    title: '我修改的名称', summary: prototype.summary, status: 'ready', content_kind: 'url',
    external_url: 'https://example.com/mine', html_content: '', requirement_codes: ['REQ-B', 'REQ-A'],
    base_revision: 3, notes_markdown: '新版文档', change_summary: '本地说明',
  }]);
});

test('新旧文件同名同大小也按哈希核对，选择新文件不重传字节，切换链接后不能借用旧文件', t => {
  const saved = [];
  const props = { onSubmit: input => saved.push(input) };
  editScenario(t, props, [
    ({ field }) => {
      change(field('本次变更说明'), '调整状态');
      props.latest = { ...prototype, current_revision: 3, file_sha256: 'def' };
    },
    ({ merge }) => {
      const result = mergeDraftFields(merge.base, merge.draft, merge.latest);
      assert.deepEqual(result.changed, ['content']);
      assert.deepEqual(result.conflicts, []);
      merge.onMerge(result.draft);
    },
    ({ submit }) => {
      submit();
      props.latest = { ...prototype, current_revision: 4, content_kind: 'url', external_url: 'https://example.com/new' };
    },
    ({ merge }) => merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest).draft),
    ({ button, field }) => {
      assert.equal(field('网页 URL').props.value, 'https://example.com/new');
      button('特殊文件').onClick();
    },
    ({ submit, button }) => {
      assert.equal(button('保存为新版本').disabled, true);
      submit();
    },
  ]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].file_name, prototype.file_name);
  assert.equal(saved[0].base_revision, 3);
  assert.equal(Object.hasOwn(saved[0], 'file_content_base64'), false);
});

test('编辑页保护草稿，保存或暂停同步时禁止重复提交，新增资料不带版本', async t => {
  const { ProjectSyncBoundary } = await vite.ssrLoadModule('/src/taskRefresh.tsx');
  const previous = globalThis.window;
  let prompts = 0;
  globalThis.window = { confirm() { prompts++; return false; } };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const saved = [];
  let closed = 0;
  const props = { mode: 'create', initial: undefined, onClose() { closed++; }, onSubmit: input => saved.push(input) };
  editScenario(t, props, [
    ({ tree, field }) => {
      tree.props.onDismiss();
      assert.equal(closed, 1);
      change(field('设计方案名称'), '我的新原型');
    },
    ({ tree, button, submit }) => {
      tree.props.onDismiss();
      button('关闭').onClick();
      button('取消').onClick();
      assert.equal(prompts, 3);
      assert.equal(closed, 1);
      submit();
      props.pending = true;
    },
    ({ tree, submit }) => {
      assert.equal(tree.props.dismissDisabled, true);
      tree.props.onDismiss();
      submit();
    },
  ]);
  props.pending = false;
  const html = editScenario(t, props, [({ submit }) => submit()], ProjectSyncBoundary);
  assert.match(html, /role="dialog"[\s\S]*重新同步[\s\S]*<fieldset[^>]*disabled/);
  assert.equal(closed, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].title, '我的新原型');
  assert.equal(Object.hasOwn(saved[0], 'base_revision'), false);
});

test('配套说明从编辑时的版本开始，切换须确认，合并保留输入和最新原型及需求，再手动保存', async t => {
  const calls = [];
  const previous = globalThis.window;
  globalThis.window = { confirm: () => false };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const updated = { ...prototype, current_revision: 3, content_kind: 'url', external_url: 'https://example.com/new', notes_markdown: '对方的设计说明', linked_requirements: links('REQ-C') };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return Response.json({ ok: true, data: { ...updated, current_revision: 4 } });
  });
  renderScenario(t, workbench, [
    ({ button }) => button('配套说明').onClick(),
    ({ notes }) => notes.onEdit(),
    ({ notes }) => notes.onChange('我的设计说明'),
    ({ notes, button, client }) => {
      notes.onCancel();
      button('设计资料').onClick();
      button('编辑并创建新版本').onClick();
      client.setQueryData(detailKey, updated);
    },
    ({ notes, merge, dialog }) => {
      assert.equal(dialog, undefined);
      assert.equal(notes.notes, '我的设计说明');
      notes.onSave();
      assert.equal(merge.revision, 3);
      assert.deepEqual(mergeDraftFields(merge.base, merge.draft, merge.latest).conflicts, ['notes_markdown']);
      merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest, { notes_markdown: 'mine' }).draft);
    },
    ({ notes, merge }) => {
      assert.equal(merge, undefined);
      assert.equal(notes.notes, '我的设计说明');
      notes.onSave();
    },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['/api/design-prototypes/PROTO-FILE', components.designNotesRevision(updated, '我的设计说明')]]);
});

test('详情断网时原型草稿可重试，权限降级、对象错配或拒绝读取后不恢复编辑器', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  for (const cause of ['offline', 'denied', 'viewer', 'readonly', 'project', 'different', 'removed']) {
    const html = renderScenario(t, workbench, [
      ({ button }) => button('编辑并创建新版本').onClick(),
      ({ dialog, client }) => {
        assert.equal(dialog.initial.current_revision, 2);
        if (cause === 'removed') client.setQueryData(listKey, []);
        else if (cause === 'different') client.setQueryData(detailKey, { ...prototype, code: 'OTHER' });
        else if (cause === 'project') client.setQueryData(detailKey, { ...prototype, project_code: 'OTHER' });
        else if (cause === 'readonly') client.setQueryData(detailKey, { ...prototype, can_edit: false });
        else if (cause === 'viewer') client.setQueryData(projectKey, { code: prototype.project_code, role: 'viewer', status: 'active' });
        else client.getQueryCache().find({ queryKey: detailKey }).setState({
          status: 'error', error: cause === 'offline' ? new TypeError('Offline') : new ApiError('project_forbidden', 'Denied', 403),
        });
      },
      ({ client, dialog, tree }) => {
        if (cause === 'offline') {
          assert.equal(typeof tree.props.retry, 'function');
          assert.equal(dialog.initial.current_revision, 2);
        } else {
          assert.equal(dialog, undefined, cause);
          client.setQueryData(projectKey, { code: prototype.project_code, role: 'owner', status: 'active' });
          client.setQueryData(listKey, [prototype]);
          client.setQueryData(detailKey, prototype);
        }
      },
      ({ dialog }) => assert.equal(Boolean(dialog), cause === 'offline', cause),
    ]);
    if (cause === 'offline') assert.match(html, /role="dialog"[\s\S]*重新同步[\s\S]*<fieldset[^>]*disabled/);
    else assert.doesNotMatch(html, /role="dialog"/);
  }
});

test('409 自动刷新详情和目录，合并前拒绝从旧版本重试', async t => {
  const { ApiError } = await vite.ssrLoadModule('/src/apiError.ts');
  const error = new ApiError('design_prototype_revision_conflict', 'Conflict', 409);
  const saves = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    saves.push(JSON.parse(init.body));
    return Response.json({ ok: false, error: { code: error.code, message: 'Conflict' } }, { status: 409 });
  });
  let cache;
  renderScenario(t, workbench, [
    ({ button }) => button('编辑并创建新版本').onClick(),
    ({ client, dialog }) => {
      cache = client;
      dialog.onSubmit(components.designNotesRevision(prototype, '我的说明'));
    },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saves.length, 1);
  assert.equal(saves[0].base_revision, 2);
  for (const key of [listKey, detailKey]) assert.equal(cache.getQueryState(key).isInvalidated, true);
  let retried = 0;
  const html = editScenario(t, { error, onSubmit() { assert.fail('不能自动提交已过期的修改'); }, onRetry() { retried++; } }, [
    ({ field }) => change(field('本次变更说明'), '修改设计资料'),
    ({ button, submit, elements }) => {
      assert.equal(button('保存为新版本').disabled, true);
      const warning = elements.find(node => node.props.error === error);
      const retry = nodes(warning.type(warning.props)).find(node => node.type === 'button' && node.props.children === '重新同步');
      retry.props.onClick();
      submit();
    },
  ]);
  assert.match(html, /role="alert"[\s\S]*重新同步/);
  assert.equal(retried, 1);
});

test('本地上传和服务端替换二选一，保留上传时带原字节，采用最新版时丢弃旧字节', async t => {
  const previous = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = 'data:' + file.type + ';base64,QUJD';
      this.onload();
    }
  };
  t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
  const upload = await components.readPrototypeFile('file', new File(['ABC'], '我的源文件.fig', { type: 'application/figma' }));
  const latest = { ...prototype, current_revision: 3, file_name: '新版.fig', file_sha256: 'def' };
  for (const keep of ['mine', 'latest']) {
    const saves = [];
    const props = { onSubmit: value => saves.push(value) };
    editScenario(t, props, [
      ({ field }) => {
        change(field('本次变更说明'), '处理文件冲突');
        props.latest = latest;
      },
      ({ merge }) => {
        const draft = { ...merge.draft, content: upload };
        assert.doesNotMatch(merge.format('content', upload), /QUJD/);
        assert.deepEqual(mergeDraftFields(merge.base, draft, merge.latest).conflicts, ['content']);
        merge.onMerge(mergeDraftFields(merge.base, draft, merge.latest, { content: keep }).draft);
      },
      ({ submit }) => submit(),
    ]);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].base_revision, 3);
    assert.equal(saves[0].file_name, keep === 'mine' ? '我的源文件.fig' : '新版.fig');
    assert.equal(saves[0].file_mime_type, keep === 'mine' ? 'application/figma' : prototype.file_mime_type);
    assert.equal(saves[0].file_content_base64, keep === 'mine' ? 'QUJD' : undefined);
  }
  const html = await components.readPrototypeFile('html', new File(['<h1>模板</h1>'], '模板.html'));
  assert.equal(html.html, '<h1>模板</h1>');
  const image = await components.readPrototypeFile('image', new File(['ABC'], '界面.png', { type: 'image/png' }));
  assert.equal(components.imagePrototypeFromHtml(image.html).alt, '界面');
});

test('图片保留原始 HTML，更新图片说明不丢图片，图片编码不在合并面板展开', t => {
  const dataUrl = 'data:image/png;base64,' + 'YQAA'.repeat(1000);
  const html = components.createImagePrototypeHtml(dataUrl, '原说明').replace('<body>', '<body class="original">');
  const initial = { ...prototype, content_kind: 'html', html_content: html };
  const props = { initial, onSubmit: value => saves.push(value) };
  const saves = [];
  editScenario(t, props, [
    ({ field }) => change(field('本次变更说明'), '修改图片'),
    ({ field, submit }) => {
      submit();
      change(field('图片说明'), '我的说明');
      props.latest = { ...initial, current_revision: 3, html_content: components.createImagePrototypeHtml(dataUrl, '新版图片说明') };
    },
    ({ merge }) => {
      assert.doesNotMatch(merge.format('content', merge.latest.content), /YQAA|base64/);
      assert.deepEqual(mergeDraftFields(merge.base, merge.draft, merge.latest).conflicts, ['content']);
      merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest, { content: 'mine' }).draft);
    },
    ({ submit }) => submit(),
  ]);
  assert.equal(saves.length, 2);
  assert.equal(saves[0].base_revision, 2);
  assert.equal(saves[0].html_content, html);
  assert.equal(saves[1].base_revision, 3);
  assert.equal(saves[1].content_kind, 'image');
  assert.deepEqual(components.imagePrototypeFromHtml(saves[1].html_content), { dataUrl, alt: '我的说明' });
  assert.equal(Object.hasOwn(saves[1], 'file_name'), false);
});

test('新建设计后立即定位已保存的版本，等待目录刷新时不会误报链接失效或复制正文', async t => {
  let cache;
  const created = { ...prototype, code: 'NEW-DESIGN', content_kind: 'html', html_content: '<main>新原型</main>', current_revision: 1 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: created }));
  renderScenario(t, workbench, [
    ({ button }) => button('添加设计资料').onClick(),
    ({ client, dialog }) => {
      cache = client;
      dialog.onSubmit({ title: created.title, content_kind: 'html', html_content: created.html_content });
    },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.getQueryData(['design-prototype', created.code]).html_content, created.html_content);
  const list = cache.getQueryData(listKey);
  assert.deepEqual(list.map(item => item.code), [created.code, prototype.code]);
  for (const field of ['html_content', 'notes_markdown', 'revisions']) assert.equal(field in list[0], false);
  assert.equal(cache.getQueryState(listKey).isInvalidated, true);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: cache },
    createElement(components.DesignWorkbench, { projectCode: created.project_code, prototypeCode: created.code })));
  assert.match(html, /新原型/);
  assert.doesNotMatch(html, /找不到这份设计资料/);
});

test('后台更新列表排序，已打开的原型不切换，只有同项目同编码的新版本可合入', t => {
  const updated = { ...prototype, current_revision: 3, title: '对方的标题' };
  renderScenario(t, workbench, [
    ({ button }) => button('编辑并创建新版本').onClick(),
    ({ client }) => {
      client.setQueryData(listKey, [{ ...prototype, code: 'OTHER' }, updated]);
      client.setQueryData(detailKey, updated);
    },
    ({ dialog }) => {
      assert.equal(dialog.initial.current_revision, 2);
      assert.equal(dialog.latest.current_revision, 3);
      assert.equal(dialog.latest.code, prototype.code);
    },
  ]);
  for (const change of [{ project_code: 'OTHER' }, { code: 'OTHER' }, { can_edit: false }]) {
    assert.equal(editScenario(t, { latest: { ...updated, ...change } }, [() => {}]), '');
  }
});

test('目录先到新版时保留草稿并暂停写入，详情追上后交给合并面板', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return Response.json({ ok: true, data: prototype }); });
  const updated = { ...prototype, current_revision: 3, title: '另一成员的标题' };
  const html = renderScenario(t, workbench, [
    ({ button }) => button('编辑并创建新版本').onClick(),
    ({ client }) => client.setQueryData(listKey, [updated]),
    ({ dialog, tree, client }) => {
      assert.equal(dialog.initial.current_revision, 2);
      assert.equal(typeof tree.props.retry, 'function');
      dialog.onSubmit(components.designNotesRevision(prototype, '旧内容'));
      client.setQueryData(detailKey, updated);
    },
    ({ tree, dialog }) => {
      assert.equal(tree.props.retry, undefined);
      assert.equal(dialog.initial.current_revision, 2);
      assert.equal(dialog.latest.current_revision, 3);
    },
  ]);
  assert.match(html, /已更新至第 3 版/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test('只改说明遭遇暂时离线时仍保留输入，合并后可继续编辑，权限收回后不再恢复', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return Response.json({ ok: true, data: prototype }); });
  const updated = { ...prototype, current_revision: 3, file_name: '更新的设计.fig', file_sha256: 'xyz' };
  const html = renderScenario(t, workbench, [
    ({ button }) => button('配套说明').onClick(),
    ({ notes }) => notes.onEdit(),
    ({ notes, client }) => {
      notes.onChange('保留这段修改');
      client.getQueryCache().find({ queryKey: detailKey }).setState({ status: 'error', error: new TypeError('Offline') });
    },
    ({ notes, client, tree }) => {
      assert.equal(typeof tree.props.retry, 'function');
      assert.equal(notes.notes, '保留这段修改');
      assert.equal(notes.blocked, true);
      notes.onSave();
      client.setQueryData(detailKey, updated);
    },
    ({ merge }) => merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest).draft),
    ({ notes, client }) => {
      assert.equal(notes.notes, '保留这段修改');
      assert.equal(notes.blocked, false);
      client.setQueryData(detailKey, { ...updated, can_edit: false });
    },
    ({ notes, client }) => {
      assert.equal(notes.notes, undefined);
      assert.equal(notes.onEdit, undefined);
      client.setQueryData(detailKey, updated);
    },
    ({ notes }) => assert.equal(notes.notes, undefined),
  ]);
  assert.doesNotMatch(html, /保留这段修改/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test('后台只改其他字段时，空白说明仍保留默认模板，团队已填写说明则直接采用', t => {
  renderScenario(t, workbench, [
    ({ client, button }) => {
      client.setQueryData(detailKey, { ...prototype, notes_markdown: '' });
      button('配套说明').onClick();
    },
    ({ notes }) => notes.onEdit(),
    ({ notes, client }) => {
      assert.equal(notes.notes, components.DEFAULT_DESIGN_NOTES);
      client.setQueryData(detailKey, { ...prototype, current_revision: 3, notes_markdown: '', title: '改名' });
    },
    ({ merge }) => merge.onMerge(mergeDraftFields(merge.base, merge.draft, merge.latest).draft),
    ({ notes, client }) => {
      assert.equal(notes.notes, components.DEFAULT_DESIGN_NOTES);
      client.setQueryData(detailKey, { ...prototype, current_revision: 4, notes_markdown: '团队说明' });
    },
    ({ merge }) => {
      const comparison = mergeDraftFields(merge.base, merge.draft, merge.latest);
      assert.deepEqual(comparison.conflicts, []);
      merge.onMerge(comparison.draft);
    },
    ({ notes }) => assert.equal(notes.notes, '团队说明'),
  ]);
});

test('保存入口拒绝遗漏基线或显式使用旧版的请求', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return Response.json({ ok: true, data: prototype }); });
  renderScenario(t, workbench, [
    ({ button }) => button('编辑并创建新版本').onClick(),
    ({ dialog }) => dialog.onSubmit({ ...components.designNotesRevision(prototype, '修改'), base_revision: undefined }),
    ({ client }) => client.setQueryData(detailKey, { ...prototype, current_revision: 3 }),
    ({ dialog }) => dialog.onSubmit(components.designNotesRevision(prototype, '修改')),
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('链接默认仅展示原站入口，特殊文件仅展示元数据和下载入口', async () => {
  const { DesignContentPreview } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const urlMarkup = renderToStaticMarkup(createElement(DesignContentPreview, {
    detail: { ...fileDetail, content_kind: 'url', external_url: 'https://example.com/design?node=42' }, height: 600,
  }));
  assert.match(urlMarkup, /href="https:\/\/example.com\/design\?node=42"/);
  assert.match(urlMarkup, /rel="noopener noreferrer"/);
  assert.match(urlMarkup, /尝试网页预览/);
  assert.doesNotMatch(urlMarkup, /<iframe/);
  const fileMarkup = renderToStaticMarkup(createElement(DesignContentPreview, { detail: fileDetail, height: 600 }));
  assert.match(fileMarkup, /界面源文件.fig/);
  assert.match(fileMarkup, /2.0 KiB/);
  assert.match(fileMarkup, /下载文件/);
  assert.doesNotMatch(fileMarkup, /<iframe|untrusted.example/);
});

test('编辑既有文件提供四种资料类型并明确保留当前文件', async () => {
  const { PrototypeEditorDialog } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  const markup = renderToStaticMarkup(createElement(PrototypeEditorDialog, {
    mode: 'edit', initial: fileDetail, requirements: [], pending: false, error: null, onClose() {}, onSubmit() {},
  }));
  for (const label of ['交互 HTML', '界面图片', 'URL 链接', '特殊文件', '界面源文件.fig', '保留当前文件', '20 MiB']) assert.match(markup, new RegExp(label));
  assert.match(markup, /role="group" aria-label="设计资料类型"/);
  assert.equal((markup.match(/class="ui-segmented-item"/g) ?? []).length, 4);
  assert.match(markup, /aria-pressed="true" class="ui-segmented-item">特殊文件/);
  assert.equal((markup.match(/aria-pressed="true"/g) ?? []).length, 1);
  assert.doesNotMatch(markup, /视觉原型源码/);
});

test('API 归一化保留各版本内容类型和文件元数据，兼容旧图片响应', async (t) => {
  const { getDesignPrototype } = await vite.ssrLoadModule('/src/api.ts');
  const { createImagePrototypeHtml } = await vite.ssrLoadModule('/src/DesignWorkbench.tsx');
  let response = { ...fileDetail, revisions: [{ ...fileDetail, revision_code: 'REV-FILE', revision: 1, created_at: '', created_by: 'USER-A' }] };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, data: response }), { status: 200 }));
  const detail = await getDesignPrototype('PROTO-FILE');
  assert.equal(detail.file_size, 2048);
  assert.equal(detail.file_sha256, 'abc');
  assert.equal(detail.revisions[0].content_kind, 'file');
  assert.equal(detail.revisions[0].file_name, '界面源文件.fig');
  response = { prototype_code: 'PROTO-OLD', html_content: createImagePrototypeHtml('data:image/png;base64,aGVsbG8=', '旧图片') };
  const legacy = await getDesignPrototype('PROTO-OLD');
  assert.equal(legacy.content_kind, 'image');
  assert.equal(legacy.external_url, null);
  assert.equal(legacy.file_name, null);
});

test('文件下载构造本地版本路径并禁止携带凭据跟随重定向，失败时显示服务端错误', async (t) => {
  const { getDesignPrototypeFile } = await vite.ssrLoadModule('/src/api.ts');
  const previousWindow = globalThis.window;
  globalThis.window = { location: new URL('https://workspace.test/projects/PROJECT-A/design/PROTO-A'), localStorage: { getItem: (key) => key === 'acp.device_token' ? 'test-token' : null } };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => { calls.push({ path, init }); return new Response(new Uint8Array([0, 1, 255])); });
  const blob = await getDesignPrototypeFile('https://other.example/file?token=x', 3);
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0, 1, 255]);
  assert.equal(calls[0].path, '/api/design-prototypes/https%3A%2F%2Fother.example%2Ffile%3Ftoken%3Dx/file?revision=3');
  assert.equal(new URL(calls[0].path, globalThis.window.location.href).href, 'https://workspace.test/api/design-prototypes/https%3A%2F%2Fother.example%2Ffile%3Ftoken%3Dx/file?revision=3');
  assert.equal(calls[0].init.headers.get('Authorization'), null);
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.redirect, 'error');
  await assert.rejects(getDesignPrototypeFile('PROTO-FILE', NaN), /版本无效/);
  assert.equal(calls.length, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { message: '无权下载该文件' } }), { status: 403 }));
  await assert.rejects(getDesignPrototypeFile('PROTO-FILE', 1), /无权下载该文件/);
});
