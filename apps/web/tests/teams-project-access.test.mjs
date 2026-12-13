import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite;
let TeamsWorkspace;
let api;
let i18n;
before(async () => {
  vite = await createSsrServer();
  ({ TeamsWorkspace } = await vite.ssrLoadModule('/src/TeamsWorkspace.tsx'));
  api = await vite.ssrLoadModule('/src/api.ts');
  i18n = await vite.ssrLoadModule('/src/i18n.ts');
});
after(async () => { await vite?.close(); });

const ownTeam = { code: 'TEAM-A', name: '研发团队', role: 'owner', members_count: 3, projects_count: 1 };
const internal = { code: 'PROJECT-A', team_code: ownTeam.code, team_name: ownTeam.name, is_external: false, name: '内部项目', description: '内部说明', role: 'owner', status: 'active', members_count: 3 };
const external = { code: 'PROJECT-X', team_code: 'TEAM-X', team_name: '外部设计公司', is_external: true, name: '授权设计项目', description: '外部说明', role: 'member', status: 'active', members_count: 2 };
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

function renderWorkspace({ teams = [], projects = [external], scope, action, setup, steps = [], search, teamError, projectError, locale = 'zh-CN' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['teams'], teams);
  const projectKey = ['projects', 'all', api.currentPrincipalCode()];
  client.setQueryData(projectKey, projects);
  if (teamError) client.getQueryCache().find({ queryKey: ['teams'], exact: true }).setState({ status: 'error', error: new Error(teamError) });
  if (projectError) client.getQueryCache().find({ queryKey: projectKey, exact: true }).setState({ status: 'error', error: new Error(projectError) });
  setup?.(client);
  const actions = [scope, action, ...steps, search && { search }].filter(Boolean);
  let step = 0;
  function Probe() {
    const [, rerender] = useState(0);
    const tree = TeamsWorkspace({ account: 'new-colleague' });
    if (step < actions.length) {
      const label = actions[step++];
      if (typeof label === 'function') {
        label(client);
        rerender(step);
        return tree;
      }
      if (label.search && typeof label === 'object') {
        const field = elements(tree).find(item => item.type === 'input' && item.props.type === 'search');
        assert.ok(field);
        field.props.onChange({ target: { value: label.search } });
        return tree;
      }
      const button = elements(tree).find(item => item.type === 'button' && (item.props['aria-label'] === label
        || (Array.isArray(item.props.children) && item.props.children.includes(label))));
      assert.ok(button, `button ${label} exists`);
      button.props.onClick();
    }
    return tree;
  }
  try {
    i18n.setLocale(locale, false);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  } finally { client.clear(); i18n.setLocale('zh-CN', false); }
}

test('没有团队但有获授权项目时，默认全部项目可直接进入，外部团队不混入我的团队', () => {
  const html = renderWorkspace();
  assert.match(html, /href="\/projects\/PROJECT-X\/overview"/);
  assert.match(html, /授权设计项目/);
  assert.match(html, /所属团队：外部设计公司/);
  assert.match(html, /aria-label="全部项目" aria-pressed="true"/);
  assert.match(html, /外部协作/);
  const sidebar = html.match(/<aside[\s\S]*?<\/aside>/)[0];
  assert.doesNotMatch(sidebar, /外部设计公司/);
  assert.doesNotMatch(html, /请选择团队|请先创建|团队管理|>创建项目</);
});

