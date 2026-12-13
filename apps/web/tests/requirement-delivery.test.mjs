import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;
let requirements;
let structure;
before(async () => {
  vite = await createSsrServer();
  requirements = await vite.ssrLoadModule('/src/RequirementsWorkbench.tsx');
  structure = await vite.ssrLoadModule('/src/ProjectStructureWorkbench.tsx');
});
after(async () => { await vite?.close(); });

const projectCode = 'PROJ-A';
const moduleA = { code: 'M1', project_code: projectCode, name: 'Fulfilment', status: 'active' };
const feature = { code: 'F1', project_code: projectCode, module_code: 'M1', module_name: moduleA.name, title: 'Import', status: 'active' };
const requirement = {
  code: 'R1', feature_code: 'F1', module_code: 'M1', status: 'draft', title: 'Skip duplicates', body: 'Current body',
  acceptance_criteria: [{ id: 'AC-1', text: 'Output has unique rows' }], open_questions: [], task_count: 0,
};

function render(role, { page = 'checklist', items = [requirement], requirementTarget, features = [feature], modules = [moduleA],
  documents = [], project = {} } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(['project', projectCode], { code: projectCode, role, status: 'active', ...project });
  client.setQueryData(['project-modules', projectCode], modules);
  client.setQueryData(['features', projectCode], features);
  client.setQueryData(['requirements', projectCode], items);
  client.setQueryData(['requirement-documents', projectCode], documents);
  try {
    const Component = page === 'structure' ? structure.ProjectStructureWorkbench : requirements.RequirementsWorkbench;
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component, { projectCode, initialTab: page, requirementTarget })));
  } finally { client.clear(); }
}

test('读取指定修订时传递项目和版本号，普通详情保留完整历史接口', async t => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const paths = [];
  t.mock.method(globalThis, 'fetch', async path => {
    paths.push(path);
    return Response.json({ ok: true, data: { document_code: 'DOC-A', project_code: 'P',
      title: 'Brief', current_revision: 3, linked_requirements: [], revisions: [] } });
  });
  await api.getRequirementDocument('DOC-A', 'A B', 2);
  await api.getRequirementDocument('DOC-A', 'P');
  await api.getRequirementDocument('DOC-A');
  assert.deepEqual(paths, ['/api/requirement-documents/DOC-A?project=A+B&revision=2',
    '/api/requirement-documents/DOC-A?project=P', '/api/requirement-documents/DOC-A']);
});

test('版本阅读只显示指定正文，可返回任务和当前版本，失效时不回退到其他内容', async () => {
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  function page(revision, project = projectCode, versionTitle) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const doc = { code: 'DOC', project_code: project, title: 'Packing', current_revision: 3, module_key: 'Orders',
      state: 'active', content: 'Only the latest', summary: 'Current summary', can_edit: true, keywords: [],
      revisions: [{ revision: 2, title: versionTitle, summary: 'Version two', content: 'Original task rule', change_summary: 'Original snapshot',
        keywords: [], created_by: 'A', created_at: '2026-08-21T04:00:00Z' }], linked_requirements: [] };
    client.setQueryData(['requirement-document', 'DOC', projectCode, revision], doc);
    client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active' });
    try {
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(requirements.RequirementsWorkbench,
        { projectCode, initialTab: 'documents', documentCode: 'DOC', documentVersion: { revision, taskCode: 'TASK-8' } })));
    } finally { client.clear(); }
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      await setLocale(locale, false);
      const view = page(2);
      assert.match(view, /Original task rule/);
      assert.ok(view.includes(t('当前文档名：{name}', { name: 'Packing' })));
      assert.doesNotMatch(view, /<h1[^>]*>Packing<\/h1>/);
      const named = page(2, projectCode, 'Old packing instructions');
      assert.match(named, /<h1[^>]*>Old packing instructions<\/h1>/);
      assert.doesNotMatch(named, /<h1[^>]*>Packing<\/h1>/);
      assert.ok(named.includes(t('当前文档名：{name}', { name: 'Packing' })));
      assert.match(view, /href="\/projects\/PROJ-A\/board\?task=TASK-8"/);
      assert.match(view, /href="\/projects\/PROJ-A\/requirements\?tab=documents&amp;document=DOC"/);
      assert.doesNotMatch(view, /Only the latest|Current summary|编辑文档|提炼需求项|Edit document|Review document/);
      for (const invalid of [page(12), page(2, 'FOREIGN')]) {
        assert.ok(invalid.includes(t('无法打开指定的文档版本')));
        assert.doesNotMatch(invalid, /Current summary|Original task rule|Only the latest/);
        assert.match(invalid, /board\?task=TASK-8/);
      }
      if (locale === 'en-US') assert.doesNotMatch(view, /[\u4e00-\u9fff]/);
    }
  } finally { await setLocale('zh-CN', false); }
});

test('指定文档不存在时不擅自选中另一份文档', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'member', status: 'active' });
  for (const key of ['project-modules', 'requirements', 'features']) client.setQueryData([key, projectCode], []);
  client.setQueryData(['requirement-documents', projectCode], [{ code: 'OTHER', project_code: projectCode,
    module_key: 'Other', title: 'Directory entry', summary: '', state: 'active', current_revision: 1, keywords: [] }]);
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(requirements.RequirementsWorkbench,
      { projectCode, initialTab: 'documents', documentCode: 'MISSING' })));
    assert.match(html, /当前项目中找不到这份文档/);
    assert.doesNotMatch(html, /正在读取需求文档|没有需求文档/);
  } finally { client.clear(); }
});

test('读取议题按当前项目编码约束详情，旧调用可省略项目', async t => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const paths = [];
  t.mock.method(globalThis, 'fetch', async path => {
    paths.push(path);
    return Response.json({ ok: true, data: { topic_code: 'TOPIC-B' } });
  });
  await api.getRequirementTopic('TOPIC-B', 'PROJ A/+');
  await api.getRequirementTopic('TOPIC-B');
  assert.deepEqual(paths, ['/api/requirement-topics/TOPIC-B?project=PROJ+A%2F%2B', '/api/requirement-topics/TOPIC-B']);
});

