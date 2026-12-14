import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, workspace, plugins, skills, routing, i18n;
before(async () => {
  vite = await createSsrServer();
  [workspace, plugins, skills, routing, i18n] = await Promise.all([
    'AgentWorkspace.tsx', 'PluginWorkbench.tsx', 'SkillsWorkbench.tsx', 'workspaceRouting.ts', 'i18n.ts',
  ].map(file => vite.ssrLoadModule('/src/' + file)));
});
after(async () => vite?.close());
afterEach(() => i18n.setLocale('zh-CN', false));

const context = { projectCode: 'P', teamCode: 'T', agentReturnPath: '/projects/P/documents?document=D' };
const project = { code: 'P', name: 'Payments', status: 'active', team_code: 'T' };
const list = (items = [], can_create = false) => ({ pages: [{ items, can_create, next_cursor: null }], pageParams: [undefined] });
const marketKey = ['plugins', 'U', 'list', 'platform', undefined, '', '', false];
const hosted = {
  manifest: { version: '1.2.3', artifacts: [{ host: 'codex', filename: 'release.zip', size_bytes: 230, sha256: 'c'.repeat(64),
    installation_instructions: 'Install the signed local bundle.' }] },
  downloads: { codex: '/downloads/release.zip' },
};

function render(component, props, entries) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, data] of entries) client.setQueryData(key, data);
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component, props))); }
  finally { client.clear(); }
}
function page(agentTab, entries) {
  return render(workspace.AgentWorkspace, { route: { ...context, view: 'agent', agentTab }, user: { code: 'U' }, guideProject: project },
    [[['projects', 'agent', 'U'], [project]], [['teams'], [{ code: 'T', name: 'Design' }]], ...entries]);
}
const link = path => 'href="' + path.replaceAll('&', '&amp;') + '"';

test('the skills library offers real next actions when empty and carries the active workspace to agents and plugins', () => {
  const html = page('skills', [[['skills', 'catalog', 'platform'], []]]);
  assert.match(html, /<h1[^>]*>技能库<\/h1>/);
  assert.match(html, /暂无平台内置技能/);
  assert.match(html, /查看自建技能/);
  assert.match(html, /查看共享技能/);
  assert.match(html, /为 Agent 装备技能/);
  assert.ok(html.includes(link(routing.agentFleetWorkspacePath(context, { panel: 'equipment' }))));
  assert.ok(html.includes(link(routing.pluginWorkspacePath(context, { view: 'market' }))));
  assert.doesNotMatch(html, /从列表选择技能|新建技能包/);
});

test('the market presents a real collaboration release without a blank detail or invented host packages', () => {
  const html = page('plugins', [[marketKey, list()], [['plugins', 'U', 'collab-bundle'], hosted]]);
  assert.match(html, /<h1[^>]*>插件市场<\/h1>/);
  assert.ok(html.includes(link(routing.agentWorkspacePath('skills', context))));
  assert.ok(html.includes(link(routing.pluginWorkspacePath(context, { view: 'my' }))));
  assert.ok(html.includes(link(routing.pluginWorkspacePath(context, { view: 'project' }))));
  assert.match(html, /下载 Codex 插件/);
  assert.match(html, /Install the signed local bundle/);
  assert.match(html, /href="\/api\/downloads\/release.zip" download="release.zip"/);
  assert.doesNotMatch(html, /下载 Claude Code 插件|下载 DSH 插件|从列表选择一个插件|暂无匹配插件/);
});

