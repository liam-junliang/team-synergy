import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClientProvider } from '@tanstack/react-query';
import { createSsrServer } from './ssr-server.mjs';

let vite, api;
before(async () => {
  vite = await createSsrServer('silent');
  api = await vite.ssrLoadModule('/src/api.ts');
});
after(async () => { await vite?.close(); });

const project = 'PROJECT-A';
const base = '/api/projects/' + project;
const featurePath = '/api/features?project_code=' + project;
const ok = data => Response.json({ ok: true, data });

async function structureQueries(t, projectCode = project) {
  const { createWebQueryClient } = await vite.ssrLoadModule('/src/queryPolicy.ts');
  const { ProjectStructureWorkbench } = await vite.ssrLoadModule('/src/ProjectStructureWorkbench.tsx');
  const client = createWebQueryClient();
  t.after(() => client.clear());
  client.setQueryData(['project', projectCode], { code: projectCode, role: 'owner', status: 'active' });
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ProjectStructureWorkbench, { projectCode })));
  const read = name => {
    const queryKey = [name, projectCode];
    const { queryFn } = client.getQueryCache().find({ queryKey, exact: true }).options;
    return client.fetchQuery({ queryKey, queryFn, retry: false });
  };
  return { client, features: () => read('features'), modules: () => read('project-modules') };
}

test('module and feature observers share one project feature request and respect invalidation', async t => {
  const { client, modules, features } = await structureQueries(t);
  const requests = [];
  let name = 'Legacy';
  t.mock.method(globalThis, 'fetch', async path => {
    requests.push(path);
    if (path === base + '/modules') return ok([{ code: 'M1', name: 'Official', project_code: project }]);
    assert.equal(path, featurePath);
    return ok([{ code: 'F', project_code: project, module_name: name }, { code: 'A', project_code: project, module_code: 'M1', module_name: 'Old' }]);
  });
  const [items] = await Promise.all([modules(), features()]);
  assert.deepEqual(items.map(row => row.name).sort(), ['Legacy', 'Official']);
  assert.deepEqual(requests.sort(), [featurePath, base + '/modules']);
  await client.invalidateQueries({ queryKey: ['project-modules', project] });
  await modules();
  assert.equal(requests.filter(url => url === featurePath).length, 1);
  name = 'Updated';
  await client.invalidateQueries({ queryKey: ['features', project] });
  await client.invalidateQueries({ queryKey: ['project-modules', project] });
  const refreshed = await modules();
  assert.deepEqual(refreshed.map(row => row.name).sort(), ['Official', 'Updated']);
  assert.equal(requests.filter(url => url === featurePath).length, 2);
});

test('a cancelled module response cannot overwrite an optimistic order or launch another feature read', async t => {
  const { client, modules } = await structureQueries(t);
  const key = ['project-modules', project];
  const featureKey = ['features', project];
  const pending = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async path => {
    requests.push(path);
    return path === featurePath ? ok([]) : pending.promise;
  });
  const ordered = [{ code: 'M2', project_code: project }, { code: 'M1', project_code: project }];
  client.setQueryData(featureKey, [{ code: 'F2', project_code: project }, { code: 'F1', project_code: project }]);
  const cancelled = assert.rejects(modules(), /CancelledError/);
  await client.cancelQueries({ queryKey: key });
  client.setQueryData(key, ordered);
  pending.resolve(ok(ordered.slice().reverse()));
  await cancelled;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(client.getQueryData(key), ordered);
  assert.deepEqual(client.getQueryData(featureKey).map(row => row.code), ['F2', 'F1']);
  assert.deepEqual(requests, [base + '/modules']);
});

test('a feature read started by the module list respects cancellation before feature reordering', async t => {
  const { client, modules } = await structureQueries(t);
  const key = ['features', project];
  const original = [{ code: 'F1', project_code: project }, { code: 'F2', project_code: project }];
  const ordered = original.slice().reverse();
  const pending = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async path => {
    requests.push(path);
    return path === featurePath ? pending.promise : ok([]);
  });
  client.setQueryData(key, original);
  await client.invalidateQueries({ queryKey: key });
  const reading = modules();
  await client.cancelQueries({ queryKey: key });
  client.setQueryData(key, ordered);
  pending.resolve(ok(original));
  await reading;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.sort(), [featurePath, base + '/modules']);
  assert.deepEqual(client.getQueryData(key), ordered);
});