function topicPage(topicTarget, { list = 'ready', detail = 'ready', withdrawn = false, missing = false, brokenDelivery = false, role = 'viewer', archived = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const seed = (key, data, state) => {
    if (state === 'loading') return;
    client.setQueryData(key, data);
    if (state === 'failed') client.getQueryCache().find({ queryKey: key }).setState({ error: new Error('STALE'), status: 'error' });
  };
  const topics = ['A', 'B'].map(key => ({ topic_code: 'TOPIC-' + key, title: 'Topic ' + key,
    status: 'open', goal: '', problem_statement: '', entry_count: 2, idea_count: 0, document_count: 0 }));
  try {
    client.setQueryData(['project', projectCode], { code: projectCode, role, status: 'active' });
    if (brokenDelivery) {
      for (const key of ['requirement-documents', 'features', 'project-modules', 'requirements']) seed([key, projectCode], [], 'failed');
    }
    seed(['requirement-topics', projectCode], topics, list);
    for (const [i, topic] of topics.entries()) {
      const key = i === 0 ? 'A' : 'B';
      const entries = (missing ? [1] : [1, 2]).map(id => ({
        entry_code: 'ENTRY-' + key + id, entry_type: 'comment', content: 'Comment ' + key + id, images: [],
        ...(id === 2 && { source_entity_type: 'requirement', source_entity_code: 'R1' }),
        withdrawn_at: id === 2 && withdrawn ? '2026-02-01' : null, created_at: '2026-01-01',
      }));
      seed(['requirement-topic', topic.topic_code, projectCode], {
        ...topic, status: archived ? 'archived' : 'open', ...(detail === 'wrong' ? { topic_code: 'FOREIGN' } : {}), ...(detail === 'other-project' ? { project_code: 'OTHER' } : {}), entries, documents: [], ideas: [],
      }, detail);
    }
    seed(['requirement-topic', 'FOREIGN', 'OTHER'], { ...topics[0], title: 'Other project', entries: [], documents: [], ideas: [] }, 'ready');
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(requirements.RequirementsWorkbench,
      { projectCode, initialTab: 'topics', topicTarget })));
  } finally { client.clear(); }
}

test('由记忆打开指定议题并定位原记录，前进后退和改选均由地址决定', () => {
  const linked = { code: 'TOPIC-B', entryCode: 'ENTRY-B2', origin: 'memory' };
  const html = topicPage(linked);
  assert.match(html, /href="\/agent\/memory\?project=PROJ-A&amp;memory_view=projects&amp;panel=sources">返回项目记忆/);
  assert.match(html, /<h2[^>]*>Topic B<\/h2>/);
  const highlighted = html.match(/<article[^>]*aria-current="location"[^>]*>(.*?)<\/article>/s)?.[1];
  assert.match(highlighted, /Comment B2/);
  assert.match(highlighted, /返回项目记忆/);
  assert.match(highlighted, /tab=checklist&amp;requirement=R1&amp;topic=TOPIC-B&amp;entry=ENTRY-B2&amp;from=memory/);
  assert.doesNotMatch(highlighted, /反馈来源 requirement/);
  assert.doesNotMatch(topicPage(linked, { withdrawn: true }), /requirement=R1/);
  assert.doesNotMatch(highlighted, /Comment B1/);
  assert.match(html, /原始记录/);
  assert.doesNotMatch(html, /Comment A1|参与讨论/);
  assert.match(html, /href="\/projects\/PROJ-A\/requirements\?tab=topics&amp;topic=TOPIC-A"/);
  const collab = topicPage({ code: 'TOPIC-A', origin: { threadCode: 'THREAD-2' } });
  assert.match(collab, /href="\/agent\/collab\?project=PROJ-A&amp;thread=THREAD-2">返回协作记录/);
  assert.match(collab, /Comment A1/);
  assert.doesNotMatch(collab, /Comment B1|aria-current="location"/);
  assert.equal(topicPage(linked, { brokenDelivery: true }), html);
  assert.match(topicPage(undefined), /Comment A1/);
});

test('失效、撤回与跨项目记录不会被第一条议题或缓存内容代替', () => {
  for (const target of ['invalid', { code: 'FOREIGN' }]) {
    const html = topicPage(target);
    assert.match(html, /当前项目中找不到这个议题/);
    assert.doesNotMatch(html, /Comment |Other project/);
  }
  const target = { code: 'TOPIC-B', entryCode: 'ENTRY-B2' };
  for (const detail of ['wrong', 'other-project']) {
    const stale = topicPage(target, { detail });
    assert.match(stale, /当前项目中找不到这个议题/);
    assert.doesNotMatch(stale, /Comment /);
  }
  const missing = topicPage(target, { missing: true });
  assert.match(missing, /这个议题中找不到原始记录/);
  assert.doesNotMatch(missing, /aria-current="location"|Comment A/);
  const removed = topicPage(target, { withdrawn: true });
  assert.match(removed, /原始记录已撤回/);
  assert.doesNotMatch(removed, /Comment B2|Comment A/);
});

test('等待议题和加载失败时不显示过期详情或错误空态，并提供重试', () => {
  const target = { code: 'TOPIC-B', entryCode: 'ENTRY-B2' };
  for (const stage of ['list', 'detail']) {
    const loading = topicPage(target, { [stage]: 'loading' });
    assert.match(loading, /正在加载议题/);
    assert.doesNotMatch(loading, /还没有需求议题|找不到|Comment /);
    const failed = topicPage(target, { [stage]: 'failed' });
    assert.match(failed, /role="alert"/);
    assert.match(failed, />重试<\/button>/);
    assert.doesNotMatch(failed, /还没有需求议题|找不到|Comment |STALE/);
  }
});