test('默认展示全部已授权项目，外部和团队筛选互不混淆，跨团队列表不提供团队内排序', () => {
  const archived = { ...internal, code: 'PROJECT-ARCHIVED', name: '已归档样例', status: 'archived' };
  const input = { teams: [ownTeam], projects: [internal, external, archived] };
  const all = renderWorkspace(input);
  assert.match(all, /href="\/projects\/PROJECT-A\/overview"/);
  assert.match(all, /href="\/projects\/PROJECT-X\/overview"/);
  assert.doesNotMatch(all, /调整项目顺序：|团队管理|PROJECT-ARCHIVED|已归档样例/);
  const externalOnly = renderWorkspace({ ...input, scope: '外部协作' });
  assert.match(externalOnly, /href="\/projects\/PROJECT-X\/overview"/);
  assert.doesNotMatch(externalOnly, /href="\/projects\/PROJECT-A\/overview"|团队管理|>创建项目</);
  const teamOnly = renderWorkspace({ ...input, scope: '查看团队项目：研发团队' });
  assert.match(teamOnly, /href="\/projects\/PROJECT-A\/overview"/);
  assert.doesNotMatch(teamOnly, /href="\/projects\/PROJECT-X\/overview"|PROJECT-ARCHIVED|已归档样例/);
  assert.match(teamOnly, /团队管理|>创建项目</);
  assert.match(teamOnly, /调整项目顺序：内部项目/);
});

test('团队查询失败不阻塞项目，项目失败提供重试且不伪装成空列表', () => {
  const teamFailed = renderWorkspace({ teamError: '团队请求失败' });
  assert.match(teamFailed, /授权设计项目|外部设计公司/);
  assert.match(teamFailed, /重新读取团队/);
  const projectsFailed = renderWorkspace({ projects: [], projectError: '项目请求失败' });
  assert.match(projectsFailed, /项目列表读取失败/);
  assert.match(projectsFailed, /重新读取项目/);
  assert.doesNotMatch(projectsFailed, /还没有可访问的项目/);
});

test('没有团队和项目时不要求先建团队，英语页面保留用户内容', () => {
  const empty = renderWorkspace({ projects: [] });
  assert.match(empty, /还没有可访问的项目/);
  assert.doesNotMatch(empty, /请选择团队|请先创建/);
  const english = renderWorkspace({ locale: 'en-US' });
  assert.match(english, /All projects/);
  assert.match(english, /External collaboration/);
  assert.match(english, /授权设计项目|外部设计公司/);
  assert.doesNotMatch(english, /外部协作|全部项目|所属团队：/);
});

