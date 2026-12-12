import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';

let vite, routing, switching, PluginWorkbench, pluginApi;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false },
  });
  [routing, switching, { PluginWorkbench }, pluginApi] = await Promise.all([
    'workspaceRouting.ts', 'projectSwitching.ts', 'PluginWorkbench.tsx', 'pluginsApi.ts',
  ].map(name => vite.ssrLoadModule('/src/' + name)));
});
after(async () => vite?.close());

const codex = {
  host: 'codex', filename: 'diagram-design.zip', size_bytes: 123, sha256: 'd'.repeat(64),
  installation_instructions: 'codex plugin add diagram-design@team-synergy-diagram-design',
  source_url: null, verified: true, host_version: '0.145.0',
};
const release = {
  revision: 3, status: 'published', name: 'Diagram Design', version: '2.6.192',
  description: 'Create readable diagrams', created_at: '2026-12-03T00:00:00Z',
  published_at: '2026-12-03T00:00:00Z', can_edit: false, targets: [codex],
};
const published = {
  code: '0D1AGRAMD351GN000001', scope_type: 'platform', kind: 'hosted', skill_code: 'SKILL1',
  archived: false, current_revision: 3, selected_revision: 3, saved: false, saved_revision: null,
  can_edit: false, can_review: false, can_archive: false, release,
};

const collabPath = '/plugins/platform/team-synergy-collab';
const collabArtifacts = ['codex', 'claudecode', 'dsh'].map(host => ({
  host, filename: `team-synergy-collab-${host}.${host === 'dsh' ? 'tgz' : 'zip'}`,
  installation_instructions: 'Use /inbox', sha256: 'a'.repeat(64), size_bytes: 512,
}));
const collabBundle = {
  manifest: { plugin: 'team-synergy-collab', version: '1.0.0', artifacts: collabArtifacts },
  downloads: Object.fromEntries(collabArtifacts.map(({ host }) => [host, `${collabPath}/targets/${host}/download`])),
};

function render(props, record, versions = record?.release ? [record.release] : [], nextCursor = null, detailRecord = record) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const scopes = { market: 'platform', my: 'personal', project: 'project' };
  const scope = scopes[props.view];
  const project = scope === 'project' ? props.projectCode : undefined;
  client.setQueryData(['plugins', 'U', 'collab-bundle'], collabBundle);
  client.setQueryData(['plugins', 'U', 'list', scope, project, '', props.initialSkillCode ? 'Diagram Design' : '', props.administration ?? false], {
    pages: [{ items: record ? [record] : [], can_create: false, next_cursor: nextCursor }], pageParams: [undefined],
  });
  if (detailRecord) client.setQueryData(['plugins', 'U', 'detail', props.view, project, detailRecord.code], { ...detailRecord, versions });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(PluginWorkbench, { accountCode: 'U', ...props })));
  } finally {
    client.clear();
  }
}

test('plugin details survive login and a project switch clears the former selection', () => {
  const path = routing.pluginWorkspacePath({ projectCode: 'P1' }, { view: 'project', code: published.code, revision: 3 });
  const route = routing.parseWorkspacePath(path);
  assert.deepEqual(route, { view: 'agent', agentTab: 'plugins', projectCode: 'P1', pluginView: 'project', pluginCode: published.code, pluginRevision: 3 });
  assert.equal(routing.workspacePathAfterLogin('https://example.test' + path, false), path);
  assert.equal(switching.projectSwitchPath(route, 'P2'), '/agent/plugins?project=P2&view=project');
  assert.equal(routing.workspacePathAfterLogin('https://example.test/admin/plugins', true), '/admin/plugins');
  assert.equal(routing.parseWorkspacePath('/admin/plugins').adminTab, 'plugins');
  assert.equal(routing.parseWorkspacePath('/agent/plugins?plugin=duplicate&plugin=ignored').pluginCode, undefined);
});

test('market shows the fixed hosted download and linked built-in skill', () => {
  const html = render({ view: 'market', initialSkillCode: 'SKILL1' }, published);
  assert.ok(html.includes('Diagram Design'));
  assert.ok(html.includes('/api/plugins/' + published.code + '/versions/3/targets/codex/download'));
  assert.ok(html.includes('/agent/skills?skill_view=platform&amp;skill=SKILL1'));
  assert.ok(html.includes('收藏此版本'));
  assert.doesNotMatch(html, /发布版本|上传安装包|下架插件/);
});

test('an empty plugin market offers all three collaboration archives directly from release metadata', async t => {
  const request = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api' + collabPath);
    return Response.json({ ok: true, data: collabBundle });
  });
  assert.deepEqual(await pluginApi.getCollabPluginBundle(), collabBundle);
  assert.equal(request.mock.callCount(), 1);
  const html = render({ view: 'market' });
  assert.match(html, /Team Synergy 协作插件/);
  assert.match(html, /1\.0\.0/);
  for (const artifact of collabArtifacts) {
    assert.ok(html.includes(`href="/api${collabBundle.downloads[artifact.host]}" download="${artifact.filename}"`));
    assert.ok(html.includes(`下载 ${pluginApi.pluginHostLabels[artifact.host]} 插件`));
  }
  assert.doesNotMatch(render({ view: 'my' }), /team-synergy-collab/);
  assert.doesNotMatch(render({ view: 'project', projectCode: 'P1' }), /team-synergy-collab/);
});