test('module lookups isolate project and session caches and ignore foreign records', async t => {
  const { projectModulesQuery } = await vite.ssrLoadModule('/src/projectModulesQuery.ts');
  const first = await structureQueries(t);
  const second = await structureQueries(t);
  let account = 'Owner';
  const featureReads = [];
  t.mock.method(globalThis, 'fetch', async path => {
    if (path.endsWith('/modules')) return ok([{ code: 'X', name: 'Private', project_code: 'FOREIGN' }]);
    const scope = new URL(path, 'http://localhost').searchParams.get('project_code');
    featureReads.push(scope);
    return ok([{ code: 'F', project_code: scope, module_name: account + ' ' + scope },
      { code: 'H', project_code: 'FOREIGN', module_name: 'Private' }]);
  });
  const [a, b] = await Promise.all([first.modules(), first.client.fetchQuery(projectModulesQuery('PROJECT-B'))]);
  assert.deepEqual(a.map(item => item.name), ['Owner PROJECT-A']);
  assert.deepEqual(b.map(item => item.name), ['Owner PROJECT-B']);
  account = 'Member';
  assert.deepEqual((await second.modules()).map(item => item.name), ['Member PROJECT-A']);
  assert.deepEqual(featureReads.sort(), [project, project, 'PROJECT-B']);
});

test('test filters, associations and display names share modules but hide revoked data', async t => {
  const { client, modules } = await structureQueries(t);
  const { TestingWorkbench } = await vite.ssrLoadModule('/src/TestingWorkbench.tsx');
  const { TestCaseEditor } = await vite.ssrLoadModule('/src/TestCases.tsx');
  const { ProjectDisplayNamesProvider, useProjectDisplayNames } = await vite.ssrLoadModule('/src/ProjectDisplayNames.tsx');
  const moduleKey = ['project-modules', project];
  const featureKey = ['features', project];
  client.setQueryDefaults(featureKey, { retry: false });
  client.setQueryData(['modules', project], [{ code: 'M', name: 'Stale' }]);
  let status = 200;
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === base + '/modules') return ok([]);
    assert.equal(path, featurePath);
    if (status === 200) return ok([{ code: 'F', project_code: project, module_code: 'M', module_name: 'Inventory' }]);
    if (status === 503) throw new TypeError('Offline');
    return Response.json({ ok: false, error: { code: 'project_forbidden', message: 'Revoked' } }, { status });
  });
  function Name() { return useProjectDisplayNames().moduleName('M'); }
  const props = { projectCode: project };
  const views = [
    createElement(TestingWorkbench, { ...props, tab: 'cases' }),
    createElement(TestCaseEditor, { ...props, onClose() {}, onSaved() {} }),
    createElement(ProjectDisplayNamesProvider, props, createElement(Name)),
  ];
  const render = view => renderToStaticMarkup(createElement(QueryClientProvider, { client }, view));
  for (status of [200, 503, 403]) {
    await client.invalidateQueries({ queryKey: moduleKey });
    await client.invalidateQueries({ queryKey: featureKey });
    if (status === 200) await modules();
    else await assert.rejects(modules(), status === 503 ? /Offline/ : { code: 'project_forbidden', status: 403 });
    for (const view of views) {
      const html = render(view);
      assert.equal(html.includes('Inventory'), status !== 403, view.type.name + ' ' + status);
      assert.doesNotMatch(html, /Stale/);
    }
  }
});