test('议题记录动作只在可继续讨论的议题标题栏显示，归档后仍可定位原记录', () => {
  const target = { code: 'TOPIC-B', entryCode: 'ENTRY-B2' };
  const html = topicPage(target, { role: 'owner' });
  const header = html.match(/<header[^>]*>[^]*?<h2[^>]*>Topic B<\/h2>(.*?)<\/header>/s)?.[1];
  const actions = ['参与讨论', '备选方案', '形成决策', '方案调整'];
  assert.deepEqual(Array.from(header.matchAll(/<button[^>]*>([^<]+)<\/button>/g), item => item[1]), actions);
  assert.ok(html.indexOf('Comment B1') < html.indexOf('Comment B2'));
  assert.match(html, /aria-label="关联想法"/);
  assert.match(html, /aria-label="关联文档"/);
  const archived = topicPage(target, { role: 'owner', archived: true });
  assert.match(archived, /原始记录/);
  for (const label of actions) assert.equal(archived.includes('>' + label + '</button>'), false, label);
});

test('英文来源页保留原始内容与定位，失效记录提供英文提示', async () => {
  const locale = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    await locale.setLocale('en-US', false);
    const target = { code: 'TOPIC-B', entryCode: 'ENTRY-B2', origin: 'memory' };
    const content = topicPage(target);
    assert.match(content, /Back to project memory/);
    assert.match(content, /Original entry/);
    assert.match(content, /Comment B2/);
    assert.match(topicPage(target, { withdrawn: true }), /Original entry withdrawn/);
    assert.match(topicPage(target, { missing: true }), /original entry is missing/);
    assert.match(topicPage('invalid'), /unavailable in the current project/);
  } finally { await locale.setLocale('zh-CN', false); }
});

test('切换文档版本后不会把上一份评审对话框指向新评审', async () => {
  const { RequirementReviewPanel } = await vite.ssrLoadModule('/src/RequirementDiscoveryWorkbench.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['requirement-document-reviews', 'DOC'], [1, 2].map(revision => ({
    revision, review_code: 'REVIEW-' + revision, status: 'open', votes: [],
  })));
  const flatten = item => Array.isArray(item) ? item.flatMap(flatten) : item?.props ? [item, ...flatten(item.props.children)] : [];
  function Page() {
    const [step, setStep] = useState(0);
    const view = RequirementReviewPanel({ documentCode: 'DOC', currentRevision: step === 2 ? 2 : 1, canWrite: true });
    const nodes = flatten(view);
    if (step === 0) nodes.find(node => node.type === 'button' && node.props.children === '表达意见').props.onClick();
    else assert.equal(nodes.some(node => typeof node.props.onSubmit === 'function'), step === 1);
    if (step !== 2) setStep(step + 1);
    return view;
  }
  try { renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Page))); }
  finally { client.clear(); }
});

test('已有可用功能的需求保留负责人和管理员的拆解入口，成员只录入，归档与只读项目禁写', () => {
  for (const role of ['owner', 'admin']) assert.match(render(role), />拆成任务<\/button>/);
  const member = render('member');
  assert.match(member, />新增需求项<\/button>/);
  assert.doesNotMatch(member, />(拆成任务|绑定功能)<\/button>/);
  for (const html of [render('viewer'), render('owner', { project: { status: 'archived' } }),
    render('admin', { project: { capabilities: { read: true, write: false, manage: false } } })]) {
    assert.match(html, /Skip duplicates/);
    assert.match(html, /Output has unique rows/);
    assert.doesNotMatch(html, />(拆成任务|绑定功能|新增需求项)<\/button>|create=task/);
  }
});

test('绑定前只提供当前模块兼容的有效功能，缺少功能时给出项目结构入口', () => {
  const unbound = { ...requirement, feature_code: null };
  for (const role of ['owner', 'admin']) {
    const html = render(role, { items: [unbound] });
    assert.match(html, />绑定功能<\/button>/);
    assert.doesNotMatch(html, />拆成任务<\/button>/);
  }
  const invalid = [{ ...feature, status: 'archived' }, { ...feature, code: 'F2', module_code: 'M2' },
    { ...feature, code: 'F3', project_code: 'PROJ-B' }];
  for (const items of [[unbound], [requirement]]) {
    const html = render('owner', { items, features: invalid });
    assert.doesNotMatch(html, />(拆成任务|绑定功能)<\/button>/);
    assert.match(html, /href="\/projects\/PROJ-A\/overview\?tab=structure"/);
  }
  assert.match(render('owner', { items: [unbound], features: [{ ...feature, module_code: null }] }), />绑定功能<\/button>/);
});

test('成员能理解权限，有可用功能时可以另建临时任务，未授权者不显示管理入口', () => {
  const member = render('member');
  assert.match(member, /负责人或管理员/);
  assert.match(member, /href="\/projects\/PROJ-A\/board\?create=task"/);
  const noFeature = render('member', { features: [], modules: [], items: [] });
  assert.match(noFeature, /请联系项目负责人或管理员/);
  assert.doesNotMatch(noFeature, /create=task|tab=structure|新增需求项<\/button>/);
  assert.doesNotMatch(render('viewer'), /create=task|tab=structure/);
});

test('空清单保留唯一入口，模块或文档可独立归属，三者均缺少时不提供无效表单', () => {
  for (const options of [{ features: [feature], modules: [] }, { features: [] },
    { features: [], modules: [], documents: [{ code: 'DOC', project_code: projectCode, state: 'active' }] }]) {
    const html = render('owner', { items: [], ...options });
    assert.equal((html.match(/新增(第一条)?需求项<\/button>/g) ?? []).length, 1);
    assert.doesNotMatch(html, /搜索需求项/);
  }
  const empty = render('owner', { items: [], modules: [{ ...moduleA, status: 'archived' }], features: [] });
  assert.doesNotMatch(empty, /新增(第一条)?需求项<\/button>/);
  assert.match(empty, /href="\/projects\/PROJ-A\/overview\?tab=structure"/);
});