test('plugin-to-skill and skill-to-plugin details retain the project, team and return destination', () => {
  const release = { revision: 3, status: 'published', name: 'Diagram Design', version: '3.0.0',
    description: 'Diagram helper', created_at: '2026-10-10T00:00:00Z', targets: [] };
  const record = { code: 'P1', scope_type: 'platform', kind: 'virtual', skill_code: 'S1', selected_revision: 3, release };
  const market = render(plugins.PluginWorkbench, { accountCode: 'U', view: 'market', projectCode: 'P', libraryContext: context }, [
    [marketKey, list([record])], [['plugins', 'U', 'collab-bundle'], hosted],
    [['plugins', 'U', 'detail', 'market', undefined, 'P1'], { ...record, versions: [release] }],
  ]);
  assert.ok(market.includes(link(routing.agentWorkspacePath('skills', context) + '&skill_view=platform&skill=S1')));
  const skill = { code: 'S1', name: 'diagram-design', scope_type: 'platform', scope_code: 'platform', current_revision: 1,
    available_revisions: [1], revisions: [{ revision: 1, name: 'diagram-design', published_at: '2026-10-10T00:00:00Z',
      created_at: '2026-10-10T00:00:00Z', files: [{ path: 'SKILL.md', content_base64: Buffer.from('Guide').toString('base64') }] }], shares: [] };
  const reader = render(skills.SkillContentReader, { skill, libraryContext: context, busy: false }, []);
  assert.ok(reader.includes(link(routing.pluginWorkspacePath(context, { view: 'market', skillCode: 'S1' }))));
});

test('library headings, filters, messages and empty states follow the active language', () => {
  for (const file of ['ResourceLibrary.tsx', 'PluginWorkbench.tsx', 'SkillsWorkbench.tsx']) {
    const src = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
    for (const match of src.matchAll(/'([^'\n]*[\u4e00-\u9fff][^'\n]*)'/g)) assert.ok(i18n.englishMessages[match[1]], match[1]);
  }
  i18n.setLocale('en-US', false);
  const html = page('skills', [[['skills', 'catalog', 'platform'], []]]);
  assert.match(html, /Equip an agent/);
  assert.match(html, /No built-in skills yet/);
  assert.doesNotMatch(html, /[\u4e00-\u9fff]/u);
});

test('only a published skill offers equipment, and its reader hides complete metadata only in the rendered entry point', () => {
  const code = '0D1AGRAMD351GN000001';
  const markdown = '---\r\nname: diagram-design\r\ndescription: >\r\n  SKILL_HEADER_VALUE\r\n---\r\n# Actual instructions';
  const make = (text, path = 'SKILL.md', published = true) => ({
    skill: { code, name: 'diagram-design', scope_type: 'platform', published_revision: published ? 1 : null, current_revision: 1,
      available_revisions: published ? [1] : [], revisions: [{ revision: 1, name: 'diagram-design', description: 'Long description. '.repeat(20),
        published_at: published ? '2026-10-10T00:00:00Z' : null, created_at: '2026-10-10T00:00:00Z',
        files: [{ path, content_base64: Buffer.from(text).toString('base64') }] }], shares: [] },
    libraryContext: context, busy: false,
  });
  const html = render(skills.SkillContentReader, make(markdown), []);
  assert.match(html, /Actual instructions/);
  assert.match(html, /展开描述/);
  const target = routing.agentFleetWorkspacePath(context, { panel: 'equipment', skillCode: code, skillRevision: 1 });
  assert.match(target, /&revision=1$/);
  assert.ok(html.includes(link(target)));
  const oldVersion = make(markdown);
  oldVersion.skill.revisions.unshift({ ...oldVersion.skill.revisions[0], revision: 2 });
  oldVersion.skill.current_revision = 2;
  oldVersion.initialRevision = 1;
  assert.ok(render(skills.SkillContentReader, oldVersion, []).includes(link(target)));
  assert.doesNotMatch(html, /SKILL_HEADER_VALUE/);
  assert.doesNotMatch(render(skills.SkillContentReader, make(markdown, 'SKILL.md', false), []), /装备此技能/);
  assert.match(render(skills.SkillContentReader, make(markdown, 'README.md'), []), /SKILL_HEADER_VALUE/);
  assert.match(render(skills.SkillContentReader, make('---\nSKILL_HEADER_VALUE\n---\n# Text'), []), /SKILL_HEADER_VALUE/);
  const elements = node => Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : [];
  function SourceView() {
    const [opened, setOpened] = useState(false);
    const view = skills.SkillContentReader(make(markdown));
    if (!opened) {
      elements(view).find(node => node.type === 'button' && node.props.children === '查看源码').props.onClick();
      setOpened(true);
    }
    return view;
  }
  assert.match(render(SourceView, {}, []), /SKILL_HEADER_VALUE/);
});