function historicalData(t) {
  const key = 'acp:project-structure:v1:' + project;
  const snapshot = JSON.stringify({
    features: [{ code: 'OLD', title: 'Withdrawn' }, { code: 'F', goal: 'Previous account', module_code: 'OLD-M' }],
    modules: [{ code: 'OLD-M', name: 'Private' }], phases: [{ code: 'OLD-P', name: 'Private' }],
    milestones: [{ code: 'OLD-L', name: 'Private' }],
  });
  const data = new Map([[key, snapshot]]);
  const touched = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { localStorage: {
    getItem(name) { if (name === key) touched.push('get'); return data.get(name) ?? null; },
    setItem(name, value) { if (name === key) touched.push('set'); data.set(name, value); },
    removeItem(name) { if (name === key) touched.push('remove'); data.delete(name); },
  } };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  });
  return () => {
    assert.deepEqual(touched, []);
    assert.equal(data.get(key), snapshot);
  };
}

test('authorized lists preserve aliases, deduplication, ordering and modules derived from current features', async t => {
  const responses = new Map([
    [featurePath, [
      { feature_id: 'B', project_id: project, title: 'Beta', order: 1, module_name: 'Legacy', start_at: '2026-08-01' },
      { feature_code: 'C', title: 'Alpha', sort_order: 1, module_code: 'M2', module_name: 'Derived' },
      { feature_code: 'A', title: 'Alpha', project_code: project, module_code: 'M1', module_name: 'Old name' },
      { code: 'A', sort_order: 1, order: 9, end_date: '2026-08-02' },
      { title: 'No identifier' },
    ]],
    [base + '/modules', [{ module_id: 'M1', project_id: project, title: 'Official', description: 'Summary', sort_order: 0, status: 'archived' }]],
    [base + '/phases', [{ phase_id: 'P2', title: 'Later', order: 2 }, { phase_code: 'P1', name: 'First', sort_order: 1 },
      { code: 'P1', name: 'Duplicate', sort_order: 3 }]],
    [base + '/milestones', [{ milestone_id: 'L2', title: 'Beta', order: 1 }, { milestone_code: 'L1', name: 'Alpha',
      phase_id: 'P1', sort_order: 1, target_at: '2026-09-09' }]],
  ]);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(responses.has(url), url);
    return ok(responses.get(url));
  });
  const features = await api.listFeatures(project);
  assert.deepEqual(features.map(row => row.code), ['A', 'C', 'B']);
  assert.equal(features[0].project_code, project);
  assert.equal(features[0].end_at, '2026-08-02');
  assert.equal(features[2].start_at, '2026-08-01');
  const modules = await api.listProjectModules(project);
  assert.deepEqual(modules.map(row => row.code), ['M1', 'M2', 'Legacy']);
  assert.deepEqual(modules[0], { code: 'M1', project_code: project, name: 'Official', summary: 'Summary', order: 0, status: 'archived' });
  assert.deepEqual((await api.listProjectPhases(project)).map(row => row.name), ['First', 'Later']);
  const milestones = await api.listProjectMilestones(project);
  assert.deepEqual(milestones.map(row => row.code), ['L1', 'L2']);
  assert.equal(milestones[0].phase_code, 'P1');
  assert.equal(milestones[0].target_at, '2026-09-09');
});

const writes = [
  ['POST', base + '/modules', { name: 'Module', description: 'Summary', sort_order: 0 },
    () => api.createProjectModule(project, { name: 'Module', summary: 'Summary', order: 0 })],
  ['PATCH', '/api/modules/M', { status: 'archived' }, () => api.updateProjectModule(project, 'M', { status: 'archived' })],
  ['PUT', base + '/modules/order', { module_codes: ['M2', 'M'] }, () => api.reorderProjectModules(project, ['M2', 'M'])],
  ['POST', base + '/phases', { project_code: project, name: 'Phase', start_date: null, end_date: null },
    () => api.createProjectPhase(project, { name: 'Phase' })],
  ['PATCH', '/api/phases/P', { goal: 'Goal', end_date: null }, () => api.updateProjectPhase(project, 'P', { summary: 'Goal', end_at: null })],
  ['POST', base + '/milestones', { project_code: project, name: 'Launch', phase_code: 'P', phase_name: null, start_date: null, target_date: null },
    () => api.createProjectMilestone(project, { name: 'Launch', phase_code: 'P' })],
  ['PATCH', '/api/milestones/L', { sort_order: 0, target_date: null }, () => api.updateProjectMilestone(project, 'L', { order: 0, target_at: null })],
  ['POST', '/api/features', { project_code: project, title: 'Feature', sort_order: 1, module_code: 'M' },
    () => api.createFeature({ project_code: project, title: 'Feature', order: 1, module_code: 'M' })],
  ['PATCH', '/api/features/F', { module_code: null, sort_order: 0 }, () => api.updateFeature('F', { module_code: null, order: 0 }, project)],
  ['PUT', base + '/features/order', { feature_codes: ['F2', 'F'] }, () => api.reorderFeatures(project, ['F2', 'F'])],
];