test('项目接口保留安全团队上下文，旧接口缺字段时不猜测外部身份', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, data: [external, { ...internal, team_name: undefined, is_external: undefined }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const projects = await api.listProjects();
    assert.equal(projects[0].team_name, external.team_name);
    assert.equal(projects[0].is_external, true);
    assert.equal(projects[1].is_external, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('全部与外部视图可按项目角色打开编辑和仓库，弹窗不依赖选中团队', () => {
  const all = renderWorkspace({ teams: [ownTeam], projects: [internal, external], action: '编辑项目：内部项目' });
  assert.match(all, /role="dialog"/);
  assert.match(all, /id="edit-project-dialog-title"/);
  assert.match(all, /value="内部项目"/);
  const externalOwner = { ...external, role: 'owner' };
  const outside = renderWorkspace({ projects: [externalOwner], scope: '外部协作', action: '编辑项目：授权设计项目' });
  assert.match(outside, /value="授权设计项目"/);
  assert.match(outside, /<strong[^>]*>外部设计公司<\/strong>/);
  assert.doesNotMatch(outside, /团队管理|>创建项目</);
  const member = renderWorkspace();
  assert.doesNotMatch(member, /aria-label="编辑项目：授权设计项目"/);
  const repositories = renderWorkspace({ scope: '外部协作', action: '代码仓库：授权设计项目' });
  assert.match(repositories, /id="project-repositories-dialog-title"/);
});

test('旧接口的未知协作身份不误标外部，也不阻止直接进入项目', () => {
  const legacy = { ...external, is_external: undefined, team_name: undefined };
  const all = renderWorkspace({ projects: [legacy], teamError: 'offline' });
  assert.match(all, /href="\/projects\/PROJECT-X\/overview"/);
  const outside = renderWorkspace({ projects: [legacy], teamError: 'offline', scope: '外部协作' });
  assert.match(outside, /部分项目的协作身份暂时无法确认/);
  assert.doesNotMatch(outside, /暂无外部协作项目|href="\/projects\/PROJECT-X\/overview"/);
});

test('选择项目后可直达任务或带项目上下文的 Agent 接入，搜索结果不重排整组', () => {
  const input = { teams: [ownTeam], projects: [internal, { ...internal, code: 'PROJECT-B', name: '同步服务' }, external] };
  const html = renderWorkspace({ ...input, scope: '查看团队项目：研发团队', search: 'project-b' });
  assert.match(html, /href="\/projects\/PROJECT-B\/board"/);
  assert.match(html, /href="\/agent\/fleet\?project=PROJECT-B&amp;return=%2Fprojects%2FPROJECT-B%2Foverview&amp;drawer=connect"/);
  assert.doesNotMatch(html, /href="\/projects\/PROJECT-A|调整项目顺序：|授权设计项目/);
  assert.match(renderWorkspace({ ...input, search: '设计公司' }), /授权设计项目/);
  const none = renderWorkspace({ ...input, search: '未命中' });
  assert.match(none, /没有匹配的项目/);
  assert.match(none, /清除搜索/);
  assert.doesNotMatch(none, /还没有可访问的项目|TEAMS &amp; PROJECTS/);
});

test('新账号可建立团队或请负责人授权，团队成员看到符合权限的下一步', () => {
  const first = renderWorkspace({ projects: [] });
  assert.match(first, /创建第一个团队/);
  assert.match(first, /请项目负责人/);
  assert.match(first, /\/agent\/fleet\?return=%2Fteams&amp;drawer=connect/);
  for (const role of ['member', 'viewer']) {
    const member = renderWorkspace({ projects: [], teams: [{ ...ownTeam, role }], scope: '查看团队项目：研发团队' });
    assert.doesNotMatch(member, />创建项目</);
    assert.match(member, /请团队负责人/);
  }
  const owner = renderWorkspace({ projects: [], teams: [ownTeam], scope: '查看团队项目：研发团队', action: '创建项目' });
  assert.match(owner, /创建后进入项目首页/);
  assert.match(owner, /name="project-name"/);
  const en = renderWorkspace({ projects: [], locale: 'en-US' });
  assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
});

test('首次进入以创建和加入取代空列表，账号和继续按钮只在两个查询均确认为空时出现', () => {
  const first = renderWorkspace({ projects: [] });
  assert.match(first, /加入已有项目/);
  assert.match(first, /new-colleague/);
  assert.match(first, /刷新项目列表/);
  assert.doesNotMatch(first, /项目范围|外部协作|0 个项目|0 个团队|name="project-name"/);
  const next = renderWorkspace({ projects: [], action: '创建第一个团队' });
  assert.match(next, /name="team-name"/);
  assert.match(next, /创建团队并继续/);
  assert.doesNotMatch(next, /name="project-name"/);
  for (const options of [{ projects: [], teamError: 'Teams failed' }, { projects: [], projectError: 'Projects failed' },
      { projects: [], teams: [ownTeam] }, { projects: [external] }]) {
    assert.doesNotMatch(renderWorkspace(options), /加入已有项目|new-colleague|创建团队并继续/);
  }
  const english = renderWorkspace({ projects: [], locale: 'en-US' });
  assert.match(english, /Join an existing project/);
  assert.match(english, /new-colleague/);
});

test('仓库弹窗共用项目权限，复制前指明本机绑定，归档与无效编码不会生成检出命令', async () => {
  const { ProjectRepositoriesDialog } = await vite.ssrLoadModule('/src/ProjectRepositoriesDialog.tsx');
  const client = new QueryClient();
  client.setQueryData(['project-repositories', internal.code], [
    { code: 'REPO-A', name: 'Web', status: 'active', remote_url: 'https://example.test/web.git' },
    { code: 'REPO-B', name: 'Old', status: 'archived', remote_url: 'https://example.test/old.git' },
    { code: 'bad code', name: 'Import', status: 'active', remote_url: 'https://example.test/x.git' },
  ]);
  const dialog = role => renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ProjectRepositoriesDialog, { project: { ...internal, role }, onClose() {} })));
  try {
    const owner = dialog('owner');
    assert.match(owner, /新增代码仓库/);
    assert.match(owner, /启用仓库/);
    const member = dialog('member');
    assert.doesNotMatch(member, /新增代码仓库|启用仓库|>归档</);
    assert.match(member, /tsp project bind PROJECT-A/);
    assert.match(member, /tsp repository clone REPO-A/);
    assert.doesNotMatch(member, /tsp repository clone (?:REPO-B|bad)/);
    assert.match(member, /tsp repository attach/);
    i18n.setLocale('en-US', false);
    const english = dialog('owner');
    assert.ok(english.includes(internal.name));
    assert.doesNotMatch(english.replaceAll(internal.name, ''), /[\u4e00-\u9fff]/);
  } finally { client.clear(); i18n.setLocale('zh-CN', false); }
});

test('切换团队或团队从列表移除后，旧的成员管理和新建项目都不会在另一团队复用', () => {
  const other = { ...ownTeam, code: 'TEAM-B', name: '市场团队' };
  for (const action of ['团队管理', '创建项目']) {
    const input = { teams: [ownTeam, other], projects: [], scope: '查看团队项目：研发团队', action };
    assert.match(renderWorkspace(input), /role="dialog"/);
    for (const steps of [
      ['查看团队项目：市场团队'],
      ['查看团队项目：市场团队', '查看团队项目：研发团队'],
      [client => client.setQueryData(['teams'], [other]), client => client.setQueryData(['teams'], [ownTeam, other])],
    ]) {
      assert.doesNotMatch(renderWorkspace({ ...input, steps }), /role="dialog"/);
    }
    assert.match(renderWorkspace({ ...input, steps: ['查看团队项目：市场团队', action] }), /role="dialog"[^]*?市场团队/);
  }
});

const teammate = { code: 'U1', display_name: 'Avery', role: 'member' };
const candidate = { code: 'U2', display_name: 'Reese' };
function setUpTeam(client, { users = [teammate, candidate], failed = [] } = {}) {
  client.setQueryData(['team-members', ownTeam.code], [teammate]);
  client.setQueryData(['user-directory'], users);
  client.setQueryData(['ownership-transfers'], []);
  client.setQueryData(['team-projects-governance', ownTeam.code], []);
  for (const key of failed) {
    client.getQueryCache().find({ queryKey: key, exact: true }).setState({ status: 'error', error: new Error('Offline') });
  }
}

test('加载失败的成员与目录隐藏失效选项，允许在原处重试，空目录才提示开通账号', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    i18n.setLocale(locale, false);
    const team = { ...ownTeam, name: 'Tide' };
    const input = { teams: [team], projects: [], locale, scope: i18n.t('查看团队项目：{name}', { name: team.name }), action: i18n.t('团队管理') };
    const show = options => renderWorkspace({ ...input, setup: client => setUpTeam(client, options) });
    const empty = show({ users: [teammate] });
    assert.match(empty, /没有可添加的账号|No accounts are available/);
    assert.match(empty, />重试<|>Retry</);
    const failed = show({ failed: [['team-members', ownTeam.code], ['user-directory'], ['team-projects-governance', ownTeam.code]] });
    assert.doesNotMatch(failed, /没有可添加的账号|No accounts are available|>Avery<|>Reese<|>移出<|>Remove</);
    assert.equal((failed.match(/>重试<|>Retry</g) ?? []).length, 2);
    assert.match(failed, /disabled=""[^>]*>(?:添加成员|Add member)</);
    if (locale === 'en-US') assert.doesNotMatch(failed + empty, /[\u4e00-\u9fff]/);
  }
});