test('项目结构里的需求链接保留功能上下文并只对有写权限的未归档功能开放', () => {
  const options = { page: 'structure', features: [{ ...feature, code: 'F/A' }, { ...feature, code: 'OLD', status: 'archived' }] };
  for (const role of ['owner', 'admin', 'member']) {
    const html = render(role, options);
    assert.match(html, /href="\/projects\/PROJ-A\/requirements\?tab=checklist&amp;feature=F%2FA"/);
    assert.doesNotMatch(html, /feature=OLD/);
  }
  assert.doesNotMatch(render('viewer', options), /tab=checklist/);
});

test('绑定成功只 PATCH 关联字段，不回写旧版正文、来源文档或模块', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, data: { ...requirement, body: 'Updated by another editor' } }));
  });
  const updated = await requirements.bindRequirementFeature('R1', 'F1');
  assert.equal(updated.body, 'Updated by another editor');
  assert.deepEqual(calls, [{ path: '/api/requirements/R1', method: 'PATCH', body: { feature_code: 'F1' } }]);
});

test('拆解任务固定保留主需求和多选关联，拒绝空验收、空名称或未绑定的任务', () => {
  const values = { title: '  Handle duplicates  ', profile: 'verifier',
    acceptance: [{ id: 'AC-1', text: '  Only one row  ' }, { id: 'AC-2', text: ' ' }], requirement_codes: ['R2', 'R1', 'R2'] };
  const input = requirements.requirementTaskInput(requirement, values);
  assert.deepEqual(input, { title: 'Handle duplicates', profile: 'verifier', source: 'requirement', feature_code: 'F1',
    acceptance: [{ id: 'AC-1', text: 'Only one row' }], requirement_code: 'R1', requirement_codes: ['R1', 'R2'] });
  assert.equal(requirements.requirementTaskInput(requirement, { ...values, acceptance: [] }), null);
  assert.equal(requirements.requirementTaskInput(requirement, { ...values, acceptance: [
    { id: 'AC-1', text: 'Create' }, { id: ' AC-1 ', text: 'Review' },
  ] }), null);
  const auto = requirements.requirementTaskInput(requirement, { ...values, acceptance: [
    { id: 'AC-2', text: 'Create' }, { id: ' ', text: 'Review' }, { id: ' AC-1 ', text: 'Archive' },
  ] });
  assert.deepEqual(auto.acceptance.map(item => item.id), ['AC-2', 'AC-3', 'AC-1']);
  assert.equal(requirements.requirementTaskInput(requirement, { ...values, title: ' ' }), null);
  assert.equal(requirements.requirementTaskInput({ ...requirement, feature_code: null }, values), null);
});

test('创建后仅更新当前项目的清单、任务、工作流和交付概览，打开指定草稿供人工分派', async () => {
  const client = new QueryClient();
  const keys = ['requirements', 'tasks', 'features', 'project-milestones', 'project-task-workflow', 'project-delivery-brief'];
  for (const key of keys) for (const project of [projectCode, 'OTHER']) client.setQueryData([key, project], []);
  const path = await requirements.requirementTaskCreated(client, projectCode, 'T/1');
  assert.equal(path, '/projects/PROJ-A/board?task=T%2F1');
  for (const key of keys) {
    assert.equal(client.getQueryState([key, projectCode]).isInvalidated, true);
    assert.equal(client.getQueryState([key, 'OTHER']).isInvalidated, false);
  }
  client.clear();
});

test('缺少模块时，文档录入不会打开无法提交的空表单', () => {
  const options = { page: 'documents', modules: [] };
  assert.match(render('owner', options), /前往功能模块/);
  assert.match(render('member', options), /请联系项目负责人或管理员创建模块/);
  for (const role of ['owner', 'member', 'viewer']) assert.doesNotMatch(render(role, options), />上传 \/ 新建文档<\/button>/);
  assert.match(render('member', { page: 'documents' }), />上传 \/ 新建文档<\/button>/);
});

test('Agent 指令随表单中的执行角色、验收标准及多条关联需求变化，Bash 将标题与内容作为字面量', async () => {
  const input = requirements.requirementTaskInput(requirement, { title: "Owner's orders ($1)", profile: 'planner',
    acceptance: [{ id: 'A', text: "Don't repeat" }], requirement_codes: ['R1', 'R2'] });
  const { taskDraftPrompt } = await vite.ssrLoadModule('/src/TaskDraftHandoff.tsx');
  const command = taskDraftPrompt('zh-CN', 'local', projectCode, { ...input, idempotency_key: 'draft-1' });
  assert.ok(command.includes("tsp requirement show 'R1'\ntsp requirement show 'R2'"));
  assert.ok(command.includes("--title 'Owner'\\''s orders ($1)'"));
  assert.ok(command.includes("--profile planner --source requirement --requirements 'R1,R2'"));
  assert.ok(command.includes("Don'\\''t repeat"));
  assert.doesNotMatch(command, /--profile builder/);
});

test('模块和功能排序只对完整、有效的快照应用乐观更新', () => {
  const previous = [{ code: 'F1', title: 'Import', order: 0 }, { code: 'F2', title: 'Export', order: 1 }];
  assert.deepEqual(structure.orderedStructureItems(previous, ['F2', 'F1']), [
    { code: 'F2', title: 'Export', order: 0 }, { code: 'F1', title: 'Import', order: 1 },
  ]);
  for (const codes of [['F1'], ['F2', 'MISSING'], ['F1', 'F1']]) {
    assert.equal(structure.orderedStructureItems(previous, codes), previous);
  }
});