test('structure commands keep their real routes, request bodies and server-assigned identities', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers.get('content-type'), 'application/json');
    requests.push([init.method, path, JSON.parse(init.body)]);
    return ok({ project_code: project, code: 'SERVER', name: 'Canonical', title: 'Canonical', sort_order: 6 });
  });
  for (const [method, , , invoke] of writes) {
    const result = await invoke();
    if (method === 'PUT') assert.equal(result, undefined);
    else {
      assert.equal(result.code, 'SERVER');
      assert.equal(result.order, 6);
    }
  }
  assert.deepEqual(requests, writes.map(([method, path, body]) => [method, path, body]));
});

test('old browser records cannot inject missing fields, revoked records or another account’s project structure', async t => {
  const unchanged = historicalData(t);
  let visible = true;
  t.mock.method(globalThis, 'fetch', async url => ok(visible && url === featurePath ? [{ code: 'F', title: 'Current' }] : []));
  const features = await api.listFeatures(project);
  assert.deepEqual(features.map(row => row.code), ['F']);
  assert.equal(features[0].goal, null);
  assert.equal(features[0].module_code, null);
  visible = false;
  for (const read of [api.listFeatures, api.listProjectModules, api.listProjectPhases, api.listProjectMilestones]) {
    assert.deepEqual(await read(project), []);
  }
  unchanged();
});

test('successful writes and reorders leave historical browser data intact', async t => {
  const unchanged = historicalData(t);
  t.mock.method(globalThis, 'fetch', async () => ok({ code: 'SERVER', project_code: project }));
  for (const [, , , invoke] of writes) await invoke();
  unchanged();
});

test('missing write routes reject creation, editing and ordering instead of issuing local identities', async t => {
  const unchanged = historicalData(t);
  let status;
  t.mock.method(globalThis, 'fetch', async () => new Response('Route unavailable', { status }));
  for (status of [404, 405, 501]) {
    for (const [method, path, , invoke] of writes) await assert.rejects(invoke(), new RegExp('HTTP ' + status), method + ' ' + path);
  }
  unchanged();
});

test('missing read routes reject lists, including the feature read used by modules', async t => {
  const unchanged = historicalData(t);
  let status, failFeaturesOnly = false;
  t.mock.method(globalThis, 'fetch', async path => failFeaturesOnly && path === base + '/modules'
    ? ok([{ module_code: 'M', name: 'Module' }]) : new Response('Route unavailable', { status }));
  const reads = [api.listFeatures, api.listProjectModules, api.listProjectPhases, api.listProjectMilestones];
  for (status of [404, 405, 501]) {
    for (const read of reads) await assert.rejects(read(project), new RegExp('HTTP ' + status), read.name);
  }
  failFeaturesOnly = true;
  await assert.rejects(api.listProjectModules(project), /HTTP 501.*features/);
  await assert.rejects(api.fetchEnvelope('/projects/private-code/files?access_token=hidden'), error => {
    assert.equal(error.status, 501);
    assert.match(error.message, /HTTP 501.*projects/);
    assert.doesNotMatch(error.message, /private-code|files|access_token|hidden/);
    return true;
  });
  unchanged();
});

test('permission and transport failures reach the caller without a local success', async t => {
  const unchanged = historicalData(t);
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'POST') throw new TypeError('Offline');
    return Response.json({ ok: false, error: { code: 'project_forbidden', message: 'Revoked' } }, { status: 403 });
  });
  await assert.rejects(api.listFeatures(project), { code: 'project_forbidden', status: 403 });
  await assert.rejects(api.createFeature({ project_code: project, title: 'Feature' }), /Offline/);
  unchanged();
});