test('成员与管理员权限单独生效，失去权限后不继续使用之前的操作', () => {
  const input = { teams: [ownTeam], projects: [], scope: '查看团队项目：研发团队', action: '团队管理', setup: setUpTeam };
  const readOnly = renderWorkspace({ ...input, teams: [{ ...ownTeam, capabilities: { manage: true, manage_members: false, manage_admins: false } }] });
  assert.match(readOnly, />团队信息<\/button>/);
  assert.doesNotMatch(readOnly, /新增团队成员|>移出<|设为管理员/);
  const admin = renderWorkspace({ ...input, steps: [client => client.setQueryData(['teams'], [{ ...ownTeam, role: 'admin' }])] });
  assert.doesNotMatch(admin, /<option value="admin"|设为管理员/);
  const reverted = renderWorkspace({ ...input, steps: [
    client => client.setQueryData(['teams'], [{ ...ownTeam, role: 'member' }]),
    client => client.setQueryData(['teams'], [ownTeam]),
  ] });
  assert.doesNotMatch(reverted, /role="dialog"/);
});

test('候选人失效、管理员降权或被移除成员的角色变化后，旧选择与确认都不会自动恢复', async () => {
  const { TeamManagementDialog } = await vite.ssrLoadModule('/src/TeamsWorkspace.tsx');
  for (const event of ['admin', 'directory', 'membership']) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    setUpTeam(client);
    const key = ['team-members', ownTeam.code];
    const current = { ...teammate, role: 'admin' };
    client.setQueryData(key, [current]);
    let step = 0;
    function Probe() {
      const [, refresh] = useState(0);
      const team = { ...ownTeam, capabilities: { manage: true, manage_members: true, manage_admins: !(step === 2 && event === 'admin') } };
      const nodes = elements(TeamManagementDialog({ team, onClose() {} }));
      const person = nodes.find(node => node.props.ariaLabel === '选择团队成员');
      const role = nodes.find(node => node.props['aria-label'] === '成员权限');
      const confirm = nodes.find(node => node.props.member?.code === current.code && node.props.onConfirm);
      if (step === 0) {
        person.props.onChange(candidate.code);
        role.props.onChange({ target: { value: 'admin' } });
        nodes.find(node => node.type === 'button' && node.props.children === '移出').props.onClick();
        step++;
      } else if (step === 1) {
        assert.ok(confirm);
        assert.equal(person.props.value, candidate.code);
        assert.equal(role.props.value, 'admin');
        if (event === 'directory') client.setQueryData(['user-directory'], []);
        if (event === 'membership') client.setQueryData(key, [teammate]);
        refresh(++step);
      } else if (step === 2) {
        setUpTeam(client);
        client.setQueryData(key, [current]);
        refresh(++step);
      } else {
        if (event !== 'directory') assert.ok(!confirm, '重新授权后不再次打开旧确认');
        if (event !== 'membership') {
          assert.equal(role.props.value, 'member');
          assert.equal(person.props.value, '');
          assert.ok(nodes.find(node => node.props.children === '添加成员').props.disabled);
        }
      }
      return null;
    }
    try {
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      assert.equal(step, 3);
    } finally { client.clear(); }
  }
});