test('英文清单明确标记绑定、拆解与分派角色', async () => {
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  try {
    setLocale('en-US', false);
    assert.match(render('owner', { items: [{ ...requirement, feature_code: null }] }), />Link feature<\/button>/);
    assert.match(render('member'), /project owner or admin/i);
    assert.doesNotMatch(render('owner', { page: 'structure' }), /[\p{Script=Han}]|\b1 items\b/u);
    assert.doesNotMatch(render('member'), /[\p{Script=Han}]/u);
  } finally { setLocale('zh-CN', false); }
});

test('拆任务与任务编辑使用一致的验收项标记，重复编号定位到两条输入且中英文提示一致', async () => {
  const { AcceptanceFields } = await vite.ssrLoadModule('/src/AcceptanceFields.tsx');
  const { setLocale } = await vite.ssrLoadModule('/src/i18n.ts');
  const criteria = [{ id: 'AC-2', text: 'Inspect' }, { id: ' AC-2 ', text: 'Confirm' }];
  const renderRows = mode => renderToStaticMarkup(createElement(AcceptanceFields, { mode, criteria, onChange() {} }));
  for (const mode of ['edit', 'split', 'requirement']) {
    const html = renderRows(mode);
    assert.match(html, /role="alert"[^>]*>验收标准编号不能重复。/);
    assert.equal(html.match(/aria-invalid="true"/g)?.length, 2);
    assert.match(html, /验收标准 2 编号/);
  }
  try {
    await setLocale('en-US', false);
    const english = renderRows('split');
    assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
    assert.match(english, /role="alert"/);
  } finally { await setLocale('zh-CN', false); }
});

