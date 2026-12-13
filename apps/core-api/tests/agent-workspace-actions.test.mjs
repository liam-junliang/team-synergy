import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { createAuthUseCases, hashPassword } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAgentWorkspaceActions } from '../dist/agent-workspace-actions.js';
import { registerAuthMiddleware } from '../dist/auth.js';
import { createRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { isPublicConnectorRoute, registerRemoteMcp } from '../dist/remote-mcp.js';
import { registerDefectRoutes } from '../dist/routes/defects.js';
import { registerDesignPrototypeRoutes } from '../dist/routes/design-prototypes.js';
import { registerProjectRoutes } from '../dist/routes/projects.js';
import { registerProjectDocumentRoutes } from '../dist/routes/project-documents.js';
import { registerTeamRoutes } from '../dist/routes/teams.js';
import { registerTaskWebWorkflowRoutes } from '../dist/routes/task-web-workflow.js';
import { closeTestDb, insertUser, openTestDb } from './test-db.mjs';

const resource = 'https://workspace.example.test/api/mcp';
const password = 'WorkspaceFixtureOnly123!';
const cli = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
const execute = promisify(execFile);

async function fixture(t) {
  const db = await openTestDb();
  const app = Fastify({ logger: false });
  t.after(async () => {
    await app.close();
    await closeTestDb(db);
  });
  registerAuthMiddleware(app, db, isPublicConnectorRoute);
  registerRemoteMcp(app, db, resource);
  registerDefectRoutes(app, db);
  registerDesignPrototypeRoutes(app, db);
  registerTeamRoutes(app, db);
  registerTaskWebWorkflowRoutes(app, db);
  registerProjectRoutes(app, db);
  registerProjectDocumentRoutes(app, db);
  registerAgentWorkspaceActions(app, db);

  const password_hash = await hashPassword(password);
  const created_at = new Date().toISOString();
  const users = {};
  for (const account of ['owner', 'viewer', 'outsider']) {
    users[account] = await insertUser(db, { account: `workspace.${account}`, display_name: account, password_hash, created_at });
  }

  async function connector(user, { allowWorkspaceWrite = true } = {}) {
    const { token } = await db.transaction(tx => createRemoteMcpGrant(tx, { principalId: user.id, projectId: null, projectCode: null,
      name: 'Workspace fixture', allowTaskWrite: true, allowWorkspaceWrite, allowPersonalMemory: false }));
    let id = 0;
    async function rpc(method, params = {}) {
      const response = await app.inject({ method: 'POST', url: '/mcp', headers: {
        host: new URL(resource).hostname, authorization: `Bearer ${token}`,
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
      }, payload: { jsonrpc: '2.0', id: ++id, method, params } });
      assert.equal(response.statusCode, 200, response.body);
      if (response.headers['content-type']?.startsWith('text/event-stream')) {
        const data = response.body.split(/\r?\n/).find(line => line.startsWith('data: '));
        assert.ok(data, 'The transport should emit a JSON-RPC event');
        return JSON.parse(data.slice(6));
      }
      return response.json();
    }
    const toolCall = (name, args) => rpc('tools/call', { name, arguments: args });
    return {
      rpc,
      toolCall,
      async call(name, args) {
        const response = await toolCall(name, args);
        assert.ifError(response.error);
        assert.equal(response.result.isError, false, JSON.stringify(response.result));
        return response.result.structuredContent;
      },
    };
  }

  async function cliClient(user) {
    const server = await app.listen({ host: '127.0.0.1', port: 0 });
    const device = await createAuthUseCases(db).loginWithPassword(user.account, password, 'CLI fixture');
    assert.equal(device.ok, true);
    const home = await mkdtemp(path.join(tmpdir(), 'tsp-workspace-action-'));
    t.after(async () => {
      assert.equal(path.dirname(home), path.resolve(tmpdir()));
      await rm(home, { recursive: true, force: true });
    });
    await writeFile(path.join(home, 'auth.json'), JSON.stringify({ ...device.data, api_url: server }));
    const run = async (...args) => {
      const { stdout } = await execute(process.execPath, [cli, ...args], {
        cwd: home, env: { ...process.env, TSP_HOME: home, TSP_API_URL: server }, timeout: 15000, windowsHide: true,
      });
      const answer = JSON.parse(stdout);
      assert.equal(answer.ok, true, stdout);
      return answer.data;
    };
    return {
      run,
      async call(name, args, projectCode) {
        const flags = projectCode ? ['--project', projectCode] : [];
        return run('tools', 'call', name, '--input', JSON.stringify(args), ...flags);
      },
      async writeMarkdown(markdown) {
        const file = path.join(home, 'workspace-guide.md');
        await writeFile(file, markdown, 'utf8');
        return file;
      },
    };
  }

  return { app, db, users, connector, cliClient };
}

test('Connector discovers and guards defect transitions after a failed retest', async t => {
  const { db, users, connector, cliClient } = await fixture(t);
  const owner = await connector(users.owner);
  const cli = await cliClient(users.owner);
  const { team_code } = await owner.call('create_team', { name: 'QA' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Export' });
  const name = 'transition_defect';
  const catalog = await owner.call('search_tools', { projectCode, query: name, includeSchema: true });
  const declared = (await owner.rpc('tools/list')).result.tools.find(tool => tool.name === name);
  assert.ok(declared.inputSchema.properties.expected_round_code);
  assert.deepEqual(catalog.tools[0].inputSchema.properties.expected_round_code, declared.inputSchema.properties.expected_round_code);
  const local = await cli.run('tools', 'search', name, '--schema');
  assert.deepEqual(local.tools[0].inputSchema.properties.expected_round_code, declared.inputSchema.properties.expected_round_code);
  assert.match(declared.description, /list_project_defects/u);
  const [project] = await db.select().from(schema.projects);
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Export' }).returning();
  const { defect_code } = await owner.call('report_defect', {
    projectCode, feature_code: feature.code, title: 'Empty export', severity: 'high',
    action_steps: 'Export', expected_result: 'Rows', actual_result: 'Empty', evidence: [{ kind: 'text', text: '0 rows' }],
  });
  const list = async () => (await owner.call('list_project_defects', { projectCode })).data[0];
  const move = (to, extra = {}) => owner.call(name, { projectCode, defect_code, to, ...extra });
  assert.equal((await list()).round_code, null);
  await cli.call(name, { defect_code, to: 'triaged' }, projectCode);
  const [defect] = await db.select().from(schema.defects);
  const [task] = await db.insert(schema.tasks).values({
    feature_id: feature.id, defect_id: defect.id, source: 'defect-fix', title: 'Fix export', brief: '',
    profile: 'builder', status: 'verified', acceptance: '[]', base_snapshot: 1, created_at: new Date().toISOString(),
  }).returning();
  await move('fixing', { fix_task_code: task.code, expected_round_code: null });
  await move('retest', { expected_round_code: null });
  await move('triaged', { expected_round_code: null });
  const row = await list();
  assert.ok(row.round_code);
  assert.equal(row.fix_tasks[0].current_round, false);
  const previous = await owner.toolCall(name, {
    projectCode, defect_code, to: 'fixing', expected_round_code: row.round_code, fix_task_code: task.code,
  });
  assert.equal(previous.result.structuredContent.error.code, 'fix_task_required');
  const stale = await owner.toolCall(name, { projectCode, defect_code, to: 'rejected', expected_round_code: null });
  assert.equal(stale.result.structuredContent.error.code, 'defect_transition_invalid');
  const draft = { projectCode, defect_code, feature_code: feature.code, title: 'Retry export', source: 'defect-fix',
    acceptance: [{ id: 'AC-1', text: 'Exported file contains all rows' }], idempotency_key: 'repair:export' };
  const draftTool = (await owner.rpc('tools/list')).result.tools.find(tool => tool.name === 'create_task_draft');
  assert.deepEqual(draftTool.inputSchema.properties.expected_round_code, declared.inputSchema.properties.expected_round_code);
  assert.match(draftTool.description, /list_project_defects/);
  const outdated = await owner.toolCall('create_task_draft', { ...draft, expected_round_code: null });
  assert.equal(outdated.result.structuredContent.error.code, 'defect_transition_invalid');
  const repair = await owner.call('create_task_draft', { ...draft, expected_round_code: row.round_code });
  assert.deepEqual((await list()).fix_tasks.map(item => [item.task_code, item.current_round]),
    [[repair.task_code, true], [task.code, false]]);
  await db.update(schema.defects).set({ actual_result: '复测'.repeat(30000) });
  const summary = await list();
  assert.equal(summary.round_code, row.round_code);
  assert.equal(summary.fix_tasks_omitted, 1);
  assert.deepEqual(summary.fix_tasks, [{ task_code: repair.task_code, status: 'draft', current_round: true }]);
  assert.equal((await move('rejected', { expected_round_code: row.round_code })).status, 'rejected');
});

test('CLI and read-only Connector get the same bounded delivery brief for the current account and project', async t => {
  const { db, users, connector, cliClient } = await fixture(t);
  const owner = await connector(users.owner);
  const reader = await connector(users.owner, { allowWorkspaceWrite: false });
  const cli = await cliClient(users.owner);
  const name = 'get_project_delivery_brief';
  const { team_code } = await owner.call('create_team', { name: 'Delivery team' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Delivery', member_policy: 'private' });
  await owner.call('add_project_member', { projectCode, user_code: users.viewer.code, role: 'viewer' });
  const discovery = await reader.call('get_connection_context', {});
  assert.deepEqual(discovery.firstRead, { name: 'list_projects', arguments: {} });
  const selected = await reader.call('get_connection_context', { projectCode });
  assert.deepEqual(selected.firstRead, { name, arguments: { projectCode } });
  assert.match(selected.nextStep, /get_project_delivery_brief/);
  const empty = await reader.call(selected.firstRead.name, selected.firstRead.arguments);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  const [project] = await db.select().from(schema.projects);
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Launch' }).returning();
  const statuses = ['assigned', 'assigned', 'assigned', 'assigned', 'running', 'failed', 'blocked', 'closed', 'cancelled', 'submitted'];
  const tasks = await db.insert(schema.tasks).values(statuses.map((status, index) => ({
    feature_id: feature.id, title: 'Task ' + index, brief: 'Keep detailed work out of the brief',
    profile: 'builder', status, assignee_principal_id: users.owner.id, acceptance: '[]', base_snapshot: 1,
    created_at: new Date(1_790_000_000_000 + index * 1000).toISOString(),
  }))).returning();
  const value = await reader.call(name, { projectCode });
  const cliProjects = await cli.run('project', 'list');
  assert.equal(cliProjects.find(row => row.name === 'Delivery').project_code, projectCode);
  assert.deepEqual(value, await cli.run('tools', 'call', name, '--project', projectCode));
  assert.deepEqual(value, {
    project_code: projectCode, total: 10, closed: 1, cancelled: 1, blocked: 1, failed: 1, submitted: 1,
    my_execution_count: 7, my_review_count: 0, my_coordination_count: 1, next_offset: 5,
    items: [5, 6, 9, 4, 0].map(i => ({
      task_code: tasks[i].code, title: tasks[i].title, status: statuses[i], responsibility: i === 9 ? 'coordination' : 'execution',
    })),
  });
  const rest = await reader.call(name, { projectCode, offset: value.next_offset });
  assert.deepEqual(rest.items.map(row => row.task_code), [1, 2, 3].map(i => tasks[i].code));
  assert.equal(rest.next_offset, undefined);
  const filter = { limit: 2, offset: 2, responsibility: 'execution' };
  const filtered = await reader.call(name, { projectCode, ...filter });
  assert.deepEqual(filtered.items.map(row => row.task_code), [4, 0].map(i => tasks[i].code));
  assert.equal(filtered.next_offset, 4);
  assert.equal(filtered.my_coordination_count, 1);
  assert.deepEqual(filtered, await cli.run('tools', 'call', name, '--project', projectCode, '--input', JSON.stringify(filter)));
  const coordination = await reader.call(name, { projectCode, responsibility: 'coordination' });
  assert.deepEqual(coordination.items, [value.items[2]]);
  assert.equal(coordination.next_offset, undefined);
  const viewer = await connector(users.viewer, { allowWorkspaceWrite: false });
  const { next_offset, ...counts } = value;
  assert.equal(next_offset, 5);
  assert.deepEqual(await viewer.call(name, { projectCode }), { ...counts, my_execution_count: 0, my_coordination_count: 0, items: [] });
  const other = await connector(users.outsider);
  assert.equal((await other.toolCall(name, { projectCode })).result.structuredContent.error.code, 'project_forbidden');
  await owner.call('remove_project_member', { projectCode, user_code: users.viewer.code });
  assert.equal((await viewer.toolCall(name, { projectCode })).result.structuredContent.error.code, 'project_forbidden');
});

test('Connector manages teams, projects, members and repositories through HTTP MCP and respects current scopes', async t => {
  const { db, users, connector } = await fixture(t);
  const owner = await connector(users.owner);
  const team = await owner.call('create_team', { name: 'Workspace connector team' });
  const teamCode = team.team_code;
  assert.equal(team.owner_code, users.owner.code);
  const projectInput = { team_code: teamCode, name: 'Workspace connector project', member_policy: 'private' };
  const project = await owner.call('create_project', projectInput);
  const projectCode = project.project_code;
  const other = await owner.call('create_project', { ...projectInput, name: 'Other connector project' });

  await owner.call('add_team_member', { team_code: teamCode, user_code: users.viewer.code, role: 'member' });
  await owner.call('add_project_member', { projectCode, user_code: users.viewer.code, role: 'viewer' });
  const repository = await owner.call('create_project_repository', {
    projectCode, name: 'Example repo', remote_url: 'https://git.example.test/team/workspace.git', default_branch: 'main',
  });
  const repository_code = repository.repository_code;
  assert.equal((await owner.call('list_project_repositories', { projectCode })).data[0].repository_code, repository_code);
  const wrongProject = await owner.toolCall('update_project_repository', { projectCode: other.project_code, repository_code, name: 'Wrong project' });
  assert.equal(wrongProject.result.structuredContent.error.code, 'agent_object_not_found');
  assert.equal((await owner.call('list_project_repositories', { projectCode })).data[0].name, 'Example repo');

  const viewer = await connector(users.viewer);
  const viewerForbidden = await viewer.toolCall('update_project', { projectCode, name: 'Viewer write' });
  assert.equal(viewerForbidden.result.structuredContent.error.code, 'project_forbidden');
  const catalog = await viewer.call('search_tools', { projectCode, module: 'repositories', limit: 20 });
  assert.deepEqual(catalog.tools.map(tool => tool.name), ['list_project_repositories']);
  const details = await viewer.call('search_tools', { projectCode, query: 'list_project_repositories', includeSchema: true });
  const declared = (await viewer.rpc('tools/list')).result.tools.find(tool => tool.name === 'list_project_repositories');
  assert.deepEqual(details.tools[0].inputSchema.required, declared.inputSchema.required);
  const hidden = await viewer.call('search_tools', { projectCode, query: 'update_project_repository', includeSchema: true });
  assert.deepEqual(hidden.tools, []);
  const guide = await viewer.call('read_connector_skill', { projectCode, module: 'repositories' });
  assert.match(guide.markdown, /^## `list_project_repositories`$/m);
  assert.doesNotMatch(guide.markdown, /update_project_repository/);

  const outsider = await connector(users.outsider);
  const outsiderForbidden = await outsider.toolCall('get_project', { projectCode });
  assert.equal(outsiderForbidden.result.structuredContent.error.code, 'project_forbidden');

  const legacy = await connector(users.owner, { allowWorkspaceWrite: false });
  const legacyTools = (await legacy.rpc('tools/list')).result.tools.map(tool => tool.name);
  assert.ok(legacyTools.includes('create_task_draft'));
  for (const [action, args] of [['create_team', { name: 'Denied Team' }], ['create_project', projectInput]]) {
    assert.ok(!legacyTools.includes(action));
    const denied = await legacy.toolCall(action, args);
    assert.ok(denied.error || denied.result?.isError === true);
  }
  assert.equal((await db.select().from(schema.teams)).length, 1);
  assert.equal((await db.select().from(schema.projects)).length, 2);
});

test('CLI uses the same named governance contracts with an authenticated device and no project binding', async t => {
  const { users, cliClient, connector } = await fixture(t);
  const { call, run, writeMarkdown } = await cliClient(users.owner);
  const team = await call('create_team', { name: 'Workspace CLI team' });
  const project = await call('create_project', { team_code: team.team_code, name: 'Workspace CLI project', member_policy: 'private' });
  const projectCode = project.project_code;
  await call('add_project_member', { user_code: users.viewer.code, role: 'viewer' }, projectCode);
  const repository = await call('create_project_repository', {
    name: 'CLI repo', remote_url: 'https://git.example.test/team/cli.git', default_branch: 'main',
  }, projectCode);
  const owner = await connector(users.owner);
  assert.equal((await owner.call('get_project', { projectCode })).name, 'Workspace CLI project');
  assert.equal((await owner.call('list_project_repositories', { projectCode })).data[0].repository_code, repository.repository_code);
  assert.ok((await owner.call('list_project_members', { projectCode })).data.some(person => person.user_code === users.viewer.code && person.role === 'viewer'));
  const file = await writeMarkdown('# Agent 工具动作\n\n这里保留了版本和权限约定。\n');
  const document = await run('docs', 'create', '--project', projectCode, '--title', 'Agent 工具动作', '--file', file);
  const read = await run('docs', 'show', document.document_code);
  assert.match(JSON.stringify(read), /这里保留了版本和权限约定/u);
  assert.match(JSON.stringify(await owner.call('list_project_document_library', { projectCode })), /Agent 工具动作/u);
});

async function fullContent(call, initial) {
  let page = initial;
  let json = '';
  const seen = new Set();
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 128_000);
    assert.equal(page.partial, true);
    assert.equal(page.content_sha256, initial.content_sha256);
    assert.equal(typeof page.content_json, 'string');
    assert.ok(page.content_json.isWellFormed());
    json += page.content_json;
    if (page.next_cursor === null) break;
    assert.ok(!seen.has(page.next_cursor) && seen.size < 30);
    seen.add(page.next_cursor);
    page = await call(page.next_cursor);
  }
  assert.ok(seen.size > 0);
  return JSON.parse(json);
}

test('large Connector task summaries lead to complete snapshot-bound content including Unicode acceptance', async t => {
  const { db, users, connector } = await fixture(t);
  const owner = await connector(users.owner);
  const { team_code } = await owner.call('create_team', { name: 'QA' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Export' });
  const [project] = await db.select().from(schema.projects);
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Export' }).returning();
  const brief = '验收：门店📄"\\\n'.repeat(7000);
  const acceptance = [{ id: 'A', text: '已核验𠮷'.repeat(11000) }];
  const [task] = await db.insert(schema.tasks).values({
    feature_id: feature.id, title: 'Export', source: 'ad-hoc', brief, profile: 'builder', status: 'draft',
    acceptance: JSON.stringify(acceptance), base_snapshot: 0, created_at: new Date().toISOString(),
  }).returning();
  const args = { projectCode, task_code: task.code };
  const page = await owner.call('list_tasks', { projectCode, limit: 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 128_000);
  assert.equal(page.summary_only, true);
  assert.equal(page.data[0].task_code, task.code);
  assert.equal(page.data[0].acceptance_count, 1);
  assert.ok(!('brief' in page.data[0]) && !('acceptance' in page.data[0]));
  const get = content_cursor => owner.call('get_task', { ...args, content_cursor });
  const first = await get();
  assert.equal(first.task_code, task.code);
  assert.equal(first.base_snapshot, 0);
  assert.ok(!('acceptance' in first));
  const complete = await fullContent(get, first);
  assert.equal(complete.brief, brief);
  assert.deepEqual(complete.acceptance, acceptance);
  const denied = await (await connector(users.outsider)).toolCall('get_task', { ...args, content_cursor: first.next_cursor });
  assert.equal(denied.result.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /门店/u);
  await db.update(schema.tasks).set({ brief: 'New agreement', acceptance: '[]', base_snapshot: 1 });
  const stale = await owner.toolCall('get_task', { ...args, content_cursor: first.next_cursor });
  assert.equal(stale.result.structuredContent.error.code, 'agent_content_changed');
  assert.equal((await get()).brief, 'New agreement');
  assert.deepEqual((await owner.call('list_tasks', { projectCode })).data[0].acceptance, []);
});

// Count the serialized SELECT rows before Fastify turns them into an internal
// workspace response. The final MCP size alone cannot catch over-fetching.
function observeDefectReads(t, app, db) {
  let query;
  let bytes;
  app.addHook('onRequest', async request => {
    if (request.authKind === 'connector' && request.url.startsWith('/defects?')) {
      db.$client.once('acquire', client => { query = t.mock.method(client, 'query'); });
    }
  });
  app.addHook('onSend', async (request, _reply, payload) => {
    if (request.authKind !== 'connector' || !request.url.startsWith('/defects?')) return;
    const results = await Promise.all(query.mock.calls.map(call => call.result));
    query.mock.restore();
    const sql = results.filter(result => result.command === 'SELECT');
    bytes = { queries: sql.length, rows: Buffer.byteLength(JSON.stringify(sql.map(result => result.rows))),
      internal: Buffer.byteLength(payload) };
  });
  return () => bytes;
}

test('large Connector defect evidence leaves a pageable workflow and a complete read by defect code', async t => {
  const { app, db, users, connector, cliClient } = await fixture(t);
  const lastRead = observeDefectReads(t, app, db);
  const owner = await connector(users.owner);
  const { team_code } = await owner.call('create_team', { name: 'QA' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Export' });
  const [project] = await db.select().from(schema.projects);
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Export' }).returning();
  const report = title => owner.call('report_defect', {
    projectCode, feature_code: feature.code, title, severity: 'high',
    action_steps: 'Export', expected_result: 'Rows', actual_result: 'Empty', evidence: [{ kind: 'text', text: '0 rows' }],
  });
  const { defect_code: older } = await report('Previous');
  const { defect_code } = await report('Latest');
  const evidence = [{ kind: 'text', text: '复现记录📦'.repeat(10000) }];
  await db.update(schema.defects).set({ evidence_json: JSON.stringify(evidence) });
  const read = async opts => owner.call('list_project_defects', { projectCode, ...opts });
  const page = await read({ limit: 1 });
  const evidenceBytes = lastRead();
  assert.equal(page.has_more, true);
  assert.equal(page.next_offset, 1);
  assert.equal(page.data[0].defect_code, defect_code);
  assert.equal(page.data[0].round_code, null);
  assert.equal(page.summary_only, true);
  assert.ok(!('evidence' in page.data[0]));
  const last = await read({ limit: 1, offset: page.next_offset });
  assert.equal(last.has_more, false);
  assert.equal(last.data[0].defect_code, older);
  const detail = content_cursor => read({ defect_code, content_cursor });
  const initial = await detail();
  assert.equal(initial.data[0].defect_code, defect_code);
  const detailBytes = lastRead();
  const complete = await fullContent(detail, initial);
  assert.deepEqual(complete.evidence, evidence);
  assert.equal(complete.round_code, null);
  assert.deepEqual(complete.fix_tasks, []);
  const cli = await cliClient(users.owner);
  const legacy = await cli.run('defect', 'list', '--project', projectCode);
  assert.deepEqual(legacy.map(row => row.defect_code), [defect_code, older]);
  assert.deepEqual(legacy[0], complete);
  assert.deepEqual(await cli.call('list_project_defects', {}, projectCode), legacy);
  const args = { projectCode, defect_code, feature_code: feature.code, title: 'Repair', source: 'defect-fix',
    expected_round_code: initial.data[0].round_code, acceptance: [{ id: 'A', text: 'Rows' }], idempotency_key: 'repair' };
  const draft = await owner.call('create_task_draft', args);
  assert.equal((await detail()).data[0].fix_tasks[0].task_code, draft.task_code);
  const stale = await owner.toolCall('list_project_defects', { projectCode, defect_code, content_cursor: initial.next_cursor });
  assert.equal(stale.result.structuredContent.error.code, 'agent_content_changed');
  const invalid = await owner.toolCall('list_project_defects', { projectCode, content_cursor: initial.next_cursor });
  assert.equal(invalid.result.isError, true);
  const { project_code: other } = await owner.call('create_project', { team_code, name: 'Different' });
  assert.deepEqual((await owner.call('list_project_defects', { projectCode: other, defect_code })).data, []);

  const { defect_code: newest } = await report('Small page');
  const small = await read({ limit: 1 });
  assert.equal(small.summary_only, undefined);
  assert.deepEqual(small.data[0].evidence, [{ kind: 'text', text: '0 rows' }]);
  assert.equal(small.has_more, true);
  const smallBytes = lastRead();
  const [latest] = await db.select({ id: schema.defects.id }).from(schema.defects).where(eq(schema.defects.code, newest));
  const repairs = await db.insert(schema.tasks).values(Array.from({ length: 300 }, () => ({
    feature_id: feature.id, defect_id: latest.id, source: 'defect-fix', title: '待修复'.repeat(100), brief: '',
    profile: 'builder', status: 'cancelled', acceptance: '[]', base_snapshot: 0,
  }))).returning({ code: schema.tasks.code });
  const history = await read({ limit: 1 });
  const historyBytes = lastRead();
  assert.equal(history.summary_only, true);
  assert.equal(history.data[0].fix_tasks_omitted, repairs.length - 3);
  assert.deepEqual(history.data[0].fix_tasks, repairs.slice(-3).reverse().map(({ code }) => ({
    task_code: code, status: 'cancelled', current_round: true,
  })));
  const [sibling] = await db.select().from(schema.projects).where(eq(schema.projects.code, other));
  const [linked] = await db.insert(schema.features).values({ project_id: sibling.id, title: 'Moved' }).returning();
  await db.insert(schema.tasks).values({ feature_id: linked.id, defect_id: latest.id, source: 'defect-fix',
    title: 'Hidden repair', status: 'draft', profile: 'builder', acceptance: '[]', base_snapshot: 0 });
  assert.deepEqual(await read({ limit: 1 }), history);
  const repairDetails = content_cursor => read({ defect_code: newest, content_cursor });
  const restored = await fullContent(repairDetails, await repairDetails());
  assert.equal(restored.fix_tasks.length, repairs.length);
  assert.equal(restored.fix_tasks[0].title, '待修复'.repeat(100));

  const title = '长'.repeat(99) + '💬'.repeat(100);
  await db.insert(schema.defects).values(Array.from({ length: 50 }, () => ({
    feature_id: feature.id, title, severity: 'high', description: '复现'.repeat(1000), reported_by: users.owner.id,
  })));
  const fullPage = await read({});
  assert.equal(fullPage.summary_only, true);
  assert.equal(fullPage.data.length, 50);
  assert.equal(fullPage.next_offset, 50);
  assert.ok(fullPage.data.every(row => row.title_preview === '长'.repeat(99)));
  const fullPageBytes = lastRead();
  t.diagnostic(JSON.stringify({ evidenceBytes, detailBytes, smallBytes, historyBytes, fullPageBytes }));
  for (const { rows, internal, queries } of [evidenceBytes, smallBytes, historyBytes, fullPageBytes]) {
    assert.ok(rows > 0 && rows < 128_000 && internal < 128_000);
    assert.ok(queries > 0 && queries <= 4);
  }
  assert.ok(detailBytes.internal < 128_000);
});

test('Connector counts UTF-8 bytes including the defect page envelope and JSON escaping', async t => {
  const { db, users, connector } = await fixture(t);
  const owner = await connector(users.owner);
  const { team_code } = await owner.call('create_team', { name: 'QA' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Export' });
  const [project] = await db.select().from(schema.projects);
  const [feature] = await db.insert(schema.features).values({ project_id: project.id, title: 'Export' }).returning();
  const [defect] = await db.insert(schema.defects).values({
    feature_id: feature.id, title: 'Verify export', severity: 'high', description: '', reported_by: users.owner.id,
  }).returning();
  const read = params => owner.call('list_project_defects', { projectCode, ...params });
  const target = { defect_code: defect.code };
  const space = 128_000 - Buffer.byteLength(JSON.stringify(await read(target)));
  const text = '证'.repeat(Math.floor(space / 3)) + 'x'.repeat(space % 3);
  await db.update(schema.defects).set({ description: text });
  const exact = await read(target);
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 128_000);
  assert.equal(exact.data[0].description, text);
  assert.deepEqual(await read({}), exact);
  await db.update(schema.defects).set({ description: text + '"' });
  assert.equal((await read({})).summary_only, true);
  const first = await read(target);
  assert.equal(first.partial, true);
  await db.update(schema.defects).set({ description: 'Edited' });
  const stale = await owner.toolCall('list_project_defects', { projectCode, ...target, content_cursor: first.next_cursor });
  assert.equal(stale.result.structuredContent.error.code, 'agent_content_changed');
});

test('Connector and CLI use the same optional base_revision for prototype link revisions', async t => {
  const { users, connector, cliClient } = await fixture(t);
  const owner = await connector(users.owner);
  const cli = await cliClient(users.owner);
  const { team_code } = await owner.call('create_team', { name: 'Prototype team' });
  const { project_code: projectCode } = await owner.call('create_project', { team_code, name: 'Prototypes' });
  const action = 'revise_design_prototype_link';
  const declared = (await owner.rpc('tools/list')).result.tools.find(tool => tool.name === action);
  const local = await cli.run('tools', 'search', action, '--schema');
  assert.ok(declared.inputSchema.properties.base_revision);
  assert.deepEqual(local.tools[0].inputSchema.properties.base_revision, declared.inputSchema.properties.base_revision);
  assert.ok(!declared.inputSchema.required.includes('base_revision'));
  const draft = { title: 'Prototype', content_kind: 'url', external_url: 'https://example.test/design' };
  const { prototype_code, current_revision } = await owner.call('create_design_prototype_link', { ...draft, projectCode });
  const update = { ...draft, title: 'Latest design', prototype_code, requirement_codes: [], base_revision: current_revision, change_summary: 'Updated' };
  const saved = await cli.call(action, update, projectCode);
  assert.equal(saved.current_revision, current_revision + 1);
  const stale = await owner.toolCall(action, { ...update, projectCode, title: 'Older edit' });
  assert.equal(stale.result.structuredContent.error.code, 'design_prototype_revision_conflict');
  const current = await owner.call('get_design_prototype', { projectCode, prototype_code });
  assert.equal(current.title, update.title);
  assert.equal(current.current_revision, saved.current_revision);
});