test('添加成员按发起时的团队写入，离开团队后的回执不会刷新另一团队的成员', { timeout: 5000 }, async context => {
  const { TeamManagementDialog } = await vite.ssrLoadModule('/src/TeamsWorkspace.tsx');
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  setUpTeam(client);
  client.setQueryData(['team-members', 'TEAM-B'], []);
  const response = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push({ path, method: options.method, body: JSON.parse(options.body) });
    await response.promise;
    return Response.json({ ok: true, data: { ...candidate, role: 'admin' } });
  });
  const unsubscribe = client.getMutationCache().subscribe(({ mutation }) => {
    if (mutation?.state.status === 'success') complete.resolve();
    if (mutation?.state.status === 'error') complete.reject(mutation.state.error);
  });
  let step = 0;
  function Probe() {
    const nodes = elements(TeamManagementDialog({ team: ownTeam, onClose() {} }));
    if (step++ === 0) {
      nodes.find(node => node.props.ariaLabel === '选择团队成员').props.onChange(candidate.code);
      nodes.find(node => node.props['aria-label'] === '成员权限').props.onChange({ target: { value: 'admin' } });
    } else {
      const button = nodes.find(node => node.props.children === '添加成员');
      assert.equal(button.props.disabled, false);
      nodes.find(node => node.type === 'form' && elements(node).includes(button)).props.onSubmit({ preventDefault() {} });
    }
    return null;
  }
  try {
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
    assert.equal(client.getMutationCache().getAll().length, 1);
    response.resolve();
    await complete.promise;
    assert.equal(calls.length, 1);
    assert.match(calls[0].path, /\/teams\/TEAM-A\/members$/);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { user_code: candidate.code, role: 'admin' });
    assert.equal(client.getQueryState(['team-members', ownTeam.code]).isInvalidated, true);
    assert.equal(client.getQueryState(['team-members', 'TEAM-B']).isInvalidated, false);
  } finally { response.resolve(); unsubscribe(); client.clear(); }
});