test('draft handoff uses a per-form receipt, checks scope before a separate confirmation and never copies local session state', async () => {
  const { createTaskAttempt } = await vite.ssrLoadModule('/src/taskCreation.ts');
  const { taskDraftPrompt, canCreateFromConnector, TaskDraftHandoff } = await vite.ssrLoadModule('/src/TaskDraftHandoff.tsx');
  const make = createTaskAttempt();
  const input = requirements.requirementTaskInput(requirement, { title: "Owner's order", profile: 'builder',
    acceptance: [{ id: 'AC-1', text: 'First line\nUse "exact" separators' }], requirement_codes: ['R1', 'R2'] });
  const draft = make(input);
  assert.match(draft.idempotency_key, /^[a-zA-Z0-9._:-]{1,128}$/);
  assert.deepEqual(make(structuredClone(input)), draft);
  assert.notEqual(createTaskAttempt()(input).idempotency_key, draft.idempotency_key);
  assert.notEqual(make({ ...input, title: 'Other' }).idempotency_key, draft.idempotency_key);
  assert.equal(canCreateFromConnector(draft), true);
  const criteria = count => Array.from({ length: count }, (_, index) => ({ id: 'AC-' + index, text: 'Review ' + index }));
  for (const acceptance of [criteria(31), criteria(101), [{ id: 'a'.repeat(65), text: 'valid' }], [{ id: 'X', text: 'a'.repeat(2001) }]]) {
    const larger = { ...draft, acceptance };
    assert.equal(canCreateFromConnector(larger), true);
    assert.ok(taskDraftPrompt('en-US', 'remote', projectCode, larger).includes(JSON.stringify(acceptance)));
  }
  for (const acceptance of [[], [{ id: ' ', text: 'valid' }], [{ id: 'A', text: ' ' }], [{ id: 'X', text: 'ok', extra: true }],
    [{ id: 'A', text: 'check' }, { id: ' A ', text: 'other' }], [{ id: 'C', text: '重'.repeat(350000) }]]) {
    const invalid = { ...draft, acceptance };
    assert.equal(canCreateFromConnector(invalid), false);
    for (const channel of ['remote', 'local']) assert.equal(taskDraftPrompt('en-US', channel, projectCode, invalid), '');
  }
  for (const change of [{ title: 'z'.repeat(241) }, { requirement_codes: Array.from({ length: 51 }, (_, i) => 'R' + (i + 1)) },
    { acceptance: [{ id: 'X', text: '字'.repeat(43690) }] }]) {
    assert.equal(canCreateFromConnector({ ...draft, ...change }), false);
    assert.equal(taskDraftPrompt('en-US', 'remote', projectCode, { ...draft, ...change }), '');
  }
  const beyond = { ...draft, acceptance: [{ id: 'A,1', text: "Owner's hint $(echo literal)\nTSP_ACCEPTANCE_JSON\n" + '图'.repeat(44000) }] };
  const bash = taskDraftPrompt('zh-CN', 'local', projectCode, beyond, 'WEB-U1');
  const [command, payload, delimiter] = bash.split('\n').slice(-3);
  assert.match(bash, /确认 --acceptance-file - 支持从标准输入读取 JSON/);
  const manyQuotes = { ...draft, acceptance: [{ id: 'S', text: "'".repeat(1200) }] };
  assert.match(taskDraftPrompt('en-US', 'local', projectCode, manyQuotes), /Check that --acceptance-file -[\s\S]*--acceptance-file - --idempotency-key/);
  const sized = { ...draft, acceptance: [{ id: 'M', text: 'x' }] };
  const envelope = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_task_draft', arguments: { projectCode, ...sized } } };
  sized.acceptance[0].text = 'x'.repeat(128 * 1024 - Buffer.byteLength(JSON.stringify(envelope)) + 1);
  assert.equal(canCreateFromConnector(sized, projectCode), true);
  sized.acceptance[0].text += 'z';
  assert.equal(canCreateFromConnector(sized, projectCode), false);
  assert.ok(taskDraftPrompt('en-US', 'local', projectCode, sized));
  assert.match(command, /--acceptance-file -/);
  assert.ok(command.includes('--idempotency-key ' + draft.idempotency_key));
  assert.ok(command.endsWith("<<'TSP_ACCEPTANCE_JSON'"));
  assert.equal(delimiter, 'TSP_ACCEPTANCE_JSON');
  assert.deepEqual(JSON.parse(payload), beyond.acceptance);
  assert.equal(bash.split('\n').filter(line => line === delimiter).length, 1);
  const blocked = renderToStaticMarkup(createElement(TaskDraftHandoff, { draft: beyond, projectCode, dirty: true, onBack() {}, onClose() {} }));
  assert.match(blocked, /内容超出 Connector 的输入限制/);
  assert.doesNotMatch(blocked, /echo literal/);
  const remote = taskDraftPrompt('en-US', 'remote', projectCode, draft, 'WEB-U1');
  const cli = taskDraftPrompt('zh-CN', 'local', projectCode, draft, 'WEB-U1');
  assert.match(remote, /get_connection_context.*\n.*userCode = WEB-U1.*stop[\s\S]*content_cursor[\s\S]*get_requirement/i);
  assert.match(cli, /tsp auth whoami\n.*user_code = WEB-U1.*停止[\s\S]*tsp project list/);
  assert.doesNotMatch(cli, /tools call get_connection_context/);
  assert.doesNotMatch(taskDraftPrompt('en-US', 'remote', projectCode, draft, 'U\nINJECT'), /INJECT/);
  assert.match(remote, /get_connection_context[\s\S]*search_tools .*get_requirement[\s\S]*get_requirement [^{]*\{[\s\S]*list_tasks[\s\S]*search_tools .*create_task_draft[\s\S]*confirmation[\s\S]*create_task_draft \{/);
  assert.match(remote, /task code.*link if available/);
  assert.match(remote, /allowTaskWrite[\s\S]*owner[\s\S]*admin/);
  assert.match(cli, /tsp project list[\s\S]*PROJ-A[\s\S]*owner[\s\S]*admin/);
  assert.match(cli, /tsp task create --help[\s\S]*等我确认[\s\S]*tsp task create --feature/);
  assert.match(cli, /Bash/);
  assert.match(remote, /get_task[\s\S]*acceptance criteria[\s\S]*confirmation/);
  assert.match(cli, /tsp task status[\s\S]*验收标准[\s\S]*等我确认/);
  assert.ok(remote.includes(JSON.stringify({ projectCode, ...draft })));
  assert.match(cli, /tsp auth whoami[\s\S]*tsp requirement show 'R2'[\s\S]*tsp task list --project PROJ-A --all[\s\S]*确认[\s\S]*tsp task create/);
  assert.ok(cli.includes('--idempotency-key ' + draft.idempotency_key));
  for (const mode of ['remote', 'local']) {
    assert.equal(taskDraftPrompt('en-US', mode, 'P;no', draft), '');
    assert.equal(taskDraftPrompt('zh-CN', mode, projectCode, { ...draft, requirement_codes: ['R1', 'R2\nInvalid'] }), '');
  }
  const html = renderToStaticMarkup(createElement(TaskDraftHandoff, { draft, projectCode, dirty: false, onBack() {}, onClose() {} }));
  assert.match(html, /HTTP Connector/);
  assert.match(html, /本地 CLI/);
  assert.match(html, /复制给 Agent/);
  assert.match(html, /返回编辑/);
  assert.doesNotMatch(html, /type="submit"|创建草稿并打开/);
});

test('Windows draft handoff preserves literal quotes, streams long UTF-8 criteria and keeps the same receipt', async () => {
  const { taskDraftPrompt } = await vite.ssrLoadModule('/src/TaskDraftHandoff.tsx');
  const draft = {
    ...requirements.requirementTaskInput(requirement, { title: "O'Reilly ‘a’ ‚b‛ $total", profile: 'builder',
      acceptance: [{ id: 'AC,1', text: "O'Reilly’s ‘note’\n第二行" }], requirement_codes: ['R1', 'R2'] }),
    idempotency_key: 'draft-1',
  };
  const prompt = (locale, input) => taskDraftPrompt(locale, 'local', projectCode, input, 'WEB-U1', 'powershell');
  const short = prompt('en-US', draft);
  assert.match(short, /PowerShell[\s\S]*tsp auth whoami[\s\S]*tsp task create --help[\s\S]*confirmation[\s\S]*tsp\.ps1 task create --feature/);
  assert.ok(short.includes("--title 'O''Reilly ‘‘a’’ ‚‚b‛‛ $total'"));
  assert.ok(short.includes("--requirements 'R1,R2'"));
  assert.ok(short.includes("O''Reilly’’s ‘‘note’’\\n第二行"));
  assert.ok(short.endsWith('--idempotency-key draft-1'));
  assert.doesNotMatch(short, /Bash|--acceptance-file -|[\u4e00-\u9fff].*确认/);
  const large = { ...draft, acceptance: [{ id: 'AC,1', text: "O'Reilly’s\n'@\n图📦".repeat(9000) }] };
  const [open, json, end] = prompt('zh-CN', large).split('\n').slice(-3);
  assert.equal(open, "@'");
  assert.deepEqual(JSON.parse(json), large.acceptance);
  assert.match(end, /^'@ \| tsp\.ps1 task create --feature .+ --acceptance-file - --idempotency-key draft-1$/);
  assert.deepEqual(prompt('en-US', large).split('\n').slice(-3), [open, json, end]);
  assert.doesNotMatch(prompt('zh-CN', large), /TSP_ACCEPTANCE_JSON|<</);
  const remote = taskDraftPrompt('en-US', 'remote', projectCode, draft, 'WEB-U1');
  assert.equal(taskDraftPrompt('en-US', 'remote', projectCode, draft, 'WEB-U1', 'powershell'), remote);
  assert.equal(prompt('en-US', { ...draft, title: 'a'.repeat(33000) }), '');
  assert.equal(prompt('en-US', { ...draft, title: 'A\u0000B' }), '');
});

test('共享编辑弹窗只确认真实修改，保存中禁止退出与二次提交，保留独立的辅助操作', async () => {
  const { WorkspaceFormDialog } = await vite.ssrLoadModule('/src/WorkspaceDialog.tsx');
  let closeCount = 0, submitCount = 0, confirmations = 0, confirm = false;
  function capture(overrides) {
    let props;
    function Probe() {
      const dialog = WorkspaceFormDialog({
        title: 'Editor', description: 'Change a name', dirty: false, pending: false, submitDisabled: false, submitLabel: 'Save',
        onClose: () => closeCount++, onSubmit: () => submitCount++,
        children: createElement('input', { required: true }), secondary: createElement('button', { type: 'button' }, 'Preview'),
        ...overrides,
      });
      props = dialog.props;
      return dialog;
    }
    const html = renderToStaticMarkup(createElement(Probe));
    const cancel = props.footer.props.children.find(action => action?.props?.children === '取消');
    assert.ok(html.includes('form="' + props.children.props.id + '"'));
    assert.match(html, /Preview/);
    return { html, close: props.onClose, cancel: cancel.props.onClick, submit: () => props.children.props.onSubmit({ preventDefault() {} }) };
  }
  const clean = capture({});
  const edited = capture({ dirty: true });
  const pending = capture({ dirty: true, pending: true });
  const invalid = capture({ submitDisabled: true });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { confirm: () => { confirmations++; return confirm; } };
  try {
    clean.close();
    assert.equal(closeCount, 1);
    assert.equal(confirmations, 0);
    edited.cancel();
    edited.close();
    assert.equal(closeCount, 1);
    assert.equal(confirmations, 2);
    confirm = true;
    pending.close();
    pending.cancel();
    pending.submit();
    invalid.submit();
    assert.equal(closeCount, 1);
    assert.equal(confirmations, 2);
    assert.equal(submitCount, 0);
    assert.match(pending.html, /aria-busy="true"/);
    assert.match(pending.html, /<fieldset[^>]*disabled=""/);
    edited.submit();
    assert.equal(submitCount, 1);
    edited.cancel();
    assert.equal(closeCount, 2);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  }
});

test('从协作、记忆和任务返回当前需求时仅展开目标，可回到原记录与全部清单', async () => {
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  const items = [{ ...requirement, title: 'Separate', code: 'R2' }, requirement];
  const topic = { code: 'TOPIC-B', entryCode: 'ENTRY-B2', origin: { threadCode: 'THREAD' } };
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      await setLocale(locale, false);
      const view = render('member', { items, requirementTarget: { code: 'R1', topic } });
      assert.match(view, /<details[^>]*open/);
      assert.match(view, /Skip duplicates/);
      assert.doesNotMatch(view, /Separate/);
      assert.match(view, /tab=topics&amp;topic=TOPIC-B&amp;entry=ENTRY-B2&amp;thread=THREAD/);
      assert.match(view, /requirements\?tab=checklist"/);
      const fromTask = render('owner', { items, requirementTarget: { code: 'R1', taskCode: 'T1' } });
      assert.match(fromTask, /<a[^>]*href="\/projects\/PROJ-A\/board\?task=T1"/);
      assert.ok(fromTask.includes(t('拆成任务')));
      const design = render('viewer', { items, requirementTarget: { code: 'R1', prototypeCode: 'PROTO' } });
      const thread = render('member', { items, requirementTarget: { code: 'R1', threadCode: 'THREAD' } });
      assert.match(design, /href="\/projects\/PROJ-A\/design\?prototype=PROTO"/);
      assert.match(thread, /href="\/agent\/collab\?project=PROJ-A&amp;thread=THREAD"/);
      assert.doesNotMatch(design + thread, /Separate/);
      assert.doesNotMatch(design, /拆成任务|Create task/);
      for (const target of ['invalid', { code: 'MISSING', topic }]) {
        const broken = render('owner', { items, requirementTarget: target });
        assert.ok(broken.includes(t('当前项目中找不到这条需求。')));
        assert.doesNotMatch(broken, /Separate|Skip duplicates/);
      }
      if (locale === 'en-US') assert.doesNotMatch(view + fromTask + design + thread, /[\u4e00-\u9fff]/);
    }
  } finally { await setLocale('zh-CN', false); }
});

test('按项目与需求单页读取关联任务，拒绝旧接口假成功、跨项目和错配回显', async context => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const calls = [];
  const sample = { task_code: 'TASK-2', title: 'Review delivery', status: 'assigned', project_code: projectCode };
  let response = { ok: true, data: [sample], requirement_code: 'R1', total: 18, has_more: true };
  context.mock.method(globalThis, 'fetch', async path => { calls.push(path); return Response.json(response); });
  const read = () => api.listRequirementTasks(projectCode, 'R1', 2);
  const page = await read();
  assert.equal(calls.length, 1);
  const params = new URL(calls[0], 'https://test.invalid').searchParams;
  assert.equal(params.get('project_code'), projectCode);
  assert.equal(params.get('requirement_code'), 'R1');
  assert.equal(params.get('limit'), '8');
  assert.equal(params.get('offset'), '8');
  assert.equal(page.total, 18);
  assert.deepEqual(page.items, [{ code: 'TASK-2', title: 'Review delivery', status: 'assigned' }]);
  for (const change of [{ requirement_code: undefined }, { requirement_code: 'OTHER' }, { data: [{ ...sample, project_code: 'OTHER' }] }]) {
    response = { ...response, requirement_code: 'R1', ...change };
    await assert.rejects(read(), error => error.code === 'task_filter_not_supported');
  }
});

test('需求能查看主次关联的任务，普通清单按需展开，目标项直接显示，无记录不调用接口', async () => {
  const { setLocale, t } = await vite.ssrLoadModule('/src/i18n.ts');
  function show(target, count = 9, error = false) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const key = ['tasks', projectCode, 'requirement', 'R1', 1];
    client.setQueryData(key, { items: [{ code: 'T1', title: 'Review delivery', status: 'assigned' }], total: count });
    if (error) client.getQueryCache().find({ queryKey: key }).setState({ error: new Error('Private content'), status: 'error' });
    client.setQueryData(['project', projectCode], { code: projectCode, role: 'viewer', status: 'active' });
    for (const group of ['features', 'project-modules', 'requirement-documents']) client.setQueryData([group, projectCode], []);
    client.setQueryData(['requirements', projectCode], [{ ...requirement, task_count: count }]);
    try {
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(requirements.RequirementsWorkbench,
        { projectCode, initialTab: 'checklist', requirementTarget: target ? { code: 'R1' } : undefined })));
    } finally { client.clear(); }
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      await setLocale(locale, false);
      const linked = show(true);
      assert.match(linked, /Review delivery/);
      assert.match(linked, /href="\/projects\/PROJ-A\/board\?task=T1"/);
      assert.ok(linked.includes(t('下一页')));
      assert.doesNotMatch(linked, /拆成任务|Create task/);
      const folded = show(false);
      assert.ok(folded.includes(t('关联任务 {count} 个', { count: 9 })));
      assert.doesNotMatch(folded + show(true, 0), /Review delivery|\?task=T1/);
      const failed = show(true, 1, true);
      assert.doesNotMatch(failed, /Private content|Review delivery/);
      assert.ok(failed.includes(t('重试')));
      if (locale === 'en-US') assert.doesNotMatch(linked + folded + failed, /[\u4e00-\u9fff]/);
    }
  } finally { await setLocale('zh-CN', false); }
});