test('project review and platform-source submission expose their own actions', () => {
  const projectRecord = {
    ...published, scope_type: 'project', project_code: 'P1', can_edit: true, can_review: true, can_archive: true,
    release: { ...release, status: 'pending', can_edit: false, submitted_by_name: '成员小李' },
  };
  const reviewed = render({ view: 'project', projectCode: 'P1' }, projectRecord);
  assert.match(reviewed, /审核通过并发布/);
  assert.match(reviewed, /退回版本/);
  assert.match(reviewed, /提交人 成员小李/);
  assert.doesNotMatch(reviewed, /下载安装包|审核人/);

  const approved = render({ view: 'project', projectCode: 'P1' }, {
    ...projectRecord,
    release: { ...projectRecord.release, status: 'published', reviewed_by_name: '项目管理员' },
  });
  assert.match(approved, /提交人 成员小李/);
  assert.match(approved, /审核人 项目管理员/);

  const prototype = {
    ...projectRecord, can_review: false, can_archive: false,
    release: { ...projectRecord.release, status: 'draft', source_plugin_code: 'SOURCE' },
  };
  const frozen = render({ view: 'project', projectCode: 'P1' }, prototype);
  assert.match(frozen, /提交审核/);
  assert.doesNotMatch(frozen, /审核通过并发布|上传安装包/);
});

test('a disappeared saved or pinned revision gives no download for a different version', () => {
  const stale = render({ view: 'my' }, { ...published, saved: true, release: null });
  assert.match(stale, /此收藏的来源已失去访问权限/);
  assert.match(stale, /移除收藏/);
  assert.doesNotMatch(stale, /Diagram Design|下载安装包/);
  const withdrawn = render({ view: 'market', initialCode: published.code, initialRevision: 2 }, published);
  assert.match(withdrawn, /插件版本不可用/);
  assert.match(withdrawn, /查看可用版本/);
  assert.doesNotMatch(withdrawn, /\/download/);
});

test('virtual plugin sources only link to HTTP(S), with unknown host compatibility shown', () => {
  const virtual = { ...published, kind: 'virtual', release: { ...release, source_url: 'https://plugins.example/guide', targets: [] } };
  const html = render({ view: 'market' }, virtual);
  assert.match(html, /href="https:\/\/plugins\.example\/guide"/);
  assert.match(html, /宿主兼容性未知/);
  assert.doesNotMatch(html, /下载安装包/);
  for (const invalid of ['javascript:alert(1)', '/external', 'https://name:password@example.test']) {
    assert.equal(pluginApi.safePluginExternalUrl(invalid), undefined);
  }
});

test('plugin upload sends original bytes with octet-stream and a canonical filename', async t => {
  const file = new File([new Uint8Array([2, 3, 5, 7])], 'sample.zip');
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/plugins/' + published.code + '/versions/3/targets/codex/upload');
    assert.equal(init.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(init.headers.get('X-Plugin-Filename'), 'sample.zip');
    assert.deepEqual(new Uint8Array(await init.body.arrayBuffer()), new Uint8Array([2, 3, 5, 7]));
    return Response.json({ ok: true, data: {} });
  });
  await pluginApi.uploadPluginFile(published.code, 3, 'codex', file);
  assert.equal(mock.mock.callCount(), 1);
  await assert.rejects(() => pluginApi.uploadPluginFile(published.code, 3, 'dsh', file), /tgz/);
  assert.equal(mock.mock.callCount(), 1);
});

test('plugin catalog paging preserves host and search filters', async t => {
  assert.match(render({ view: 'market' }, published, [release], published.code), /加载更多插件/);
  const request = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, '/api/plugins?scope=project&project_code=P1&host=dsh&cursor=NEXT&q=search');
    return Response.json({ ok: true, data: { items: [], can_create: false, next_cursor: null } });
  });
  await pluginApi.listPlugins('project', 'P1', 'dsh', 'search', undefined, false, 'NEXT');
  assert.equal(request.mock.callCount(), 1);
});

test('a deep link does not expose a cached detail from a different project', () => {
  const elsewhere = { ...published, scope_type: 'project', project_code: 'P2' };
  const html = render({ view: 'project', projectCode: 'P1', initialCode: elsewhere.code }, undefined, [release], null, elsewhere);
  assert.match(html, /当前范围内无法访问此插件/);
  assert.doesNotMatch(html, /Diagram Design|下载安装包/);
});

test('market details and a saved personal revision use distinct queries and pin indicators', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.json({ ok: true, data: {} });
  });
  await pluginApi.getPlugin(published.code);
  await pluginApi.getPlugin(published.code, undefined, true);
  assert.deepEqual(calls, ['/api/plugins/' + published.code, '/api/plugins/' + published.code + '?view=personal']);

  const savedElsewhere = { ...published, saved: true, saved_revision: 2 };
  const html = render({ view: 'market' }, savedElsewhere);
  assert.match(html, /收藏此版本/);
  assert.match(html, /移除收藏/);
  assert.doesNotMatch(render({ view: 'market' }, { ...savedElsewhere, saved_revision: 3 }), /收藏此版本/);
});