test('项目编辑取当前能力，项目被撤回时编辑和仓库都关闭，再次授权不会重开', () => {
  const input = { teams: [ownTeam], projects: [internal] };
  const projects = news => client => client.setQueryData(['projects', 'all', api.currentPrincipalCode()], news);
  const edit = (steps = []) => renderWorkspace({ ...input, action: '编辑项目：内部项目', steps });
  assert.match(edit(), /归档项目/);
  const admin = edit([projects([{ ...internal, role: 'admin' }])]);
  assert.match(admin, /id="edit-project-dialog-title"/);
  assert.doesNotMatch(admin, /归档项目/);
  assert.doesNotMatch(edit([projects([{ ...internal, role: 'member' }]), projects([internal])]), /role="dialog"/);
  for (const action of ['编辑项目：内部项目', '代码仓库：内部项目']) {
    const html = renderWorkspace({ ...input, action, steps: [projects([]), projects([internal])] });
    assert.doesNotMatch(html, /role="dialog"/);
  }
});

test('团队或项目暂时无法同步时保留表单，可在弹窗中重试，明确失去权限才收起', () => {
  for (const create of [true, false]) {
    const key = create ? ['teams'] : ['projects', 'all', api.currentPrincipalCode()];
    const render = error => renderWorkspace({
      teams: [ownTeam], projects: [internal], scope: '查看团队项目：研发团队',
      action: create ? '创建项目' : '编辑项目：内部项目',
      steps: [client => client.getQueryCache().find({ queryKey: key, exact: true }).setState({ status: 'error', error })],
    });
    const offline = render(new TypeError('Offline'));
    const dialog = offline.slice(offline.indexOf('role="dialog"'));
    assert.match(dialog, /重新同步/);
    assert.match(dialog, /<button[^>]*disabled=""[^>]*>(创建项目|保存修改|保存更改)<\/button>/);
    assert.doesNotMatch(render(new Error('permission denied')), /role="dialog"/);
  }
});

test('团队身份临时无法同步时保留管理面板并阻止操作，明确撤权后关闭管理', () => {
  const show = error => renderWorkspace({
    teams: [ownTeam], projects: [internal], scope: '查看团队项目：研发团队', action: '团队管理', setup: setUpTeam,
    steps: [client => client.getQueryCache().find({ queryKey: ['teams'], exact: true }).setState({ status: 'error', error })],
  });
  const offline = show(new TypeError('connection unavailable'));
  assert.match(offline, /id="team-management-dialog-title"[^]*?重新同步[^]*?<fieldset[^>]*disabled=""/);
  assert.doesNotMatch(show(new Error('permission denied')), /role="dialog"/);
});