test('requirement documents keep their module code across renames and never guess between duplicate names', async t => {
  const api = await vite.ssrLoadModule('/src/api.ts');
  const detail = { document_code: 'DOC', project_code: projectCode, module_code: 'M2', module_key: moduleA.name,
    title: 'Brief', current_revision: 3, linked_requirements: [], revisions: [] };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: detail }));
  const doc = await api.getRequirementDocument('DOC', projectCode);
  assert.equal(doc.module_code, 'M2');
  const modules = [moduleA, { ...moduleA, code: 'M2', name: 'New name' }];
  const find = requirements.requirementDocumentModule;
  assert.equal(find(doc, modules)?.code, 'M2');
  assert.equal(find({ ...doc, module_code: 'missing' }, modules), undefined);
  const legacy = { ...doc, module_code: null };
  assert.equal(find(legacy, modules)?.code, 'M1');
  assert.equal(find(legacy, [...modules, { ...moduleA, code: 'M3' }]), undefined);
  assert.equal(find(doc, [{ ...modules[1], project_code: 'OTHER' }]), undefined);
});

test('requirement editor keeps the old revision until an explicit merge and carries the reason into the new revision', async () => {
  const initial = { code: 'DOC', project_code: projectCode, module_code: 'M1', module_key: 'Old name',
    title: 'Original', content: 'Original body', summary: 'Summary', current_revision: 1, keywords: ['old'], state: 'active', can_edit: true };
  const latest = { ...initial, current_revision: 2, content: 'New body', keywords: ['updated'] };
  const submitted = [];
  let stage = 0;
  function Probe() {
    const form = requirements.RequirementDocumentEditor({ mode: 'edit', initial, latest, modules: [moduleA],
      pending: false, error: null, onClose: assert.fail, onSubmit: input => submitted.push(input), onRefresh: assert.fail, onMerged() {} });
    const nodes = item => Array.isArray(item) ? item.flatMap(nodes) : item?.props ? [item, ...nodes(item.props.children)] : [];
    const fields = nodes(form);
    const text = label => fields.find(item => item.props.label === label)?.props.children;
    const changes = fields.find(item => item.type?.name === 'DraftChanges');
    if (stage === 0) {
      stage++;
      text('文档标题').props.onChange({ target: { value: 'My new title' } });
      text('本次修改说明').props.onChange({ target: { value: 'Local reason' } });
    } else if (stage === 1) {
      stage++;
      assert.equal(form.props.submitDisabled, true);
      assert.equal(changes.props.revision, 2);
      assert.equal(changes.props.draft.title, 'My new title');
      changes.props.onMerge({ ...changes.props.latest, title: changes.props.draft.title });
    } else if (stage === 2) {
      stage++;
      assert.equal(changes, undefined);
      assert.equal(form.props.submitDisabled, false);
      form.props.onSubmit({ preventDefault() {} });
    }
    return form;
  }
  renderToStaticMarkup(createElement(Probe));
  assert.deepEqual(submitted, [{ title: 'My new title', summary: 'Summary', content: 'New body', keywords: ['updated'],
    change_summary: 'Local reason', base_revision: 2, module_code: 'M1', module_key: moduleA.name }]);
});

test('a requirement import is beside the body and fills only blank fields from the selected document', () => {
  const props = { mode: 'create', modules: [moduleA], pending: false, error: null, onClose() {}, onSubmit() {}, onRefresh() {}, onMerged() {} };
  const html = renderToStaticMarkup(createElement(requirements.RequirementDocumentEditor, props));
  assert.match(html, /检索关键词[\s\S]*?导入本地文件[\s\S]*?textarea aria-label="Markdown 正文"/);
  const read = requirements.requirementImport;
  const content = '# Arrival\n\nUse local time.';
  assert.deepEqual(read(content, 'fallback', '', ''), { title: 'Arrival', content, summary: 'Use local time.' });
  assert.deepEqual(read(content, 'fallback', 'Mine', 'Keep this'), { title: 'Mine', content, summary: 'Keep this' });
  assert.equal(read('Text', 'fallback', '', '').title, 'fallback');
});