test('代码仓库编辑跨临时断线保留草稿，角色撤回、仓库归档和服务拒绝后清掉旧确认', async () => {
  const { ProjectRepositoriesDialog } = await vite.ssrLoadModule('/src/ProjectRepositoriesDialog.tsx');
  const row = { code: 'REPO', name: 'Web', status: 'active', remote_url: 'https://example.test/front.git', project_code: internal.code };
  for (const change of ['offline', 'project', 'loss', 'archived', 'forbidden']) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const key = ['project-repositories', internal.code];
    client.setQueryData(key, [row]);
    let step = 0;
    function Probe() {
      const [, rerender] = useState(0);
      const tree = ProjectRepositoriesDialog({ project: internal, onClose() {}, retry: step === 3 && change === 'project' ? () => {} : undefined });
      const nodes = elements(tree);
      const button = text => nodes.find(node => node.type === 'button' && node.props.children === text);
      if (step === 0) {
        button('编辑').props.onClick();
        step++;
      } else if (step === 1) {
        nodes.find(node => node.type === 'input' && node.props.value === row.name).props.onChange({ target: { value: 'Unsent' } });
        button('归档').props.onClick();
        step++;
      } else if (step === 2) {
        assert.ok(button('确认归档'));
        if (change === 'loss') client.setQueryData(key, [{ ...row, can_manage: false }]);
        if (change === 'archived') client.setQueryData(key, [{ ...row, status: 'archived' }]);
        if (change === 'offline' || change === 'forbidden') client.getQueryCache().find({ queryKey: key }).setState({
          status: 'error', error: change === 'offline' ? new TypeError('Offline') : new Error('Forbidden'),
        });
        rerender(++step);
      } else if (step === 3 && ['loss', 'archived', 'forbidden'].includes(change)) {
        client.setQueryData(key, [row]);
        rerender(++step);
      }
      return tree;
    }
    try {
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      assert.doesNotMatch(html, /确认归档/);
      if (change === 'offline' || change === 'project') {
        assert.match(html, /重新同步[^]*?<fieldset[^>]*disabled=""[^]*?value="Unsent"/);
      } else if (change === 'loss' || change === 'forbidden') assert.doesNotMatch(html, /Unsent/);
    } finally { client.clear(); }
  }
});

test('项目列表刷新短暂失败时仍能从团队页就地重试仓库草稿', () => {
  const key = ['projects', 'all', api.currentPrincipalCode()];
  const html = renderWorkspace({
    teams: [ownTeam], projects: [internal], action: '代码仓库：内部项目',
    setup: client => client.setQueryData(['project-repositories', internal.code], []),
    steps: [client => client.getQueryCache().find({ queryKey: key, exact: true }).setState({ status: 'error', error: new TypeError('Offline') })],
  });
  assert.match(html, /id="project-repositories-dialog-title"[^]*?重新同步[^]*?<fieldset[^>]*disabled=""/);
});

test('团队管理先显示成员，资料和项目按需展开，转移提醒不因分组遗漏', async () => {
  const { TeamManagementDialog } = await vite.ssrLoadModule('/src/TeamsWorkspace.tsx');
  function show(team, panel, pending, failed = []) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    setUpTeam(client, { failed });
    if (pending) client.setQueryData(['ownership-transfers'], [{
      code: 'T-1', scope: 'team', scope_code: team.code, status: 'pending', target_user_code: api.currentPrincipalCode(),
      initiated_by_code: 'A', expires_at: '2099-10-10T00:00:00Z',
    }]);
    let clicked = false;
    function Probe() {
      const tree = TeamManagementDialog({ team, onClose() {} });
      const nav = elements(tree).filter(node => node.type === 'button' && typeof node.props['aria-pressed'] === 'boolean');
      assert.equal(nav.length, team.role === 'owner' ? 3 : 2);
      const current = clicked ? panel : '团队成员';
      assert.equal(nav.find(node => node.props['aria-pressed']).props.children, i18n.t(current));
      if (panel && !clicked) {
        clicked = true;
        nav.find(node => node.props.children === i18n.t(panel)).props.onClick();
      }
      return tree;
    }
    try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe))); }
    finally { client.clear(); }
  }
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      i18n.setLocale(locale, false);
      const team = { ...ownTeam, name: 'Tide' };
      const home = show(team);
      assert.ok(home.indexOf(i18n.t('新增团队成员')) < home.indexOf('Avery'));
      assert.doesNotMatch(home, /保存名称|Save name|发起所有权转移|Transfer ownership/);
      const info = show(team, '团队信息');
      assert.ok(info.includes(i18n.t('保存名称')) && info.includes(i18n.t('发起所有权转移')));
      assert.ok(!info.includes(i18n.t('新增团队成员')));
      const projects = show(team, '项目归属');
      for (const html of [home, info, projects]) assert.match(html, /role="dialog"[^>]* h-\[min\(94dvh,45rem\)\]/);
      const failedProjects = show(team, '项目归属', false, [['team-projects-governance', ownTeam.code]]);
      assert.ok(failedProjects.includes('Offline') && failedProjects.includes(i18n.t('重试')));
      const limited = show({ ...team, capabilities: { manage: true, manage_members: false } }, '团队信息');
      assert.ok(limited.includes(i18n.t('保存名称')));
      assert.ok(projects.includes(i18n.t('此团队暂无项目。')));
      const invited = show({ ...team, role: 'member' }, undefined, true);
      assert.ok(invited.includes(i18n.t('接受转移')));
      assert.ok(!invited.includes(i18n.t('新增团队成员')));
      if (locale === 'en-US') assert.doesNotMatch(home + info + projects + invited, /[\u4e00-\u9fff]/);
    }
  } finally { i18n.setLocale('zh-CN', false); }
});

test('仓库编辑基于打开时的版本，收到新版本后合并草稿再提交，归档确认不能随新版本移动', async t => {
  const { ProjectRepositoriesDialog } = await vite.ssrLoadModule('/src/ProjectRepositoriesDialog.tsx');
  const { DraftChanges } = await vite.ssrLoadModule('/src/DraftChanges.tsx');
  const key = ['project-repositories', internal.code];
  const before = { code: 'REPO', project_code: internal.code, name: 'Web', default_branch: 'main', remote_url: 'https://example.test/front.git',
    purpose: 'web', status: 'active', updated_at: '2026-11-01T01:00:00.000Z' };
  const latest = { ...before, default_branch: 'next', updated_at: '2026-11-01T02:00:00.000Z' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/repositories/REPO');
    calls.push(JSON.parse(options.body));
    return Response.json({ ok: true, data: { ...latest, repository_code: 'REPO' } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  t.after(() => client.clear());
  client.setQueryData(key, [before]);
  let step = 0;
  function Probe() {
    const [, refresh] = useState(0);
    const tree = ProjectRepositoriesDialog({ project: internal, onClose() {} });
    const all = elements(tree);
    const button = label => all.find(node => node.type === 'button' && node.props.children === label);
    const submit = () => all.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    if (step === 0) button('编辑').props.onClick();
    if (step === 1) {
      all.find(node => node.type === 'input' && node.props.value === 'Web').props.onChange({ target: { value: 'New name' } });
      button('归档').props.onClick();
    }
    if (step === 2) {
      assert.ok(button('确认归档'));
      client.setQueryData(key, [latest]);
    }
    if (step === 3) {
      assert.equal(button('确认归档'), undefined);
      assert.equal(button('保存修改').props.disabled, true);
      submit();
      const comparison = all.find(node => node.type === DraftChanges).props;
      assert.equal(comparison.base.default_branch, 'main');
      assert.equal(comparison.latest.default_branch, 'next');
      assert.equal(comparison.draft.name, 'New name');
      comparison.onMerge({ ...comparison.draft, default_branch: 'next' });
    }
    if (step === 4) {
      assert.equal(button('保存修改').props.disabled, false);
      submit();
    }
    if (step < 4) refresh(++step);
    return tree;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ name: 'New name', expected_updated_at: latest.updated_at }]);
});
